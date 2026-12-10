"""
Payroll, Compensation Structures, Penny Drop Verification, LOP-Prorated Monthly Batch Runs,
Maker-Checker Approval, Indian Statutory Filings (EPF ECR, ESIC CSV, TDS & Form 16 PDF),
Official Payslip PDFs, Payout Gateway Disbursements, Webhooks, NEFT CSV & Reimbursements.
"""
from __future__ import annotations

import calendar
import datetime
import json
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel, Field
import pyotp

from backend.config import get_settings
from backend.db import fetch_all, fetch_one, get_db_cursor, now_utc_mysql, paginate_list, serialize_row
from backend.hris_logic import (
    build_epf_ecr_text,
    build_esic_return_csv,
    calculate_compensation,
    encrypt_sensitive_field,
    estimate_annual_indian_tds,
    is_valid_bank_routing_for_profile,
    is_valid_tax_id_for_profile,
    is_valid_uan_number,
    mask_bank_account_number,
    mask_uan_number,
)
from backend.jobs import enqueue_job, process_pending_jobs
from backend.payout_gateway import (
    apply_payout_webhook_update,
    disburse_payslips_via_gateway,
    export_corporate_neft_csv_for_period,
    get_payout_gateway_status,
    sign_penny_drop_proof,
    verify_employee_bank_account,
    verify_payout_webhook_request,
    verify_penny_drop_proof,
)
from backend.pdf_generator import generate_form16_summary_pdf, generate_payslip_pdf
from backend.routers.auth_governance import get_company_settings, get_policy_configuration
from backend.security import is_hr_or_admin, require_roles, write_audit_log

router = APIRouter()


def _indian_fiscal_year(month: int, year: int) -> str:
    start_yr = year if month >= 4 else year - 1
    end_short = (start_yr + 1) % 100
    return f"{start_yr}-{end_short:02d}"


def _current_indian_fiscal_year() -> str:
    today = datetime.date.today()
    return _indian_fiscal_year(today.month, today.year)


def _compute_tds_summary(
    *,
    annual_gross: float,
    regime: str = "NEW",
    section_80c: float = 0.0,
    section_80d: float = 0.0,
    hra_exemption: float = 0.0,
    other_exemptions: float = 0.0,
) -> dict[str, Any]:
    annual_tax = estimate_annual_indian_tds(
        annual_gross=annual_gross,
        regime=regime,
        section_80c=section_80c,
        section_80d=section_80d,
        hra_exemption=hra_exemption,
        other_exemptions=other_exemptions,
    )
    return {
        "regime": regime.upper(),
        "annualGross": round(annual_gross, 2),
        "annualTax": round(annual_tax, 2),
        "monthlyTds": round(annual_tax / 12.0, 2),
    }


class VerificationProof(BaseModel):
    contactId: str | None = None
    fundAccountId: str | None = None
    signature: str = Field(..., min_length=16)


class SalaryStructurePayload(BaseModel):
    employeeId: int = Field(..., gt=0)
    baseSalary: float = Field(..., ge=0)
    hra: float = Field(..., ge=0)
    specialAllowances: float = Field(..., ge=0)
    pfDeduction: float = Field(..., ge=0)
    taxDeduction: float = Field(..., ge=0)
    accountHolderName: str | None = Field(default=None, max_length=120)
    bankName: str = Field(..., min_length=2, max_length=120)
    accountNumber: str | None = None
    ifscRoutingCode: str
    taxPanSsn: str | None = None
    uanNumber: str | None = None
    verificationProof: VerificationProof | None = None


class VerifyBankPayload(BaseModel):
    employeeId: int = Field(..., gt=0)
    accountHolderName: str | None = Field(default=None, max_length=120)
    bankName: str | None = Field(default=None, max_length=120)
    accountNumber: str | None = None
    ifscCode: str | None = None


class PayrollRunPayload(BaseModel):
    month: int = Field(..., ge=1, le=12)
    year: int = Field(..., ge=2020, le=2040)
    requireApproval: bool | None = None


class ApprovePayslipsPayload(BaseModel):
    month: int = Field(..., ge=1, le=12)
    year: int = Field(..., ge=2020, le=2040)
    payslipIds: list[int] | None = Field(default=None, max_length=500)
    decision: str = Field(default="APPROVED")
    totpCode: str | None = Field(default=None, max_length=10)


class EmailPayslipsPayload(BaseModel):
    month: int = Field(..., ge=1, le=12)
    year: int = Field(..., ge=2020, le=2040)


class TaxDeclarationPayload(BaseModel):
    employeeId: int | None = Field(default=None, gt=0)
    fiscalYear: str = Field(default_factory=_current_indian_fiscal_year, min_length=4, max_length=16)
    taxRegime: str = Field(default="NEW")
    section80c: float = Field(default=0.0, ge=0, le=500000)
    section80d: float = Field(default=0.0, ge=0, le=200000)
    hraExemption: float = Field(default=0.0, ge=0, le=2000000)
    otherExemptions: float = Field(default=0.0, ge=0, le=1000000)
    verificationStatus: str | None = None


class DisburseGatewayPayload(BaseModel):
    month: int = Field(..., ge=1, le=12)
    year: int = Field(..., ge=2020, le=2040)
    payoutMode: str = "IMPS"
    payslipIds: list[int] | None = Field(default=None, max_length=500)


class PayslipStatusPayload(BaseModel):
    paymentStatus: str


class ReimbursementCreatePayload(BaseModel):
    employeeId: int = Field(..., gt=0)
    category: str
    amount: float = Field(..., gt=0)
    claimDate: str
    description: str = Field(..., min_length=3, max_length=300)


class ReimbursementUpdatePayload(BaseModel):
    status: str


@router.get("/payroll/gateway-status")
def gateway_status(_user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER"))):
    return get_payout_gateway_status()


@router.get("/payroll/my-tax-summary")
def my_tax_summary(
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> dict[str, Any]:
    emp_id = user.get("employeeId")
    if not emp_id:
        return {
            "hasProfile": False,
            "ytdGross": 0,
            "ytdDeductions": 0,
            "ytdNet": 0,
            "payslipsCount": 0,
            "structure": None,
            "taxDeclaration": None,
        }

    ytd = fetch_one(
        """
        SELECT COUNT(*) AS payslipsCount,
               COALESCE(SUM(gross_earnings), 0) AS ytdGross,
               COALESCE(SUM(total_deductions), 0) AS ytdDeductions,
               COALESCE(SUM(net_payable), 0) AS ytdNet
        FROM payslips WHERE employee_id = %s
        """,
        (emp_id,),
    ) or {"payslipsCount": 0, "ytdGross": 0, "ytdDeductions": 0, "ytdNet": 0}

    structure = fetch_one(
        """
        SELECT s.base_salary AS baseSalary, s.hra, s.special_allowances AS specialAllowances,
               s.pf_deduction AS pfDeduction, s.tax_deduction AS taxDeduction, s.net_payable AS netPayable,
               s.bank_name AS bankName, s.account_number_masked AS accountNumberMasked,
               COALESCE(NULLIF(TRIM(s.ifsc_code), ''), s.ifsc_routing_code) AS ifscCode,
               COALESCE(NULLIF(TRIM(s.pan_number), ''), s.tax_pan_ssn_masked) AS panNumber,
               COALESCE(NULLIF(TRIM(s.uan_number_masked), ''), s.uan_number) AS uanNumber,
               COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus
        FROM salary_structures s WHERE s.employee_id = %s
        """,
        (emp_id,),
    )

    fy = _current_indian_fiscal_year()
    decl = fetch_one(
        """
        SELECT id, fiscal_year AS fiscalYear, tax_regime AS taxRegime,
               section_80c AS section80c, section_80d AS section80d,
               hra_exemption AS hraExemption, other_exemptions AS otherExemptions,
               verification_status AS verificationStatus
        FROM tax_declarations
        WHERE employee_id = %s AND fiscal_year = %s
        """,
        (emp_id, fy),
    )

    estimated_tax = None
    if structure:
        annual_gross = (
            float(structure["baseSalary"]) + float(structure["hra"]) + float(structure["specialAllowances"])
        ) * 12.0
        estimated_tax = _compute_tds_summary(
            annual_gross=annual_gross,
            regime=decl["taxRegime"] if decl else "NEW",
            section_80c=float(decl["section80c"]) if decl else 0.0,
            section_80d=float(decl["section80d"]) if decl else 0.0,
            hra_exemption=float(decl["hraExemption"]) if decl else 0.0,
            other_exemptions=float(decl["otherExemptions"]) if decl else 0.0,
        )

    return {
        "hasProfile": True,
        **ytd,
        "structure": structure,
        "fiscalYear": fy,
        "taxDeclaration": decl,
        "taxEstimate": estimated_tax,
    }


@router.get("/payroll/tax-declarations")
def list_tax_declarations(
    fiscalYear: str = Query(default=""),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> list[dict[str, Any]]:
    where: list[str] = ["e.deleted_at IS NULL"]
    params: list[Any] = []
    if not is_hr_or_admin(user):
        where.append("td.employee_id = %s")
        params.append(user.get("employeeId") or -1)
    if fiscalYear.strip():
        where.append("td.fiscal_year = %s")
        params.append(fiscalYear.strip())
    return fetch_all(
        f"""
        SELECT td.id, td.employee_id AS employeeId, e.employee_code AS employeeCode,
               CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
               td.fiscal_year AS fiscalYear, td.tax_regime AS taxRegime,
               td.section_80c AS section80c, td.section_80d AS section80d,
               td.hra_exemption AS hraExemption, td.other_exemptions AS otherExemptions,
               td.verification_status AS verificationStatus, td.updated_at AS updatedAt
        FROM tax_declarations td
        INNER JOIN employees e ON e.id = td.employee_id
        WHERE {' AND '.join(where)}
        ORDER BY td.fiscal_year DESC, e.employee_code ASC
        """,
        params,
    )


@router.put("/payroll/tax-declarations")
def upsert_tax_declaration(
    payload: TaxDeclarationPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> dict[str, Any]:
    if payload.taxRegime not in ("NEW", "OLD"):
        raise HTTPException(status_code=400, detail="taxRegime must be NEW or OLD.")

    if is_hr_or_admin(user) and payload.employeeId:
        target_emp_id = payload.employeeId
    else:
        if not user.get("employeeId"):
            raise HTTPException(status_code=400, detail="No employee profile linked to this user.")
        target_emp_id = int(user["employeeId"])

    ver_status = "PENDING"
    if is_hr_or_admin(user) and payload.verificationStatus in ("PENDING", "VERIFIED", "REJECTED"):
        ver_status = payload.verificationStatus

    with get_db_cursor(dictionary=True) as (_, cursor):
        cursor.execute(
            """
            INSERT INTO tax_declarations (
              employee_id, fiscal_year, tax_regime, section_80c, section_80d,
              hra_exemption, other_exemptions, verification_status
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            ON DUPLICATE KEY UPDATE
              tax_regime = VALUES(tax_regime),
              section_80c = VALUES(section_80c),
              section_80d = VALUES(section_80d),
              hra_exemption = VALUES(hra_exemption),
              other_exemptions = VALUES(other_exemptions),
              verification_status = VALUES(verification_status),
              updated_at = CURRENT_TIMESTAMP
            """,
            (
                target_emp_id,
                payload.fiscalYear.strip(),
                payload.taxRegime,
                payload.section80c,
                payload.section80d,
                payload.hraExemption,
                payload.otherExemptions,
                ver_status,
            ),
        )
        cursor.execute(
            """
            SELECT id, employee_id AS employeeId, fiscal_year AS fiscalYear, tax_regime AS taxRegime,
                   section_80c AS section80c, section_80d AS section80d,
                   hra_exemption AS hraExemption, other_exemptions AS otherExemptions,
                   verification_status AS verificationStatus
            FROM tax_declarations
            WHERE employee_id = %s AND fiscal_year = %s
            """,
            (target_emp_id, payload.fiscalYear.strip()),
        )
        saved = serialize_row(cursor.fetchone())

    s_row = fetch_one(
        "SELECT base_salary, hra, special_allowances FROM salary_structures WHERE employee_id = %s",
        (target_emp_id,),
    )
    annual_gross = (
        (float(s_row["base_salary"]) + float(s_row["hra"]) + float(s_row["special_allowances"])) * 12.0
        if s_row
        else 0.0
    )
    estimate = _compute_tds_summary(
        annual_gross=annual_gross,
        regime=payload.taxRegime,
        section_80c=payload.section80c,
        section_80d=payload.section80d,
        hra_exemption=payload.hraExemption,
        other_exemptions=payload.otherExemptions,
    )

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="UPSERT_TAX_DECLARATION",
        target_entity=f"employee#{target_emp_id} ({payload.fiscalYear})",
        change_summary=(
            f"Saved {payload.taxRegime} regime tax declaration for FY {payload.fiscalYear} "
            f"(80C={payload.section80c}, 80D={payload.section80d}, Est Monthly TDS={estimate['monthlyTds']})."
        ),
    )
    return {**saved, "taxEstimate": estimate}


@router.get("/payroll/form16/{employee_id}/pdf")
def download_form16_pdf(
    employee_id: int,
    fiscalYear: str = Query(default=""),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
):
    if not is_hr_or_admin(user) and user.get("employeeId") != employee_id:
        raise HTTPException(status_code=403, detail="You can only download your own Form 16 summary.")

    emp = fetch_one(
        "SELECT id, employee_code AS employeeCode, first_name AS firstName, last_name AS lastName FROM employees WHERE id = %s",
        (employee_id,),
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Employee not found.")

    fy = fiscalYear.strip() or _current_indian_fiscal_year()
    decl = fetch_one(
        """
        SELECT tax_regime AS taxRegime, section_80c AS section80c, section_80d AS section80d,
               hra_exemption AS hraExemption, other_exemptions AS otherExemptions
        FROM tax_declarations WHERE employee_id = %s AND fiscal_year = %s
        """,
        (employee_id, fy),
    )
    ytd = fetch_one(
        """
        SELECT COALESCE(SUM(gross_earnings), 0) AS ytdGross,
               COALESCE(SUM(total_deductions), 0) AS ytdDeductions,
               COALESCE(SUM(net_payable), 0) AS ytdNet
        FROM payslips WHERE employee_id = %s
        """,
        (employee_id,),
    ) or {"ytdGross": 0, "ytdDeductions": 0, "ytdNet": 0}

    s_row = fetch_one(
        "SELECT base_salary, hra, special_allowances FROM salary_structures WHERE employee_id = %s",
        (employee_id,),
    )
    annual_gross = (
        (float(s_row["base_salary"]) + float(s_row["hra"]) + float(s_row["special_allowances"])) * 12.0
        if s_row
        else float(ytd["ytdGross"])
    )
    est = _compute_tds_summary(
        annual_gross=annual_gross,
        regime=decl["taxRegime"] if decl else "NEW",
        section_80c=float(decl["section80c"]) if decl else 0.0,
        section_80d=float(decl["section80d"]) if decl else 0.0,
        hra_exemption=float(decl["hraExemption"]) if decl else 0.0,
        other_exemptions=float(decl["otherExemptions"]) if decl else 0.0,
    )
    tax_summary = {
        "taxRegime": decl["taxRegime"] if decl else "NEW",
        "section80c": float(decl["section80c"]) if decl else 0.0,
        "section80d": float(decl["section80d"]) if decl else 0.0,
        "hraExemption": float(decl["hraExemption"]) if decl else 0.0,
        "ytdGross": float(ytd["ytdGross"]),
        "ytdDeductions": float(ytd["ytdDeductions"]),
        "ytdNet": float(ytd["ytdNet"]),
        "estimatedAnnualTax": est["annualTax"],
    }
    pdf_bytes = generate_form16_summary_pdf(emp, tax_summary, fy, get_company_settings())
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="Form16_{emp["employeeCode"]}_{fy}.pdf"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/payroll/structures")
def list_salary_structures(
    _user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> list[dict[str, Any]]:
    return fetch_all(
        """
        SELECT
          s.id,
          s.employee_id AS employeeId,
          e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          d.name AS departmentName,
          e.company_level AS companyLevel,
          e.employment_status AS employmentStatus,
          s.base_salary AS baseSalary,
          s.hra,
          s.special_allowances AS specialAllowances,
          s.pf_deduction AS pfDeduction,
          s.tax_deduction AS taxDeduction,
          s.net_payable AS netPayable,
          COALESCE(NULLIF(TRIM(s.account_holder_name), ''), CONCAT(e.first_name, ' ', e.last_name)) AS accountHolderName,
          s.bank_name AS bankName,
          s.account_number_masked AS accountNumberMasked,
          s.ifsc_routing_code AS ifscRoutingCode,
          COALESCE(NULLIF(TRIM(s.ifsc_code), ''), s.ifsc_routing_code) AS ifscCode,
          s.tax_pan_ssn_masked AS taxPanSsnMasked,
          COALESCE(NULLIF(TRIM(s.pan_number), ''), s.tax_pan_ssn_masked) AS panNumber,
          COALESCE(NULLIF(TRIM(s.uan_number_masked), ''), s.uan_number) AS uanNumber,
          s.gateway_contact_id AS gatewayContactId,
          s.gateway_fund_account_id AS gatewayFundAccountId,
          COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus
        FROM salary_structures s
        INNER JOIN employees e ON e.id = s.employee_id
        INNER JOIN departments d ON d.id = e.department_id
        WHERE e.deleted_at IS NULL
        ORDER BY e.employee_code ASC
        """
    )


@router.post("/payroll/structures", status_code=201)
def upsert_salary_structure(
    payload: SalaryStructurePayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    country_profile = get_settings().country_profile
    ifsc = payload.ifscRoutingCode.strip().upper()
    if not is_valid_bank_routing_for_profile(ifsc, country_profile):
        msg = (
            "IFSC Code must be 11 uppercase characters (e.g., HDFC0001234)"
            if country_profile == "IN"
            else "Bank routing code must be a valid 9-digit US ABA routing number"
            if country_profile == "US"
            else "Bank routing code must be a valid IFSC, US ABA routing number, or 6–20 character code"
        )
        raise HTTPException(status_code=400, detail=msg)
    if payload.accountNumber and not re.match(r"^\d{6,20}$", payload.accountNumber.strip()):
        raise HTTPException(status_code=400, detail="Account number must be 6 to 20 digits")
    if payload.taxPanSsn and not is_valid_tax_id_for_profile(payload.taxPanSsn, country_profile):
        msg = (
            "PAN must be 10 uppercase characters (e.g., ABCDE1234F)"
            if country_profile == "IN"
            else "Tax ID must be a valid US SSN (XXX-XX-XXXX) or EIN (XX-XXXXXXX)"
            if country_profile == "US"
            else "Tax ID must be a valid PAN, SSN/EIN, or 5–20 character identifier"
        )
        raise HTTPException(status_code=400, detail=msg)
    if country_profile == "IN" and payload.uanNumber and not is_valid_uan_number(payload.uanNumber):
        raise HTTPException(status_code=400, detail="UAN / PF number must be exactly 12 digits")

    computed = calculate_compensation(
        payload.baseSalary, payload.hra, payload.specialAllowances, payload.pfDeduction, payload.taxDeduction
    )

    emp = fetch_one(
        "SELECT employee_code AS employeeCode, CONCAT(first_name, ' ', last_name) AS fullName FROM employees WHERE id = %s AND deleted_at IS NULL",
        (payload.employeeId,),
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Selected employee not found.")

    existing = fetch_one(
        """
        SELECT account_holder_name, account_number_encrypted, account_number_masked,
               COALESCE(NULLIF(TRIM(ifsc_code), ''), ifsc_routing_code) AS ifsc_code,
               tax_pan_ssn_encrypted, tax_pan_ssn_masked, uan_number, uan_number_encrypted, uan_number_masked,
               gateway_contact_id, gateway_fund_account_id, bank_verification_status
        FROM salary_structures WHERE employee_id = %s
        """,
        (payload.employeeId,),
    )

    acc_enc = (
        encrypt_sensitive_field(payload.accountNumber.strip())
        if payload.accountNumber
        else (existing["account_number_encrypted"] if existing else None)
    )
    acc_masked = (
        mask_bank_account_number(payload.accountNumber.strip())
        if payload.accountNumber
        else (existing["account_number_masked"] if existing else None)
    )
    pan_norm = payload.taxPanSsn.strip().upper() if payload.taxPanSsn else None
    tax_enc = (
        encrypt_sensitive_field(pan_norm)
        if pan_norm
        else (existing["tax_pan_ssn_encrypted"] if existing else None)
    )
    tax_display = pan_norm or (existing["tax_pan_ssn_masked"] if existing else None)
    holder = (payload.accountHolderName or "").strip() or (existing["account_holder_name"] if existing else None) or emp["fullName"]

    raw_uan = (payload.uanNumber or "").strip()
    uan_enc = encrypt_sensitive_field(raw_uan) if raw_uan else (existing["uan_number_encrypted"] if existing else None)
    uan_masked = (
        mask_uan_number(raw_uan)
        if raw_uan
        else ((existing["uan_number_masked"] or existing["uan_number"]) if existing else None)
    )

    if not acc_enc or not acc_masked or not tax_enc or not tax_display:
        raise HTTPException(status_code=400, detail="Bank account number and PAN number are required for new structures.")

    bank_status = "UNVERIFIED"
    gw_contact: str | None = None
    gw_fa: str | None = None
    if payload.verificationProof and verify_penny_drop_proof(
        payload.employeeId,
        ifsc,
        acc_masked,
        payload.verificationProof.contactId,
        payload.verificationProof.fundAccountId,
        payload.verificationProof.signature,
    ):
        bank_status = "PENNY_DROP_VERIFIED"
        gw_contact = payload.verificationProof.contactId
        gw_fa = payload.verificationProof.fundAccountId
    elif existing and not payload.accountNumber and str(existing["ifsc_code"]).upper() == ifsc:
        bank_status = existing["bank_verification_status"] or "UNVERIFIED"
        gw_contact = existing["gateway_contact_id"]
        gw_fa = existing["gateway_fund_account_id"]

    with get_db_cursor(dictionary=False) as (_, cursor):
        cursor.execute(
            """
            INSERT INTO salary_structures (
              employee_id, base_salary, hra, special_allowances, pf_deduction, tax_deduction, net_payable,
              account_holder_name, bank_name, account_number_encrypted, account_number_masked,
              ifsc_routing_code, ifsc_code, tax_pan_ssn_encrypted, tax_pan_ssn_masked, pan_number,
              uan_number, uan_number_encrypted, uan_number_masked,
              gateway_contact_id, gateway_fund_account_id, bank_verification_status
            ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            ON DUPLICATE KEY UPDATE
              base_salary = VALUES(base_salary),
              hra = VALUES(hra),
              special_allowances = VALUES(special_allowances),
              pf_deduction = VALUES(pf_deduction),
              tax_deduction = VALUES(tax_deduction),
              net_payable = VALUES(net_payable),
              account_holder_name = VALUES(account_holder_name),
              bank_name = VALUES(bank_name),
              account_number_encrypted = VALUES(account_number_encrypted),
              account_number_masked = VALUES(account_number_masked),
              ifsc_routing_code = VALUES(ifsc_routing_code),
              ifsc_code = VALUES(ifsc_code),
              tax_pan_ssn_encrypted = VALUES(tax_pan_ssn_encrypted),
              tax_pan_ssn_masked = VALUES(tax_pan_ssn_masked),
              pan_number = VALUES(pan_number),
              uan_number = VALUES(uan_number),
              uan_number_encrypted = VALUES(uan_number_encrypted),
              uan_number_masked = VALUES(uan_number_masked),
              gateway_contact_id = VALUES(gateway_contact_id),
              gateway_fund_account_id = VALUES(gateway_fund_account_id),
              bank_verification_status = VALUES(bank_verification_status),
              updated_at = CURRENT_TIMESTAMP
            """,
            (
                payload.employeeId,
                payload.baseSalary,
                payload.hra,
                payload.specialAllowances,
                payload.pfDeduction,
                payload.taxDeduction,
                computed["netPayable"],
                holder,
                payload.bankName.strip(),
                acc_enc,
                acc_masked,
                ifsc,
                ifsc,
                tax_enc,
                tax_display,
                tax_display,
                uan_masked,
                uan_enc,
                uan_masked,
                gw_contact,
                gw_fa,
                bank_status,
            ),
        )

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="UPDATE_SALARY_STRUCTURE",
        target_entity=f"{emp['employeeCode']} ({emp['fullName']})",
        change_summary=(
            f"Saved compensation (Net ₹{computed['netPayable']:,.2f}) and AES-256 encrypted bank "
            f"({acc_masked}, {ifsc}) & UAN ({uan_masked or 'N/A'})."
        ),
    )
    return {
        "employeeId": payload.employeeId,
        "netPayable": computed["netPayable"],
        "accountHolderName": holder,
        "accountNumberMasked": acc_masked,
        "ifscRoutingCode": ifsc,
        "ifscCode": ifsc,
        "taxPanSsnMasked": tax_display,
        "panNumber": tax_display,
        "uanNumber": uan_masked,
        "gatewayContactId": gw_contact,
        "gatewayFundAccountId": gw_fa,
        "bankVerificationStatus": bank_status,
    }


@router.post("/payroll/verify-bank")
async def verify_bank(
    payload: VerifyBankPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    try:
        result = await verify_employee_bank_account(
            employee_id=payload.employeeId,
            account_holder_name=payload.accountHolderName,
            bank_name=payload.bankName,
            account_number=payload.accountNumber,
            ifsc_code=payload.ifscCode,
        )
    except ValueError as exc:
        code = str(exc)
        if code == "EMPLOYEE_NOT_FOUND":
            raise HTTPException(status_code=404, detail="Employee not found.") from exc
        if code == "INVALID_IFSC":
            raise HTTPException(
                status_code=400, detail="Enter a valid 11-character IFSC code before running Penny Drop."
            ) from exc
        if code == "INVALID_ACCOUNT_NUMBER":
            raise HTTPException(
                status_code=400,
                detail="Enter a valid 6 to 20 digit bank account number before running Penny Drop.",
            ) from exc
        raise HTTPException(status_code=400, detail=code) from exc

    proof = (
        {
            "contactId": result["gatewayContactId"],
            "fundAccountId": result["gatewayFundAccountId"],
            "signature": sign_penny_drop_proof(
                result["employeeId"],
                result["ifscCode"],
                result["accountNumberMasked"],
                result["gatewayContactId"],
                result["gatewayFundAccountId"],
            ),
        }
        if result["bankVerificationStatus"] == "PENNY_DROP_VERIFIED"
        else None
    )

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="VERIFY_BANK",
        target_entity=f"employee#{result['employeeId']} ({result['accountNumberMasked']})",
        change_summary=f"Ran ₹1 Penny Drop via {result['provider']} — status: {result['bankVerificationStatus']}.",
    )
    return {**result, "verificationProof": proof}


@router.get("/payroll/payslips")
def list_payslips(
    month: int = Query(default=0),
    year: int = Query(default=0),
    status: str = Query(default=""),
    paginated: bool = Query(default=False),
    page: int = Query(default=1, ge=1),
    pageSize: int = Query(default=50, ge=1, le=200),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> Any:
    where: list[str] = ["e.deleted_at IS NULL"]
    params: list[Any] = []
    if user["role"] == "EMPLOYEE":
        where.append("p.employee_id = %s")
        params.append(user["employeeId"] or -1)
    if 1 <= month <= 12:
        where.append("p.month = %s")
        params.append(month)
    if year >= 2000:
        where.append("p.year = %s")
        params.append(year)
    if status.strip() in ("DRAFT", "PROCESSED", "PAID"):
        where.append("p.payment_status = %s")
        params.append(status.strip())

    where_sql = f"WHERE {' AND '.join(where)}" if where else ""
    rows = fetch_all(
        f"""
        SELECT
          p.id,
          p.employee_id AS employeeId,
          e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          d.name AS departmentName,
          p.month,
          p.year,
          p.gross_earnings AS grossEarnings,
          p.total_deductions AS totalDeductions,
          p.net_payable AS netPayable,
          p.payment_status AS paymentStatus,
          COALESCE(p.approval_status, 'APPROVED') AS approvalStatus,
          p.approved_by AS approvedBy,
          p.approved_at AS approvedAt,
          COALESCE(p.lop_days, 0) AS lopDays,
          COALESCE(p.reimbursement_amount, 0) AS reimbursementAmount,
          COALESCE(p.epf_deduction, 0) AS epfDeduction,
          COALESCE(p.esi_deduction, 0) AS esiDeduction,
          COALESCE(p.pt_deduction, 0) AS ptDeduction,
          COALESCE(p.tds_deduction, 0) AS tdsDeduction,
          p.paid_at AS paidAt,
          COALESCE(p.account_holder_name, s.account_holder_name, CONCAT(e.first_name, ' ', e.last_name)) AS accountHolderName,
          COALESCE(p.bank_name, s.bank_name) AS bankName,
          COALESCE(p.account_number_masked, s.account_number_masked) AS accountNumberMasked,
          COALESCE(p.ifsc_routing_code, s.ifsc_code, s.ifsc_routing_code) AS ifscRoutingCode,
          COALESCE(p.pan_number, s.pan_number, s.tax_pan_ssn_masked) AS panNumber,
          COALESCE(s.uan_number_masked, p.uan_number, s.uan_number) AS uanNumber,
          COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus,
          COALESCE(p.payout_mode, 'IMPS') AS payoutMode,
          p.gateway_payout_id AS gatewayPayoutId,
          p.utr_number AS utrNumber,
          COALESCE(p.disbursement_status, 'PENDING') AS disbursementStatus,
          p.disbursed_at AS disbursedAt
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        INNER JOIN departments d ON d.id = e.department_id
        LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
        {where_sql}
        ORDER BY p.year DESC, p.month DESC, e.employee_code ASC
        """,
        params,
    )
    return paginate_list(rows, page, pageSize) if paginated else rows


@router.get("/payroll/payslips/{payslip_id}/pdf")
def download_payslip_pdf(
    payslip_id: int,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
):
    row = fetch_one(
        """
        SELECT
          p.id, p.employee_id AS employeeId, e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          d.name AS departmentName, p.month, p.year,
          p.gross_earnings AS grossEarnings, p.total_deductions AS totalDeductions,
          p.net_payable AS netPayable, p.payment_status AS paymentStatus,
          COALESCE(p.bank_name, s.bank_name) AS bankName,
          COALESCE(p.account_number_masked, s.account_number_masked) AS accountNumberMasked,
          COALESCE(p.ifsc_routing_code, s.ifsc_code, s.ifsc_routing_code) AS ifscRoutingCode,
          COALESCE(p.pan_number, s.pan_number, s.tax_pan_ssn_masked) AS panNumber,
          COALESCE(s.uan_number_masked, p.uan_number, s.uan_number) AS uanNumber,
          COALESCE(p.payout_mode, 'IMPS') AS payoutMode,
          p.utr_number AS utrNumber
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        INNER JOIN departments d ON d.id = e.department_id
        LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
        WHERE p.id = %s
        """,
        (payslip_id,),
    )
    if not row:
        raise HTTPException(status_code=404, detail="Payslip not found.")
    if not is_hr_or_admin(user) and user.get("employeeId") != int(row["employeeId"]):
        raise HTTPException(status_code=403, detail="You can only download your own payslip.")

    pdf_bytes = generate_payslip_pdf(row, get_company_settings())
    fname = f"Payslip_{row['employeeCode']}_{row['year']}_{int(row['month']):02d}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{fname}"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/payroll/run", status_code=201)
def run_monthly_payroll(
    payload: PayrollRunPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    """
    Runs LOP-prorated monthly payroll using attendance_logs, policy_configurations (EPF/ESI/PT),
    tax_declarations (Indian TDS), and folds APPROVED unpaid reimbursements into gross earnings.
    In production (or when requireApproval=True), enforces Maker-Checker PENDING_APPROVAL.
    """
    settings = get_settings()
    policy = get_policy_configuration()
    enforce_approval = True if settings.is_production else bool(payload.requireApproval)
    initial_approval_status = "PENDING_APPROVAL" if enforce_approval else "APPROVED"

    days_in_month = calendar.monthrange(payload.year, payload.month)[1]
    month_start = f"{payload.year:04d}-{payload.month:02d}-01"
    month_end = f"{payload.year:04d}-{payload.month:02d}-{days_in_month:02d}"
    fy = _indian_fiscal_year(payload.month, payload.year)

    created_count = 0
    skipped_count = 0
    reimbursements_folded = 0

    with get_db_cursor(dictionary=True) as (_, cursor):
        cursor.execute(
            """
            SELECT s.employee_id, s.base_salary, s.hra, s.special_allowances, s.pf_deduction, s.tax_deduction,
                   COALESCE(NULLIF(TRIM(s.account_holder_name), ''), CONCAT(e.first_name, ' ', e.last_name)) AS account_holder_name,
                   s.bank_name, s.account_number_masked, s.ifsc_routing_code, s.tax_pan_ssn_masked, s.uan_number
            FROM salary_structures s
            INNER JOIN employees e ON e.id = s.employee_id
            WHERE e.employment_status IN ('ACTIVE', 'ON_NOTICE') AND e.deleted_at IS NULL
            """
        )
        eligible = cursor.fetchall()

        # Pre-load LOP days per employee from attendance_logs
        cursor.execute(
            """
            SELECT employee_id,
                   SUM(CASE WHEN status = 'ABSENT' THEN 1.0 WHEN status = 'HALF_DAY' THEN 0.5 ELSE 0.0 END) AS lop_days
            FROM attendance_logs
            WHERE attendance_date BETWEEN %s AND %s
            GROUP BY employee_id
            """,
            (month_start, month_end),
        )
        lop_map = {int(r["employee_id"]): float(r["lop_days"] or 0.0) for r in cursor.fetchall()}

        # Pre-load tax declarations for current fiscal year
        cursor.execute(
            """
            SELECT employee_id, tax_regime, section_80c, section_80d, hra_exemption, other_exemptions
            FROM tax_declarations
            WHERE fiscal_year = %s
            """,
            (fy,),
        )
        tax_decl_map = {int(r["employee_id"]): r for r in cursor.fetchall()}

        for emp in eligible:
            emp_id = int(emp["employee_id"])
            cursor.execute(
                "SELECT id FROM payslips WHERE employee_id = %s AND month = %s AND year = %s",
                (emp_id, payload.month, payload.year),
            )
            if cursor.fetchone():
                skipped_count += 1
                continue

            lop_days = min(float(days_in_month), lop_map.get(emp_id, 0.0))
            proration = max(0.0, (days_in_month - lop_days) / float(days_in_month))

            base_prorated = round(float(emp["base_salary"]) * proration, 2)
            hra_prorated = round(float(emp["hra"]) * proration, 2)
            spec_prorated = round(float(emp["special_allowances"]) * proration, 2)
            salary_gross = round(base_prorated + hra_prorated + spec_prorated, 2)

            # Approved & unpaid reimbursements folded into this monthly payslip
            cursor.execute(
                """
                SELECT id, amount FROM reimbursement_claims
                WHERE employee_id = %s AND status = 'APPROVED' AND payslip_id IS NULL
                FOR UPDATE
                """,
                (emp_id,),
            )
            claims = cursor.fetchall()
            reimb_total = round(sum(float(c["amount"]) for c in claims), 2)
            gross_earnings = round(salary_gross + reimb_total, 2)

            # Policy-driven EPF, ESI, Professional Tax & TDS
            epf_ded = (
                round(base_prorated * (policy["epfEmployeePct"] / 100.0), 2)
                if policy["epfEmployeePct"] > 0
                else round(float(emp["pf_deduction"]) * proration, 2)
            )
            esi_ded = (
                round(salary_gross * (policy["esiEmployeePct"] / 100.0), 2)
                if (policy["esiEnabled"] and salary_gross <= policy["esiWageThreshold"] and salary_gross > 0)
                else 0.0
            )
            pt_ded = (
                round(float(policy["professionalTaxMonthly"]), 2)
                if (policy["professionalTaxEnabled"] and salary_gross >= 15000.0)
                else 0.0
            )

            decl = tax_decl_map.get(emp_id)
            if decl:
                annual_gross = (
                    float(emp["base_salary"]) + float(emp["hra"]) + float(emp["special_allowances"])
                ) * 12.0
                tds_info = _compute_tds_summary(
                    annual_gross=annual_gross,
                    regime=decl["tax_regime"],
                    section_80c=float(decl["section_80c"]),
                    section_80d=float(decl["section_80d"]),
                    hra_exemption=float(decl["hra_exemption"]),
                    other_exemptions=float(decl["other_exemptions"]),
                )
                tds_ded = float(tds_info["monthlyTds"])
            else:
                tds_ded = round(float(emp["tax_deduction"]) * proration, 2)

            total_deductions = round(epf_ded + esi_ded + pt_ded + tds_ded, 2)
            net_payable = round(max(0.0, gross_earnings - total_deductions), 2)

            cursor.execute(
                """
                INSERT INTO payslips (
                  employee_id, month, year, gross_earnings, total_deductions, net_payable, payment_status,
                  approval_status, approved_by, approved_at,
                  lop_days, reimbursement_amount, epf_deduction, esi_deduction, pt_deduction, tds_deduction,
                  account_holder_name, bank_name, account_number_masked, ifsc_routing_code, pan_number, uan_number
                ) VALUES (%s,%s,%s,%s,%s,%s,'DRAFT',%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                """,
                (
                    emp_id,
                    payload.month,
                    payload.year,
                    gross_earnings,
                    total_deductions,
                    net_payable,
                    initial_approval_status,
                    None if enforce_approval else user["userId"],
                    None if enforce_approval else now_utc_mysql(),
                    lop_days,
                    reimb_total,
                    epf_ded,
                    esi_ded,
                    pt_ded,
                    tds_ded,
                    emp["account_holder_name"],
                    emp["bank_name"],
                    emp["account_number_masked"],
                    emp["ifsc_routing_code"],
                    emp["tax_pan_ssn_masked"],
                    emp["uan_number"],
                ),
            )
            payslip_id = int(cursor.lastrowid)
            if claims:
                claim_ids = [int(c["id"]) for c in claims]
                ph = ",".join(["%s"] * len(claim_ids))
                cursor.execute(
                    f"UPDATE reimbursement_claims SET payslip_id = %s, updated_at = CURRENT_TIMESTAMP WHERE id IN ({ph})",
                    [payslip_id, *claim_ids],
                )
                reimbursements_folded += len(claim_ids)
            created_count += 1

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="RUN_PAYROLL_BATCH",
        target_entity=f"Payroll {payload.month}/{payload.year}",
        change_summary=(
            f"Generated {created_count} LOP/policy-aware payslips ({skipped_count} existed, "
            f"{reimbursements_folded} reimbursements folded, approval={initial_approval_status}) for {payload.month}/{payload.year}."
        ),
    )
    return {
        "createdCount": created_count,
        "skippedCount": skipped_count,
        "reimbursementsFolded": reimbursements_folded,
        "approvalStatus": initial_approval_status,
        "month": payload.month,
        "year": payload.year,
    }


@router.post("/payroll/payslips/approve")
def approve_payslips(
    payload: ApprovePayslipsPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    if payload.decision not in ("APPROVED", "REJECTED"):
        raise HTTPException(status_code=400, detail="decision must be APPROVED or REJECTED.")

    # Enforce 2FA TOTP verification during payroll approval if approver has 2FA enabled
    u_row = fetch_one("SELECT totp_enabled, totp_secret FROM users WHERE user_id = %s", (user["userId"],))
    if u_row and u_row.get("totp_enabled") and u_row.get("totp_secret"):
        code = (payload.totpCode or "").strip()
        if not code or not pyotp.TOTP(str(u_row["totp_secret"])).verify(code, valid_window=1):
            raise HTTPException(
                status_code=401,
                detail="Valid 6-digit 2FA authenticator code is required to approve payroll.",
            )

    now_mysql = now_utc_mysql()
    with get_db_cursor(dictionary=False) as (_, cursor):
        if payload.payslipIds:
            ph = ",".join(["%s"] * len(payload.payslipIds))
            cursor.execute(
                f"""
                UPDATE payslips
                SET approval_status = %s, approved_by = %s, approved_at = %s, updated_at = CURRENT_TIMESTAMP
                WHERE month = %s AND year = %s AND id IN ({ph}) AND disbursement_status = 'PENDING'
                """,
                [payload.decision, user["userId"], now_mysql, payload.month, payload.year, *payload.payslipIds],
            )
        else:
            cursor.execute(
                """
                UPDATE payslips
                SET approval_status = %s, approved_by = %s, approved_at = %s, updated_at = CURRENT_TIMESTAMP
                WHERE month = %s AND year = %s AND disbursement_status = 'PENDING'
                """,
                (payload.decision, user["userId"], now_mysql, payload.month, payload.year),
            )
        updated_count = cursor.rowcount

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="APPROVE_PAYROLL_BATCH",
        target_entity=f"Payroll {payload.month}/{payload.year}",
        change_summary=f"Maker-Checker set approval_status={payload.decision} on {updated_count} payslip(s).",
    )
    return {
        "decision": payload.decision,
        "updatedCount": updated_count,
        "month": payload.month,
        "year": payload.year,
    }


@router.post("/payroll/payslips/email-batch")
def email_payslips_batch(
    payload: EmailPayslipsPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    rows = fetch_all(
        """
        SELECT p.id, p.net_payable AS netPayable, e.email, CONCAT(e.first_name, ' ', e.last_name) AS name
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        WHERE p.month = %s AND p.year = %s AND e.deleted_at IS NULL
        """,
        (payload.month, payload.year),
    )
    settings = get_settings()
    queued = 0
    for r in rows:
        html = (
            f"<p>Hi {r['name']},</p>"
            f"<p>Your payslip for <b>{payload.month:02d}/{payload.year}</b> is ready "
            f"(Net Payable: <b>INR {float(r['netPayable']):,.2f}</b>).</p>"
            f"<p><a href=\"{settings.app_base_url.rstrip('/')}/payroll\">View &amp; Download Payslip PDF</a></p>"
        )
        enqueue_job(
            "SEND_EMAIL",
            {
                "to_email": r["email"],
                "subject": f"Kestrel HR Payslip Ready — {payload.month:02d}/{payload.year}",
                "html_body": html,
            },
        )
        queued += 1
    outcome = process_pending_jobs(limit=50)
    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="EMAIL_PAYSLIPS_BATCH",
        target_entity=f"Payroll {payload.month}/{payload.year}",
        change_summary=f"Queued {queued} payslip notification email(s) (processed={outcome['processed']}).",
    )
    return {"queued": queued, **outcome}


@router.get("/payroll/export-epf-ecr")
def export_epf_ecr(
    request: Request,
    month: int = Query(..., ge=1, le=12),
    year: int = Query(..., ge=2020, le=2040),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
):
    rows = fetch_all(
        """
        SELECT
          COALESCE(NULLIF(TRIM(s.uan_number_masked), ''), p.uan_number, s.uan_number, '101000000000') AS uan,
          CONCAT(e.first_name, ' ', e.last_name) AS memberName,
          p.gross_earnings AS grossWages,
          COALESCE(s.base_salary, 0) AS epfWages,
          COALESCE(p.epf_deduction, 0) AS epfDeduction,
          COALESCE(p.lop_days, 0) AS lopDays
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
        WHERE p.month = %s AND p.year = %s
        ORDER BY e.employee_code ASC
        """,
        (month, year),
    )
    if not rows:
        raise HTTPException(status_code=404, detail="No payslips found for the selected month and year.")

    ecr_text = build_epf_ecr_text(rows)
    filename = f"EPFO_ECR_{year}_{month:02d}.txt"
    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="EXPORT_EPF_ECR",
        target_entity=filename,
        change_summary=f"Exported EPFO ECR statutory return ({len(rows)} members) for {month:02d}/{year}.",
    )
    return PlainTextResponse(
        content=ecr_text,
        media_type="text/plain; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/payroll/export-esic-csv")
def export_esic_csv(
    request: Request,
    month: int = Query(..., ge=1, le=12),
    year: int = Query(..., ge=2020, le=2040),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
):
    policy = get_policy_configuration()
    days_in_month = calendar.monthrange(year, month)[1]
    rows = fetch_all(
        """
        SELECT
          e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          p.gross_earnings AS grossWages,
          COALESCE(p.esi_deduction, 0) AS esiEmployee,
          COALESCE(p.lop_days, 0) AS lopDays
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        WHERE p.month = %s AND p.year = %s
        ORDER BY e.employee_code ASC
        """,
        (month, year),
    )
    if not rows:
        raise HTTPException(status_code=404, detail="No payslips found for the selected month and year.")

    enriched = []
    for r in rows:
        gross = float(r["grossWages"])
        esi_emp = float(r["esiEmployee"])
        esi_er = round(gross * (policy["esiEmployerPct"] / 100.0), 2) if esi_emp > 0 else 0.0
        enriched.append(
            {
                "employeeCode": r["employeeCode"],
                "employeeName": r["employeeName"],
                "daysWorked": max(0, round(days_in_month - float(r["lopDays"]), 1)),
                "grossWages": gross,
                "esiEmployee": esi_emp,
                "esiEmployer": esi_er,
            }
        )
    csv_text = build_esic_return_csv(enriched)
    filename = f"ESIC_Return_{year}_{month:02d}.csv"
    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="EXPORT_ESIC_CSV",
        target_entity=filename,
        change_summary=f"Exported ESIC statutory contribution CSV ({len(enriched)} rows) for {month:02d}/{year}.",
    )
    return PlainTextResponse(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/payroll/disburse-gateway")
async def disburse_gateway(
    payload: DisburseGatewayPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    if payload.payoutMode not in ("IMPS", "NEFT", "RTGS"):
        raise HTTPException(status_code=400, detail="Invalid payoutMode")
    summary = await disburse_payslips_via_gateway(
        month=payload.month,
        year=payload.year,
        payout_mode=payload.payoutMode,
        payslip_ids=payload.payslipIds,
    )
    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="DISBURSE_PAYOUTS",
        target_entity=f"Payroll {payload.month}/{payload.year} ({payload.payoutMode})",
        change_summary=(
            f"Disbursed {summary['disbursedCount']} payouts via {summary['provider']} "
            f"({summary['skippedAlreadyDisbursedCount']} already disbursed, "
            f"{summary['skippedUnapprovedCount']} awaiting approval, "
            f"{summary['skippedUnverifiedCount']} unverified)."
        ),
    )
    return summary


@router.get("/payroll/export-neft-csv")
def export_neft_csv(
    request: Request,
    month: int = Query(..., ge=1, le=12),
    year: int = Query(..., ge=2020, le=2040),
    mode: str = Query(default="NEFT"),
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
):
    default_mode = mode.strip().upper() if mode.strip().upper() in ("NEFT", "IMPS", "RTGS") else "NEFT"
    res = export_corporate_neft_csv_for_period(month, year, default_mode)
    if res["rowCount"] == 0:
        raise HTTPException(
            status_code=404,
            detail="No payslips found for the selected month and year. Run the monthly batch first.",
        )

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="EXPORT_NEFT_CSV",
        target_entity=res["filename"],
        change_summary=f"Downloaded Corporate Bank {default_mode} bulk upload CSV ({res['rowCount']} rows) for {month}/{year}.",
    )
    return PlainTextResponse(
        content=res["csv"],
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{res["filename"]}"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/webhooks/payout-status")
async def payout_status_webhook(request: Request) -> dict[str, Any]:
    raw_bytes = await request.body()
    raw_body = raw_bytes.decode("utf-8", errors="replace")
    sig_check = verify_payout_webhook_request(raw_body, dict(request.headers))
    if not sig_check["valid"]:
        raise HTTPException(status_code=401, detail=sig_check.get("reason") or "Invalid webhook signature")

    try:
        body_json = json.loads(raw_body) if raw_body.strip() else {}
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="Webhook JSON body is required.") from exc

    if not isinstance(body_json, dict):
        raise HTTPException(status_code=400, detail="Webhook JSON body is required.")

    try:
        result = apply_payout_webhook_update(body_json)
    except ValueError as exc:
        code = str(exc)
        if code == "INVALID_WEBHOOK_PAYLOAD":
            raise HTTPException(
                status_code=400, detail="Webhook payload missing required payout identifier or status."
            ) from exc
        if code == "PAYSLIP_NOT_FOUND":
            raise HTTPException(status_code=404, detail="Matching payslip payout record not found.") from exc
        raise HTTPException(status_code=400, detail=code) from exc

    write_audit_log(
        actor_name="Payout Webhook",
        actor_role="SYSTEM",
        module="PAYROLL",
        action_type="WEBHOOK_SETTLEMENT",
        target_entity=f"payslip#{result['payslipId']}",
        change_summary=(
            f"Payout webhook updated disbursement status to {result['disbursementStatus']}"
            + (f" (UTR: {result['utrNumber']})." if result.get("utrNumber") else ".")
        ),
    )
    return {"received": True, **result}


@router.patch("/payroll/payslips/{payslip_id}/status")
def update_payslip_status(
    payslip_id: int,
    payload: PayslipStatusPayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    if payslip_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid payslip ID")
    if payload.paymentStatus not in ("DRAFT", "PROCESSED", "PAID"):
        raise HTTPException(status_code=400, detail="Invalid payment status")

    paid_at = now_utc_mysql() if payload.paymentStatus == "PAID" else None
    with get_db_cursor(dictionary=True) as (_, cursor):
        cursor.execute(
            """
            UPDATE payslips
            SET payment_status = %s, paid_at = %s, updated_at = CURRENT_TIMESTAMP
            WHERE id = %s
            """,
            (payload.paymentStatus, paid_at, payslip_id),
        )
        if payload.paymentStatus == "PAID":
            cursor.execute(
                "UPDATE reimbursement_claims SET status = 'PAID', updated_at = CURRENT_TIMESTAMP WHERE payslip_id = %s AND status = 'APPROVED'",
                (payslip_id,),
            )
        cursor.execute(
            """
            SELECT id, employee_id AS employeeId, month, year,
                   gross_earnings AS grossEarnings, total_deductions AS totalDeductions,
                   net_payable AS netPayable, payment_status AS paymentStatus, paid_at AS paidAt
            FROM payslips WHERE id = %s
            """,
            (payslip_id,),
        )
        updated = serialize_row(cursor.fetchone())
        if not updated:
            raise HTTPException(status_code=404, detail="Payslip not found")

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="UPDATE_PAYSLIP_STATUS",
        target_entity=f"payslip#{payslip_id}",
        change_summary=f"Marked payslip #{payslip_id} as {payload.paymentStatus}.",
    )
    return updated


@router.get("/payroll/reimbursements")
def list_reimbursements(
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> list[dict[str, Any]]:
    only_self = user["role"] == "EMPLOYEE"
    return fetch_all(
        f"""
        SELECT
          r.id,
          r.employee_id AS employeeId,
          e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          d.name AS departmentName,
          r.category,
          r.amount,
          r.claim_date AS claimDate,
          r.description,
          r.status,
          r.payslip_id AS payslipId
        FROM reimbursement_claims r
        INNER JOIN employees e ON e.id = r.employee_id
        INNER JOIN departments d ON d.id = e.department_id
        WHERE e.deleted_at IS NULL {"AND r.employee_id = %s" if only_self else ""}
        ORDER BY CASE WHEN r.status = 'PENDING' THEN 0 ELSE 1 END, r.claim_date DESC
        """,
        (user["employeeId"] or -1,) if only_self else (),
    )


@router.post("/payroll/reimbursements", status_code=201)
def create_reimbursement(
    payload: ReimbursementCreatePayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER", "EMPLOYEE")),
) -> dict[str, Any]:
    if payload.category not in ("TRAVEL", "EQUIPMENT", "MEALS", "LEARNING", "INTERNET", "OTHER"):
        raise HTTPException(status_code=400, detail="Invalid reimbursement category")
    target_emp_id = int(user["employeeId"]) if (user["role"] == "EMPLOYEE" and user["employeeId"]) else payload.employeeId

    with get_db_cursor(dictionary=True) as (_, cursor):
        cursor.execute(
            """
            INSERT INTO reimbursement_claims (employee_id, category, amount, claim_date, description, status)
            VALUES (%s, %s, %s, %s, %s, 'PENDING')
            """,
            (target_emp_id, payload.category, payload.amount, payload.claimDate, payload.description.strip()),
        )
        rid = int(cursor.lastrowid)
        cursor.execute(
            """
            SELECT id, employee_id AS employeeId, category, amount, claim_date AS claimDate,
                   description, status, created_at AS createdAt, updated_at AS updatedAt
            FROM reimbursement_claims WHERE id = %s
            """,
            (rid,),
        )
        created = serialize_row(cursor.fetchone())

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="SUBMIT_REIMBURSEMENT",
        target_entity=f"reimbursement#{rid}",
        change_summary=f"Submitted {payload.category} reimbursement claim of ₹{payload.amount}.",
    )
    return created


@router.patch("/payroll/reimbursements/{claim_id}")
def update_reimbursement(
    claim_id: int,
    payload: ReimbursementUpdatePayload,
    request: Request,
    user: dict[str, Any] = Depends(require_roles("SUPER_ADMIN", "HR_MANAGER")),
) -> dict[str, Any]:
    if claim_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid reimbursement ID")
    if payload.status not in ("PENDING", "APPROVED", "PAID", "REJECTED"):
        raise HTTPException(status_code=400, detail="Invalid claim status")

    with get_db_cursor(dictionary=True) as (_, cursor):
        cursor.execute(
            "UPDATE reimbursement_claims SET status = %s, updated_at = CURRENT_TIMESTAMP WHERE id = %s",
            (payload.status, claim_id),
        )
        cursor.execute(
            """
            SELECT id, employee_id AS employeeId, category, amount, claim_date AS claimDate,
                   description, status, payslip_id AS payslipId, created_at AS createdAt, updated_at AS updatedAt
            FROM reimbursement_claims WHERE id = %s
            """,
            (claim_id,),
        )
        updated = serialize_row(cursor.fetchone())
        if not updated:
            raise HTTPException(status_code=404, detail="Reimbursement claim not found")

    write_audit_log(
        request=request,
        user=user,
        module="PAYROLL",
        action_type="UPDATE_REIMBURSEMENT",
        target_entity=f"reimbursement#{claim_id}",
        change_summary=f"Updated reimbursement claim #{claim_id} status to {payload.status}.",
    )
    return updated

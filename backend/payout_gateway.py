"""
Payout Gateway integration (Sandbox + Live RazorpayX + Live Cashfree),
₹1 Penny Drop bank verification, idempotent Maker-Checker batch salary disbursements,
hardened HMAC-SHA256 webhook verification, and Corporate Net-Banking NEFT CSV export.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
from typing import Any

import httpx

from backend.config import get_settings
from backend.db import fetch_all, fetch_one, get_db_cursor, now_utc_iso, now_utc_mysql
from backend.hris_logic import (
    build_corporate_neft_csv,
    decrypt_sensitive_field,
    encrypt_sensitive_field,
    generate_deterministic_utr,
    is_valid_ifsc_code,
    mask_bank_account_number,
    verify_hmac_signature,
)
from backend.logging_config import logger

RAZORPAYX_API_BASE = "https://api.razorpay.com/v1"
CASHFREE_API_BASE = "https://payout-api.cashfree.com/payout/v1"
MONTH_ABBR = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def sign_penny_drop_proof(
    employee_id: int,
    ifsc_code: str,
    account_masked: str,
    contact_id: str | None,
    fund_account_id: str | None,
) -> str:
    secret = get_settings().signing_secret_bytes
    data = f"{employee_id}|{ifsc_code}|{account_masked}|{contact_id or ''}|{fund_account_id or ''}"
    return hmac.new(secret, data.encode("utf-8"), hashlib.sha256).hexdigest()


def verify_penny_drop_proof(
    employee_id: int,
    ifsc_code: str,
    account_masked: str,
    contact_id: str | None,
    fund_account_id: str | None,
    proof: str | None,
) -> bool:
    if not proof:
        return False
    expected = sign_penny_drop_proof(employee_id, ifsc_code, account_masked, contact_id, fund_account_id)
    return hmac.compare_digest(expected.encode("utf-8"), proof.strip().encode("utf-8"))


def get_payout_gateway_status() -> dict[str, Any]:
    s = get_settings()
    requested = s.payout_gateway_provider.strip().upper()
    has_rzp = bool(s.razorpayx_key_id.strip() and s.razorpayx_key_secret.strip() and s.razorpayx_account_number.strip())
    has_cf = bool(s.cashfree_client_id.strip() and s.cashfree_client_secret.strip())

    if (requested == "RAZORPAYX" or not requested) and has_rzp:
        return {
            "provider": "RAZORPAYX",
            "sandboxMode": False,
            "configuredLive": True,
            "supportedModes": ["IMPS", "NEFT", "RTGS"],
        }
    if (requested == "CASHFREE" or not requested) and has_cf:
        return {
            "provider": "CASHFREE",
            "sandboxMode": False,
            "configuredLive": True,
            "supportedModes": ["IMPS", "NEFT", "RTGS"],
        }
    return {
        "provider": "SANDBOX",
        "sandboxMode": True,
        "configuredLive": False,
        "supportedModes": ["IMPS", "NEFT", "RTGS"],
    }


def _run_sandbox_penny_drop(
    employee_id: int,
    account_holder_name: str,
    account_number: str,
    ifsc_code: str,
) -> dict[str, Any]:
    if account_number.endswith("0000"):
        return {
            "status": "FAILED",
            "contactId": None,
            "fundAccountId": None,
            "registeredName": account_holder_name,
            "message": "Sandbox ₹1 Penny Drop rejected by destination bank (test failure account ending in 0000).",
        }
    digest = hashlib.sha256(
        f"sbx-penny:{employee_id}:{account_number}:{ifsc_code}".encode("utf-8")
    ).hexdigest()
    return {
        "status": "PENNY_DROP_VERIFIED",
        "contactId": f"cont_sbx_{digest[:12]}",
        "fundAccountId": f"fa_sbx_{digest[12:24]}",
        "registeredName": account_holder_name.upper(),
        "message": "₹1.00 Sandbox Penny Drop succeeded — beneficiary bank account active and matched.",
    }


async def _run_razorpayx_penny_drop(params: dict[str, str]) -> dict[str, Any]:
    s = get_settings()
    auth = "Basic " + base64.b64encode(f"{s.razorpayx_key_id.strip()}:{s.razorpayx_key_secret.strip()}".encode("utf-8")).decode("ascii")
    headers = {"Authorization": auth, "Content-Type": "application/json"}

    async with httpx.AsyncClient(timeout=20.0) as client:
        c_res = await client.post(
            f"{RAZORPAYX_API_BASE}/contacts",
            headers=headers,
            json={
                "name": params["name"],
                "email": params["email"],
                "contact": params["phone"],
                "type": "employee",
                "reference_id": params["employeeCode"],
            },
        )
        c_res.raise_for_status()
        contact_id = c_res.json()["id"]

        fa_res = await client.post(
            f"{RAZORPAYX_API_BASE}/fund_accounts",
            headers=headers,
            json={
                "contact_id": contact_id,
                "account_type": "bank_account",
                "bank_account": {
                    "name": params["accountHolderName"],
                    "ifsc": params["ifscCode"],
                    "account_number": params["accountNumber"],
                },
            },
        )
        fa_res.raise_for_status()
        fa_id = fa_res.json()["id"]

        val_res = await client.post(
            f"{RAZORPAYX_API_BASE}/fund_accounts/validations",
            headers=headers,
            json={
                "account_number": s.razorpayx_account_number.strip(),
                "fund_account": {"id": fa_id},
                "amount": 100,
                "currency": "INR",
                "notes": {"purpose": "Kestrel HR Penny Drop", "employeeCode": params["employeeCode"]},
            },
        )
        val_res.raise_for_status()
        val_data = val_res.json()

    active = (
        val_data.get("status") in ("completed", "created")
        or (val_data.get("results") or {}).get("account_status") == "active"
    )
    return {
        "status": "PENNY_DROP_VERIFIED" if active else "FAILED",
        "contactId": contact_id,
        "fundAccountId": fa_id,
        "registeredName": (val_data.get("results") or {}).get("registered_name") or params["accountHolderName"],
        "message": (
            "₹1 Penny Drop verified via RazorpayX Fund Account Validation."
            if active
            else "Bank account validation failed at RazorpayX."
        ),
    }


async def _run_cashfree_penny_drop(params: dict[str, str]) -> dict[str, Any]:
    s = get_settings()
    async with httpx.AsyncClient(timeout=20.0) as client:
        auth_res = await client.post(
            f"{CASHFREE_API_BASE}/authorize",
            headers={
                "X-Client-Id": s.cashfree_client_id.strip(),
                "X-Client-Secret": s.cashfree_client_secret.strip(),
                "Content-Type": "application/json",
            },
        )
        auth_res.raise_for_status()
        token = (auth_res.json().get("data") or {}).get("token")
        if not token:
            raise RuntimeError("Cashfree bearer token missing in response")

        ver_res = await client.get(
            f"{CASHFREE_API_BASE}/validation/bankDetails",
            headers={"Authorization": f"Bearer {token}"},
            params={
                "name": params["accountHolderName"],
                "phone": params["phone"],
                "bankAccount": params["accountNumber"],
                "ifsc": params["ifscCode"],
            },
        )
        ver_data = ver_res.json()

    verified = ver_res.is_success and (ver_data.get("data") or {}).get("accountExists") == "YES"
    bene_id = f"cf_bene_{re.sub(r'[^A-Za-z0-9]', '', params['employeeCode'])}"
    acct_key = f"{params['accountNumber']}:{params['ifscCode']}".encode("utf-8")
    fa_id = f"cf_fa_{hashlib.sha256(acct_key).hexdigest()[:12]}"
    return {
        "status": "PENNY_DROP_VERIFIED" if verified else "FAILED",
        "contactId": bene_id,
        "fundAccountId": fa_id if verified else None,
        "registeredName": (ver_data.get("data") or {}).get("nameAtBank") or params["accountHolderName"],
        "message": (
            "₹1 Penny Drop verified via Cashfree Bank Verification."
            if verified
            else "Bank account could not be verified via Cashfree."
        ),
    }


async def verify_employee_bank_account(
    *,
    employee_id: int,
    account_holder_name: str | None = None,
    bank_name: str | None = None,
    account_number: str | None = None,
    ifsc_code: str | None = None,
) -> dict[str, Any]:
    emp = fetch_one(
        """
        SELECT id, employee_code, CONCAT(first_name, ' ', last_name) AS fullName, email, phone
        FROM employees WHERE id = %s AND deleted_at IS NULL
        """,
        (employee_id,),
    )
    if not emp:
        raise ValueError("EMPLOYEE_NOT_FOUND")

    existing = fetch_one(
        """
        SELECT id, account_holder_name, bank_name, account_number_encrypted, account_number_masked,
               COALESCE(NULLIF(TRIM(ifsc_code), ''), ifsc_routing_code) AS ifsc_code
        FROM salary_structures WHERE employee_id = %s
        """,
        (employee_id,),
    )

    holder = (account_holder_name or "").strip() or (existing["account_holder_name"] if existing else None) or emp["fullName"]
    ifsc = ((ifsc_code or "").strip() or (existing["ifsc_code"] if existing else "") or "").upper()
    raw_acct = (account_number or "").strip() or (
        decrypt_sensitive_field(existing["account_number_encrypted"]) if existing else ""
    )

    if not is_valid_ifsc_code(ifsc):
        raise ValueError("INVALID_IFSC")
    if not re.match(r"^\d{6,20}$", raw_acct):
        raise ValueError("INVALID_ACCOUNT_NUMBER")

    gw = get_payout_gateway_status()
    common_params = {
        "employeeCode": emp["employee_code"],
        "name": emp["fullName"],
        "email": emp["email"],
        "phone": emp["phone"],
        "accountHolderName": holder,
        "accountNumber": raw_acct,
        "ifscCode": ifsc,
    }
    if gw["provider"] == "RAZORPAYX":
        outcome = await _run_razorpayx_penny_drop(common_params)
    elif gw["provider"] == "CASHFREE":
        outcome = await _run_cashfree_penny_drop(common_params)
    else:
        outcome = _run_sandbox_penny_drop(emp["id"], holder, raw_acct, ifsc)

    masked = mask_bank_account_number(raw_acct)

    if existing:
        enc_acct = encrypt_sensitive_field(raw_acct) if (account_number or "").strip() else existing["account_number_encrypted"]
        final_bank = (bank_name or "").strip() or existing["bank_name"]
        with get_db_cursor() as (_, cursor):
            cursor.execute(
                """
                UPDATE salary_structures
                SET account_holder_name = %s,
                    bank_name = %s,
                    account_number_encrypted = %s,
                    account_number_masked = %s,
                    ifsc_routing_code = %s,
                    ifsc_code = %s,
                    gateway_contact_id = %s,
                    gateway_fund_account_id = %s,
                    bank_verification_status = %s,
                    updated_at = CURRENT_TIMESTAMP
                WHERE employee_id = %s
                """,
                (
                    holder, final_bank, enc_acct, masked, ifsc, ifsc,
                    outcome["contactId"], outcome["fundAccountId"], outcome["status"], employee_id,
                ),
            )

    return {
        "employeeId": employee_id,
        "provider": gw["provider"],
        "sandboxMode": gw["sandboxMode"],
        "bankVerificationStatus": outcome["status"],
        "gatewayContactId": outcome["contactId"],
        "gatewayFundAccountId": outcome["fundAccountId"],
        "registeredName": outcome["registeredName"],
        "accountNumberMasked": masked,
        "ifscCode": ifsc,
        "message": outcome["message"],
    }


async def _execute_single_gateway_payout(
    *,
    provider: str,
    payslip_id: int,
    fund_account_id: str,
    ifsc_code: str,
    amount: float,
    payout_mode: str,
    month: int,
    year: int,
) -> dict[str, str]:
    s = get_settings()
    idem_key = f"payslip_{payslip_id}"
    now_iso = now_utc_iso()
    now_mysql = now_utc_mysql()

    if provider == "RAZORPAYX":
        auth = "Basic " + base64.b64encode(
            f"{s.razorpayx_key_id.strip()}:{s.razorpayx_key_secret.strip()}".encode("utf-8")
        ).decode("ascii")
        async with httpx.AsyncClient(timeout=25.0) as client:
            res = await client.post(
                f"{RAZORPAYX_API_BASE}/payouts",
                headers={
                    "Authorization": auth,
                    "Content-Type": "application/json",
                    "X-Payout-Idempotency": idem_key,
                },
                json={
                    "account_number": s.razorpayx_account_number.strip(),
                    "fund_account_id": fund_account_id,
                    "amount": int(round(amount * 100)),
                    "currency": "INR",
                    "mode": payout_mode,
                    "purpose": "salary",
                    "queue_if_low_balance": True,
                    "reference_id": idem_key.upper(),
                    "narration": f"KestrelHR Sal {month}/{year}",
                },
            )
            res.raise_for_status()
            data = res.json()
        raw_st = str(data.get("status", "")).lower()
        norm_st = "PROCESSED" if raw_st == "processed" else ("REVERSED" if raw_st == "reversed" else "PROCESSING")
        return {
            "gatewayPayoutId": data["id"],
            "utrNumber": data.get("utr") or generate_deterministic_utr(ifsc_code, payslip_id, now_iso),
            "disbursementStatus": norm_st,
            "disbursedAt": now_mysql,
        }

    if provider == "CASHFREE":
        async with httpx.AsyncClient(timeout=25.0) as client:
            auth_res = await client.post(
                f"{CASHFREE_API_BASE}/authorize",
                headers={
                    "X-Client-Id": s.cashfree_client_id.strip(),
                    "X-Client-Secret": s.cashfree_client_secret.strip(),
                },
            )
            auth_res.raise_for_status()
            token = (auth_res.json().get("data") or {}).get("token")
            if not token:
                raise RuntimeError("Cashfree auth token missing")

            tr_res = await client.post(
                f"{CASHFREE_API_BASE}/requestTransfer",
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                json={
                    "beneId": fund_account_id,
                    "amount": f"{amount:.2f}",
                    "transferId": idem_key.upper(),
                    "transferMode": payout_mode.lower(),
                    "remarks": f"KestrelHR Salary {month}/{year}",
                },
            )
            tr_res.raise_for_status()
            tr_data = tr_res.json().get("data") or {}
        return {
            "gatewayPayoutId": tr_data.get("referenceId") or f"cf_pout_{payslip_id}",
            "utrNumber": tr_data.get("utr") or generate_deterministic_utr(ifsc_code, payslip_id, now_iso),
            "disbursementStatus": "PROCESSED",
            "disbursedAt": now_mysql,
        }

    # Built-in Sandbox Mode
    digest = hashlib.sha256(f"kestrel-sbx-payout:{idem_key}".encode("utf-8")).hexdigest()[:10]
    return {
        "gatewayPayoutId": f"pout_sbx_{payslip_id}_{digest}",
        "utrNumber": generate_deterministic_utr(ifsc_code, payslip_id, now_iso),
        "disbursementStatus": "PROCESSED",
        "disbursedAt": now_mysql,
    }


async def disburse_payslips_via_gateway(
    *,
    month: int,
    year: int,
    payout_mode: str = "IMPS",
    payslip_ids: list[int] | None = None,
) -> dict[str, Any]:
    gw = get_payout_gateway_status()
    rows = fetch_all(
        """
        SELECT
          p.id AS payslipId,
          p.employee_id AS employeeId,
          e.employee_code AS employeeCode,
          CONCAT(e.first_name, ' ', e.last_name) AS employeeName,
          p.net_payable AS netPayable,
          p.disbursement_status AS disbursementStatus,
          COALESCE(p.approval_status, 'APPROVED') AS approvalStatus,
          p.gateway_payout_id AS gatewayPayoutId,
          COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus,
          s.gateway_fund_account_id AS gatewayFundAccountId,
          COALESCE(NULLIF(TRIM(s.account_holder_name), ''), CONCAT(e.first_name, ' ', e.last_name)) AS accountHolderName,
          COALESCE(NULLIF(TRIM(s.ifsc_code), ''), s.ifsc_routing_code, p.ifsc_routing_code, 'HDFC0001234') AS ifscCode
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
        WHERE p.month = %s AND p.year = %s
        ORDER BY e.employee_code ASC
        """,
        (month, year),
    )

    scoped = [r for r in rows if r["payslipId"] in set(payslip_ids)] if payslip_ids else rows
    skipped_unverified = 0
    skipped_unapproved = 0
    skipped_already = 0
    failed = 0
    total_amount = 0.0
    disbursed_items: list[dict[str, Any]] = []

    for row in scoped:
        if row["disbursementStatus"] in ("PROCESSED", "PROCESSING"):
            skipped_already += 1
            continue
        if row["approvalStatus"] != "APPROVED":
            skipped_unapproved += 1
            continue
        if row["bankVerificationStatus"] != "PENNY_DROP_VERIFIED":
            skipped_unverified += 1
            continue

        with get_db_cursor(dictionary=False) as (_, cursor):
            cursor.execute(
                """
                UPDATE payslips
                SET disbursement_status = 'PROCESSING',
                    payout_mode = %s,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = %s AND disbursement_status IN ('PENDING', 'REVERSED')
                """,
                (payout_mode, row["payslipId"]),
            )
            if cursor.rowcount == 0:
                skipped_already += 1
                continue

        try:
            eff_mode = "NEFT" if (payout_mode == "RTGS" and float(row["netPayable"]) < 200000) else payout_mode
            gw_res = await _execute_single_gateway_payout(
                provider=gw["provider"],
                payslip_id=int(row["payslipId"]),
                fund_account_id=row["gatewayFundAccountId"] or f"fa_sbx_emp_{row['employeeId']}",
                ifsc_code=row["ifscCode"],
                amount=float(row["netPayable"]),
                payout_mode=eff_mode,
                month=month,
                year=year,
            )

            with get_db_cursor(dictionary=False) as (_, cursor):
                cursor.execute(
                    """
                    UPDATE payslips
                    SET payout_mode = %s,
                        gateway_payout_id = %s,
                        utr_number = %s,
                        disbursement_status = %s,
                        disbursed_at = %s,
                        payment_status = CASE WHEN %s = 'PROCESSED' THEN 'PAID' ELSE 'PROCESSED' END,
                        paid_at = CASE WHEN %s = 'PROCESSED' THEN %s ELSE paid_at END,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = %s
                    """,
                    (
                        eff_mode,
                        gw_res["gatewayPayoutId"],
                        gw_res["utrNumber"],
                        gw_res["disbursementStatus"],
                        gw_res["disbursedAt"],
                        gw_res["disbursementStatus"],
                        gw_res["disbursementStatus"],
                        gw_res["disbursedAt"],
                        row["payslipId"],
                    ),
                )
                # Atomically mark linked reimbursement claims as PAID when payslip settles
                if gw_res["disbursementStatus"] == "PROCESSED":
                    cursor.execute(
                        "UPDATE reimbursement_claims SET status = 'PAID', updated_at = CURRENT_TIMESTAMP WHERE payslip_id = %s AND status = 'APPROVED'",
                        (row["payslipId"],),
                    )

            total_amount += float(row["netPayable"])
            disbursed_items.append(
                {
                    "payslipId": row["payslipId"],
                    "employeeCode": row["employeeCode"],
                    "employeeName": row["employeeName"],
                    "amount": float(row["netPayable"]),
                    "payoutMode": eff_mode,
                    "gatewayPayoutId": gw_res["gatewayPayoutId"],
                    "utrNumber": gw_res["utrNumber"],
                    "disbursementStatus": gw_res["disbursementStatus"],
                }
            )
        except Exception as exc:
            logger.error("Payout failed for payslip #%s: %s", row["payslipId"], exc)
            with get_db_cursor(dictionary=False) as (_, cursor):
                cursor.execute(
                    """
                    UPDATE payslips
                    SET disbursement_status = 'PENDING', updated_at = CURRENT_TIMESTAMP
                    WHERE id = %s AND disbursement_status = 'PROCESSING'
                    """,
                    (row["payslipId"],),
                )
            failed += 1

    return {
        "month": month,
        "year": year,
        "provider": gw["provider"],
        "sandboxMode": gw["sandboxMode"],
        "payoutMode": payout_mode,
        "disbursedCount": len(disbursed_items),
        "totalDisbursedAmount": round(total_amount, 2),
        "skippedUnverifiedCount": skipped_unverified,
        "skippedUnapprovedCount": skipped_unapproved,
        "skippedAlreadyDisbursedCount": skipped_already,
        "failedCount": failed,
        "disbursedItems": disbursed_items,
    }


def verify_payout_webhook_request(raw_body: str, headers: dict[str, str]) -> dict[str, Any]:
    s = get_settings()
    lower_headers = {k.lower(): v for k, v in headers.items()}
    rzp_secret = s.razorpayx_webhook_secret.strip()
    cf_secret = s.cashfree_webhook_secret.strip()

    if rzp_secret:
        sig = lower_headers.get("x-razorpay-signature") or lower_headers.get("x-webhook-signature") or ""
        if not verify_hmac_signature(raw_body, sig, rzp_secret, "hex"):
            return {"valid": False, "reason": "Invalid RazorpayX webhook signature"}
        return {"valid": True}
    if cf_secret:
        sig = lower_headers.get("x-cashfree-signature") or lower_headers.get("x-webhook-signature") or ""
        if not verify_hmac_signature(raw_body, sig, cf_secret, "base64"):
            return {"valid": False, "reason": "Invalid Cashfree webhook signature"}
        return {"valid": True}

    if s.unverified_webhooks_allowed:
        return {"valid": True}
    return {
        "valid": False,
        "reason": "Webhook signature secret is not configured; unverified webhooks are rejected in this environment.",
    }


def apply_payout_webhook_update(raw_payload: dict[str, Any]) -> dict[str, Any]:
    gateway_payout_id: str | None = None
    payslip_id: int | None = None
    utr_number: str | None = None
    status: str | None = None

    rzp_entity = ((raw_payload.get("payload") or {}).get("payout") or {}).get("entity")
    if isinstance(rzp_entity, dict):
        if isinstance(rzp_entity.get("id"), str):
            gateway_payout_id = rzp_entity["id"]
        if isinstance(rzp_entity.get("utr"), str):
            utr_number = rzp_entity["utr"]
        ref_id = rzp_entity.get("reference_id")
        if isinstance(ref_id, str):
            m = re.match(r"^PAYSLIP[_-](\d+)$", ref_id, re.IGNORECASE)
            if m:
                payslip_id = int(m.group(1))
        event_str = str(raw_payload.get("event") or rzp_entity.get("status") or "").lower()
        if "processed" in event_str:
            status = "PROCESSED"
        elif any(k in event_str for k in ("reversed", "failed", "rejected")):
            status = "REVERSED"
        elif any(k in event_str for k in ("processing", "queued", "initiated")):
            status = "PROCESSING"

    if not gateway_payout_id and isinstance(raw_payload.get("gatewayPayoutId"), str):
        gateway_payout_id = raw_payload["gatewayPayoutId"].strip()
    if not gateway_payout_id and isinstance(raw_payload.get("referenceId"), str):
        gateway_payout_id = raw_payload["referenceId"].strip()
    if not payslip_id and raw_payload.get("payslipId") is not None:
        try:
            pid = int(raw_payload["payslipId"])
            if pid > 0:
                payslip_id = pid
        except (TypeError, ValueError):
            pass
    if utr_number is None and isinstance(raw_payload.get("utrNumber"), str):
        utr_number = raw_payload["utrNumber"].strip()
    if utr_number is None and isinstance(raw_payload.get("utr"), str):
        utr_number = raw_payload["utr"].strip()
    if not status and isinstance(raw_payload.get("status"), str):
        up = raw_payload["status"].strip().upper()
        if up in ("PENDING", "PROCESSING", "PROCESSED", "REVERSED"):
            status = up
        elif up == "SUCCESS":
            status = "PROCESSED"
        elif up == "FAILED":
            status = "REVERSED"

    if not status or (not gateway_payout_id and not payslip_id):
        raise ValueError("INVALID_WEBHOOK_PAYLOAD")

    target = (
        fetch_one("SELECT id, utr_number FROM payslips WHERE gateway_payout_id = %s", (gateway_payout_id,))
        if gateway_payout_id
        else fetch_one("SELECT id, utr_number FROM payslips WHERE id = %s", (payslip_id,))
    )
    if not target:
        raise ValueError("PAYSLIP_NOT_FOUND")

    final_utr = utr_number if utr_number is not None else target.get("utr_number")
    now_mysql = now_utc_mysql()

    with get_db_cursor(dictionary=False) as (_, cursor):
        cursor.execute(
            """
            UPDATE payslips
            SET disbursement_status = %s,
                utr_number = %s,
                disbursed_at = CASE WHEN %s = 'PROCESSED' THEN COALESCE(disbursed_at, %s) ELSE disbursed_at END,
                payment_status = CASE
                  WHEN %s = 'PROCESSED' THEN 'PAID'
                  WHEN %s = 'REVERSED' THEN 'PROCESSED'
                  ELSE payment_status
                END,
                paid_at = CASE
                  WHEN %s = 'PROCESSED' THEN COALESCE(paid_at, %s)
                  WHEN %s = 'REVERSED' THEN NULL
                  ELSE paid_at
                END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = %s
            """,
            (status, final_utr, status, now_mysql, status, status, status, now_mysql, status, target["id"]),
        )

    return {
        "updated": True,
        "payslipId": target["id"],
        "disbursementStatus": status,
        "utrNumber": final_utr,
    }


def export_corporate_neft_csv_for_period(month: int, year: int, default_mode: str = "NEFT") -> dict[str, Any]:
    rows = fetch_all(
        """
        SELECT
          p.id AS payslipId,
          e.employee_code AS employeeCode,
          COALESCE(NULLIF(TRIM(p.account_holder_name), ''), NULLIF(TRIM(s.account_holder_name), ''), CONCAT(e.first_name, ' ', e.last_name)) AS beneficiaryName,
          s.account_number_encrypted AS accountNumberEncrypted,
          COALESCE(p.account_number_masked, s.account_number_masked) AS accountNumberMasked,
          COALESCE(NULLIF(TRIM(s.ifsc_code), ''), NULLIF(TRIM(p.ifsc_routing_code), ''), s.ifsc_routing_code, '') AS ifscCode,
          p.net_payable AS amount,
          p.payout_mode AS payoutMode
        FROM payslips p
        INNER JOIN employees e ON e.id = p.employee_id
        LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
        WHERE p.month = %s AND p.year = %s
        ORDER BY e.employee_code ASC
        """,
        (month, year),
    )

    month_label = MONTH_ABBR[max(0, min(11, month - 1))]
    csv_rows: list[dict[str, Any]] = []
    for r in rows:
        decrypted = decrypt_sensitive_field(r["accountNumberEncrypted"]) if r.get("accountNumberEncrypted") else ""
        acct = decrypted or r.get("accountNumberMasked") or "UNCONFIGURED"
        amt = float(r["amount"])
        mode = ("RTGS" if amt >= 200000 else "NEFT") if default_mode == "NEFT" else default_mode
        csv_rows.append(
            {
                "beneficiaryName": r["beneficiaryName"],
                "accountNumber": acct,
                "ifsc": r["ifscCode"],
                "amount": amt,
                "paymentMode": mode,
                "narration": f"KestrelHR Salary {month_label} {year} {r['employeeCode']}",
                "employeeCode": r["employeeCode"],
            }
        )

    csv_text = build_corporate_neft_csv(csv_rows)
    filename = f"KestrelHR-NEFT-Bulk-Upload-{year}-{month:02d}.csv"
    return {"csv": csv_text, "filename": filename, "rowCount": len(csv_rows)}

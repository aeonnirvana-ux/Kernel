"""
Production Server-Side PDF Generation Engine (ReportLab):
  - Official Monthly Payslip PDF
  - Formal Offer Letter PDF
  - Relieving & Experience Letter PDF
  - Annual YTD Tax / Form 16 Part B Summary PDF
"""
from __future__ import annotations

import io
import pathlib
from typing import Any

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

LOGO_PATH = pathlib.Path(__file__).resolve().parent.parent / "public" / "company-logo.png"
MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]


def _fmt_inr(val: Any) -> str:
    try:
        return f"INR {float(val):,.2f}"
    except (TypeError, ValueError):
        return "INR 0.00"


def _build_letterhead(company: dict[str, Any], right_lines: list[str]) -> list[Any]:
    styles = getSampleStyleSheet()
    title_style = ParagraphStyle("LHTitle", parent=styles["Heading2"], fontSize=15, leading=18, textColor=colors.HexColor("#0f172a"))
    sub_style = ParagraphStyle("LHSub", parent=styles["Normal"], fontSize=8.5, leading=12, textColor=colors.HexColor("#475569"))
    right_style = ParagraphStyle("LHRight", parent=styles["Normal"], fontSize=8.5, leading=12, alignment=2, textColor=colors.HexColor("#334155"))

    left_cells: list[Any] = []
    if LOGO_PATH.exists():
        img = Image(str(LOGO_PATH), width=26 * mm, height=14.8 * mm)
        left_cells.append(img)
    left_text = Paragraph(
        f"<b>{company.get('companyName', 'Kestrel HR')}</b><br/>"
        f"{company.get('legalEntityName', '')}<br/>"
        f"{company.get('registeredAddress', '')}<br/>"
        f"GSTIN: {company.get('gstin', '')} | TAN: {company.get('tanNumber', '')} | EPFO: {company.get('pfEstablishmentCode', '')}",
        sub_style,
    )
    right_para = Paragraph("<br/>".join(right_lines), right_style)

    if left_cells:
        header_tbl = Table([[left_cells[0], left_text, right_para]], colWidths=[30 * mm, 98 * mm, 46 * mm])
    else:
        header_tbl = Table([[left_text, right_para]], colWidths=[126 * mm, 48 * mm])

    header_tbl.setStyle(
        TableStyle(
            [
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LINEBELOW", (0, 0), (-1, -1), 1.5, colors.HexColor("#0f172a")),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
            ]
        )
    )
    _ = title_style
    return [header_tbl, Spacer(1, 6 * mm)]


def generate_payslip_pdf(payslip: dict[str, Any], company: dict[str, Any]) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=16 * mm)
    styles = getSampleStyleSheet()
    month_idx = max(1, min(12, int(payslip.get("month", 1))))
    period_label = f"{MONTH_NAMES[month_idx - 1]} {payslip.get('year', '')}"

    story = _build_letterhead(
        company,
        [
            "<b>OFFICIAL SALARY STATEMENT</b>",
            f"Pay Period: <b>{period_label}</b>",
            f"Payslip ID: #{payslip.get('id', '')}",
            f"Status: {payslip.get('paymentStatus', 'DRAFT')}",
        ],
    )

    info_data = [
        ["Employee Name", str(payslip.get("employeeName", "")), "Employee Code", str(payslip.get("employeeCode", ""))],
        ["Department", str(payslip.get("departmentName", "")), "Bank Name", str(payslip.get("bankName") or "Registered Bank")],
        ["Account (Masked)", str(payslip.get("accountNumberMasked") or "—"), "IFSC Code", str(payslip.get("ifscRoutingCode") or "—")],
        ["PAN", str(payslip.get("panNumber") or "—"), "EPFO UAN", str(payslip.get("uanNumber") or "—")],
        ["Payout Mode", str(payslip.get("payoutMode") or "IMPS"), "Bank UTR", str(payslip.get("utrNumber") or "Pending Settlement")],
    ]
    info_tbl = Table(info_data, colWidths=[34 * mm, 53 * mm, 32 * mm, 55 * mm])
    info_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f1f5f9")),
                ("BACKGROUND", (2, 0), (2, -1), colors.HexColor("#f1f5f9")),
                ("FONTNAME", (0, 0), (0, -1), "Helvetica-Bold"),
                ("FONTNAME", (2, 0), (2, -1), "Helvetica-Bold"),
                ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("PADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    story.extend([info_tbl, Spacer(1, 6 * mm)])

    money_data = [
        ["Component", "Amount"],
        ["Gross Earnings (Base + HRA + Allowances + Reimbursements)", _fmt_inr(payslip.get("grossEarnings", 0))],
        ["Total Statutory & Tax Deductions (EPF + ESI + PT + TDS + LOP)", _fmt_inr(payslip.get("totalDeductions", 0))],
        ["NET PAYABLE CREDITED", _fmt_inr(payslip.get("netPayable", 0))],
    ]
    money_tbl = Table(money_data, colWidths=[124 * mm, 50 * mm])
    money_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0f172a")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#eff6ff")),
                ("FONTNAME", (0, -1), (-1, -1), "Helvetica-Bold"),
                ("TEXTCOLOR", (0, -1), (-1, -1), colors.HexColor("#1d4ed8")),
                ("ALIGN", (1, 0), (1, -1), "RIGHT"),
                ("FONTSIZE", (0, 0), (-1, -1), 9.5),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("PADDING", (0, 0), (-1, -1), 7),
            ]
        )
    )
    story.extend([money_tbl, Spacer(1, 8 * mm)])
    story.append(
        Paragraph(
            "This is a computer-generated salary statement from the Kestrel HR enterprise payroll ledger and does not require a physical signature.",
            ParagraphStyle("Footer", parent=styles["Normal"], fontSize=8, textColor=colors.HexColor("#64748b")),
        )
    )
    doc.build(story)
    return buf.getvalue()


def generate_offer_letter_pdf(offer: dict[str, Any], company: dict[str, Any]) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=16 * mm)
    styles = getSampleStyleSheet()
    body_style = ParagraphStyle("OfferBody", parent=styles["Normal"], fontSize=10, leading=15, textColor=colors.HexColor("#1e293b"))

    story = _build_letterhead(
        company,
        [
            "<b>FORMAL OFFER OF EMPLOYMENT</b>",
            f"Offer Ref: <b>{offer.get('offerId', '')}</b>",
            f"Status: {offer.get('offerStatus', 'DRAFT')}",
            f"Valid Until: {offer.get('offerExpiryDate', '')}",
        ],
    )

    story.append(Paragraph(f"Dear <b>{offer.get('candidateName', '')}</b>,", body_style))
    story.append(Spacer(1, 4 * mm))
    story.append(
        Paragraph(
            f"We are delighted to offer you the position of <b>{offer.get('designation', '')}</b> "
            f"(Level <b>{offer.get('companyLevel', '')}</b>) in the <b>{offer.get('departmentName', '')}</b> department at "
            f"<b>{company.get('legalEntityName', company.get('companyName', 'Kestrel HR'))}</b>, effective <b>{offer.get('joiningDate', '')}</b>.",
            body_style,
        )
    )
    story.append(Spacer(1, 5 * mm))

    base = float(offer.get("proposedCtcBase", 0))
    hra = float(offer.get("hraAllowance", 0))
    total = base + hra
    comp_tbl = Table(
        [
            ["Compensation Component", "Annual / Proposed Amount"],
            ["Base CTC", _fmt_inr(base)],
            ["HRA Allowance", _fmt_inr(hra)],
            ["Total Proposed Package", _fmt_inr(total)],
        ],
        colWidths=[114 * mm, 60 * mm],
    )
    comp_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0f172a")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("FONTNAME", (0, -1), (-1, -1), "Helvetica-Bold"),
                ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#f8fafc")),
                ("ALIGN", (1, 0), (1, -1), "RIGHT"),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("PADDING", (0, 0), (-1, -1), 7),
            ]
        )
    )
    story.extend([comp_tbl, Spacer(1, 6 * mm)])
    story.append(
        Paragraph(
            f"This offer is contingent upon standard onboarding document verification via the {company.get('companyName', 'Kestrel HR')} Encrypted Document Vault. "
            f"Please confirm acceptance on or before <b>{offer.get('offerExpiryDate', '')}</b>.",
            body_style,
        )
    )
    story.append(Spacer(1, 12 * mm))
    story.append(Paragraph(f"Warm regards,<br/><b>People &amp; HR Team — {company.get('companyName', 'Kestrel HR')}</b>", body_style))
    doc.build(story)
    return buf.getvalue()


def generate_relieving_letter_pdf(employee: dict[str, Any], offboarding: dict[str, Any], company: dict[str, Any]) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=16 * mm)
    styles = getSampleStyleSheet()
    body = ParagraphStyle("RelBody", parent=styles["Normal"], fontSize=10, leading=15, textColor=colors.HexColor("#1e293b"))

    story = _build_letterhead(
        company,
        [
            "<b>RELIEVING &amp; EXPERIENCE LETTER</b>",
            f"Employee Code: <b>{employee.get('employeeCode', '')}</b>",
            f"Last Working Day: {offboarding.get('lastWorkingDay', '')}",
        ],
    )
    story.append(Paragraph("<b>TO WHOMSOEVER IT MAY CONCERN</b>", body))
    story.append(Spacer(1, 5 * mm))
    story.append(
        Paragraph(
            f"This is to certify that <b>{employee.get('firstName', '')} {employee.get('lastName', '')}</b> "
            f"(Employee Code: <b>{employee.get('employeeCode', '')}</b>) was employed with "
            f"<b>{company.get('legalEntityName', company.get('companyName', 'Kestrel HR'))}</b> from "
            f"<b>{employee.get('dateOfJoining', '')}</b> until <b>{offboarding.get('lastWorkingDay', '')}</b> "
            f"in the capacity of <b>{employee.get('designation', '')}</b>.",
            body,
        )
    )
    story.append(Spacer(1, 4 * mm))
    story.append(
        Paragraph(
            "All IT, Finance, and Administrative clearances have been duly completed, and they stand relieved from their duties. "
            "We thank them for their contributions and wish them success in their future endeavors.",
            body,
        )
    )
    story.append(Spacer(1, 14 * mm))
    story.append(Paragraph(f"Authorized Signatory,<br/><b>Human Resources — {company.get('legalEntityName', '')}</b>", body))
    doc.build(story)
    return buf.getvalue()


def generate_form16_summary_pdf(
    employee: dict[str, Any],
    tax_summary: dict[str, Any],
    fiscal_year: str,
    company: dict[str, Any],
) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=16 * mm)
    styles = getSampleStyleSheet()
    story = _build_letterhead(
        company,
        [
            "<b>FORM 16 (PART B) — YTD TAX SUMMARY</b>",
            f"Financial Year: <b>{fiscal_year}</b>",
            f"TAN: {company.get('tanNumber', '')}",
        ],
    )
    rows = [
        ["Particulars", "Amount / Value"],
        ["Employee", f"{employee.get('firstName', '')} {employee.get('lastName', '')} ({employee.get('employeeCode', '')})"],
        ["Tax Regime", str(tax_summary.get("taxRegime", "NEW"))],
        ["Declared 80C Deductions", _fmt_inr(tax_summary.get("section80c", 0))],
        ["Declared 80D Health Insurance", _fmt_inr(tax_summary.get("section80d", 0))],
        ["Annual HRA Exemption Claimed", _fmt_inr(tax_summary.get("hraExemption", 0))],
        ["YTD Gross Salary", _fmt_inr(tax_summary.get("ytdGross", 0))],
        ["YTD Total Deductions (EPF/ESI/PT/TDS)", _fmt_inr(tax_summary.get("ytdDeductions", 0))],
        ["Estimated Annual Tax Liability (TDS)", _fmt_inr(tax_summary.get("estimatedAnnualTax", 0))],
        ["YTD Net Credited", _fmt_inr(tax_summary.get("ytdNet", 0))],
    ]
    tbl = Table(rows, colWidths=[114 * mm, 60 * mm])
    tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0f172a")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("ALIGN", (1, 1), (1, -1), "RIGHT"),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("PADDING", (0, 0), (-1, -1), 6),
            ]
        )
    )
    story.extend([tbl, Spacer(1, 8 * mm)])
    story.append(
        Paragraph(
            "Provisional Form 16 Part B computation generated from Kestrel HR payroll records for employee verification.",
            ParagraphStyle("F16Note", parent=styles["Normal"], fontSize=8, textColor=colors.HexColor("#64748b")),
        )
    )
    doc.build(story)
    return buf.getvalue()

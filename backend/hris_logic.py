"""
Core HRIS business logic, encryption (AES-256-GCM), scrypt password/DOB hashing,
CSV parsers/builders, statutory calculations, and minimal PDF generator.
Mirrors src/utils/hrisLogic.ts for 1:1 parity.
"""
from __future__ import annotations

import base64
import datetime
import hashlib
import hmac
import os
import re
import secrets
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB

ALL_DOC_TYPES = (
    "BIRTH_CERTIFICATE",
    "GOVERNMENT_ID",
    "TAX_ID",
    "EDUCATIONAL_CERTIFICATE",
    "EXPERIENCE_LETTER",
    "OFFER_LETTER",
)

BULK_IMPORT_HEADERS = [
    "employee_code",
    "first_name",
    "last_name",
    "email",
    "phone",
    "dob_ddmmyyyy",
    "designation",
    "department",
    "company_level",
    "manager_email",
    "joining_date",
    "base_salary",
    "bank_name",
    "account_number",
    "ifsc_code",
    "pan_number",
]

_cached_fallback_key: bytes | None = None


def round_currency(value: float) -> float:
    return round(float(value), 2)


def calculate_attendance_metrics(
    check_in: str | None = None,
    check_out: str | None = None,
    explicit_status: str | None = None,
) -> dict[str, Any]:
    if not check_in or not check_out:
        return {"totalHours": 0.0, "status": explicit_status or "ABSENT"}

    in_parts = check_in.split(":")
    out_parts = check_out.split(":")
    if len(in_parts) < 2 or len(out_parts) < 2:
        raise ValueError("Invalid time format. Expected HH:MM.")

    try:
        in_minutes = int(in_parts[0]) * 60 + int(in_parts[1])
        out_minutes = int(out_parts[0]) * 60 + int(out_parts[1])
    except ValueError as exc:
        raise ValueError("Invalid time format. Expected HH:MM.") from exc

    diff_minutes = max(0, out_minutes - in_minutes)
    total_hours = round(diff_minutes / 60.0, 2)

    if explicit_status:
        return {"totalHours": total_hours, "status": explicit_status}
    if total_hours == 0:
        return {"totalHours": 0.0, "status": "ABSENT"}
    if total_hours < 5:
        return {"totalHours": total_hours, "status": "HALF_DAY"}
    if in_minutes > 9 * 60 + 30:
        return {"totalHours": total_hours, "status": "LATE"}
    return {"totalHours": total_hours, "status": "PRESENT"}


def calculate_compensation(
    base_salary: float,
    hra: float,
    special_allowances: float,
    pf_deduction: float,
    tax_deduction: float,
) -> dict[str, float]:
    gross = round_currency(max(0.0, base_salary) + max(0.0, hra) + max(0.0, special_allowances))
    deductions = round_currency(max(0.0, pf_deduction) + max(0.0, tax_deduction))
    net = round_currency(max(0.0, gross - deductions))
    return {"grossEarnings": gross, "totalDeductions": deductions, "netPayable": net}


def mask_sensitive_identifier(raw: str, visible_tail: int = 4) -> str:
    cleaned = raw.strip()
    if not cleaned:
        return "••••"
    if len(cleaned) <= visible_tail:
        return "•" * max(4, len(cleaned))
    mask_len = min(8, len(cleaned) - visible_tail)
    return ("•" * mask_len) + cleaned[-visible_tail:]


def mask_bank_account_number(raw: str) -> str:
    cleaned = re.sub(r"\s+", "", raw or "").strip()
    if not cleaned:
        return "XXXXXX0000"
    return f"XXXXXX{cleaned[-4:]}"


def mask_uan_number(raw: str) -> str:
    cleaned = re.sub(r"\D", "", raw or "").strip()
    if not cleaned:
        return ""
    if len(cleaned) <= 4:
        return f"XXXXXX{cleaned}"
    return f"XXXXXXXX{cleaned[-4:]}"


def is_valid_ifsc_code(code: str) -> bool:
    return bool(re.match(r"^[A-Z]{4}0[A-Z0-9]{6}$", (code or "").strip().upper()))


def is_valid_pan_number(pan: str) -> bool:
    return bool(re.match(r"^[A-Z]{5}[0-9]{4}[A-Z]$", (pan or "").strip().upper()))


def is_valid_uan_number(uan: str) -> bool:
    cleaned = (uan or "").strip()
    if not cleaned:
        return True
    return bool(re.match(r"^\d{12}$", cleaned))


def is_valid_gstin(gstin: str) -> bool:
    return bool(
        re.match(r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$", (gstin or "").strip().upper())
    )


def is_valid_tan(tan: str) -> bool:
    return bool(re.match(r"^[A-Z]{4}[0-9]{5}[A-Z]{1}$", (tan or "").strip().upper()))


def is_valid_us_ein(ein: str) -> bool:
    cleaned = (ein or "").strip()
    return bool(re.match(r"^\d{2}-?\d{7}$", cleaned))


def is_valid_us_routing_number(routing: str) -> bool:
    cleaned = (routing or "").strip()
    return bool(re.match(r"^\d{9}$", cleaned))


def is_valid_us_ssn_or_itin(tax_id: str) -> bool:
    cleaned = (tax_id or "").strip()
    return bool(re.match(r"^\d{3}-?\d{2}-?\d{4}$", cleaned) or is_valid_us_ein(cleaned))


def is_valid_bank_routing_for_profile(code: str, country_profile: str = "IN") -> bool:
    profile = (country_profile or "IN").upper()
    cleaned = (code or "").strip().upper()
    if profile == "IN":
        return is_valid_ifsc_code(cleaned)
    if profile == "US":
        return is_valid_us_routing_number(cleaned)
    return bool(
        is_valid_ifsc_code(cleaned)
        or is_valid_us_routing_number(cleaned)
        or re.match(r"^[A-Z0-9\-]{6,20}$", cleaned)
    )


def is_valid_tax_id_for_profile(tax_id: str, country_profile: str = "IN") -> bool:
    profile = (country_profile or "IN").upper()
    cleaned = (tax_id or "").strip().upper()
    if not cleaned:
        return True
    if profile == "IN":
        return is_valid_pan_number(cleaned)
    if profile == "US":
        return is_valid_us_ssn_or_itin(cleaned)
    return bool(
        is_valid_pan_number(cleaned)
        or is_valid_us_ssn_or_itin(cleaned)
        or re.match(r"^[A-Z0-9\-]{5,20}$", cleaned)
    )


def is_valid_company_reg_ids_for_profile(
    primary_tax_id: str, secondary_tax_id: str, country_profile: str = "IN"
) -> tuple[bool, str | None]:
    profile = (country_profile or "IN").upper()
    p = (primary_tax_id or "").strip().upper()
    s = (secondary_tax_id or "").strip().upper()
    if profile == "IN":
        if not is_valid_gstin(p):
            return False, "GSTIN must be a valid 15-character Indian GSTIN (e.g., 29AABCK4821F1Z5)"
        if not is_valid_tan(s):
            return False, "TAN must be a valid 10-character Indian TAN (e.g., BLRK14829D)"
        return True, None
    if profile == "US":
        if not is_valid_us_ein(p):
            return False, "Federal EIN must be a valid 9-digit US EIN (e.g., 12-3456789)"
        if s and not re.match(r"^[A-Z0-9\-]{3,24}$", s):
            return False, "State Tax ID must be 3 to 24 alphanumeric characters"
        return True, None
    if not re.match(r"^[A-Z0-9\-]{4,24}$", p):
        return False, "Primary Tax Registration ID must be 4 to 24 alphanumeric characters"
    if s and not re.match(r"^[A-Z0-9\-]{3,24}$", s):
        return False, "Secondary Tax ID must be 3 to 24 alphanumeric characters"
    return True, None


def compute_default_hra(basic_salary: float) -> float:
    return float(round(max(0.0, basic_salary) * 0.4))


def compute_default_pf(basic_salary: float) -> float:
    return float(round(max(0.0, basic_salary) * 0.12))


def _resolve_encryption_key() -> bytes:
    global _cached_fallback_key
    from backend.config import get_settings

    settings = get_settings()
    env_key = settings.hris_encryption_key.strip() or os.getenv("HRIS_ENCRYPTION_KEY", "").strip()
    if re.match(r"^[0-9a-fA-F]{64}$", env_key):
        return bytes.fromhex(env_key)
    if settings.is_production:
        raise RuntimeError(
            "FATAL: HRIS_ENCRYPTION_KEY (64-char hex) is required in production. Refusing ephemeral fallback."
        )
    if _cached_fallback_key is None:
        _cached_fallback_key = secrets.token_bytes(32)
    return _cached_fallback_key


def encrypt_sensitive_field(plaintext: str) -> str:
    key = _resolve_encryption_key()
    iv = secrets.token_bytes(12)
    ct_and_tag = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)
    ciphertext, auth_tag = ct_and_tag[:-16], ct_and_tag[-16:]
    return f"v1:{iv.hex()}:{auth_tag.hex()}:{ciphertext.hex()}"


def decrypt_sensitive_field(payload: str) -> str:
    if not payload:
        return ""
    parts = payload.split(":")
    # Supports both versioned ("v1:iv:tag:ct") and legacy ("iv:tag:ct") payloads
    if len(parts) == 4 and parts[0] == "v1":
        iv_hex, tag_hex, ct_hex = parts[1], parts[2], parts[3]
    elif len(parts) == 3:
        iv_hex, tag_hex, ct_hex = parts[0], parts[1], parts[2]
    else:
        return ""
    try:
        iv = bytes.fromhex(iv_hex)
        auth_tag = bytes.fromhex(tag_hex)
        ciphertext = bytes.fromhex(ct_hex)
        key = _resolve_encryption_key()
        pt = AESGCM(key).decrypt(iv, ciphertext + auth_tag, None)
        return pt.decode("utf-8")
    except Exception:
        return ""


BINARY_ENVELOPE_MAGIC = b"KSTENC1\x00"


def encrypt_binary_blob(data: bytes) -> bytes:
    """Encrypts raw file bytes with AES-256-GCM using a self-identifying envelope."""
    key = _resolve_encryption_key()
    iv = secrets.token_bytes(12)
    ct_and_tag = AESGCM(key).encrypt(iv, data, None)
    return BINARY_ENVELOPE_MAGIC + iv + ct_and_tag


def decrypt_binary_blob(payload: bytes) -> bytes:
    """Decrypts AES-256-GCM binary envelopes; passes legacy plaintext blobs through."""
    if not payload:
        return b""
    if not payload.startswith(BINARY_ENVELOPE_MAGIC):
        return payload
    body = payload[len(BINARY_ENVELOPE_MAGIC) :]
    if len(body) < 12 + 16:
        raise ValueError("Corrupted encrypted document blob")
    iv = body[:12]
    ct_and_tag = body[12:]
    key = _resolve_encryption_key()
    return AESGCM(key).decrypt(iv, ct_and_tag, None)


def format_dob_to_vault_password(dob: str) -> str:
    match = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", (dob or "").strip())
    if not match:
        raise ValueError("Invalid DOB format. Expected YYYY-MM-DD.")
    year, month, day = match.groups()
    return f"{day}{month}{year}"


def hash_vault_password(password: str) -> str:
    salt = secrets.token_bytes(16).hex()
    derived = hashlib.scrypt(
        password.strip().encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=32,
    ).hex()
    return f"{salt}:{derived}"


def verify_vault_password(password: str, stored_hash: str) -> bool:
    if not stored_hash or ":" not in stored_hash:
        return False
    parts = stored_hash.split(":")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return False
    salt, expected_hex = parts
    try:
        derived = hashlib.scrypt(
            password.strip().encode("utf-8"),
            salt=salt.encode("utf-8"),
            n=16384,
            r=8,
            p=1,
            dklen=32,
        )
        expected = bytes.fromhex(expected_hex)
        if len(derived) != len(expected):
            return False
        return hmac.compare_digest(derived, expected)
    except Exception:
        return False


def generate_next_employee_code(existing_codes: list[str]) -> str:
    max_num = 100
    for code in existing_codes:
        m = re.match(r"^EMP-(\d+)$", (code or "").strip(), re.IGNORECASE)
        if m:
            val = int(m.group(1))
            if val > max_num:
                max_num = val
    return f"EMP-{max_num + 1}"


def generate_next_offer_id(existing_ids: list[str], year: int | None = None) -> str:
    target_year = year if year is not None else datetime.date.today().year
    max_num = 0
    for oid in existing_ids:
        m = re.match(r"^OFR-\d{4}-(\d+)$", (oid or "").strip(), re.IGNORECASE)
        if m:
            val = int(m.group(1))
            if val > max_num:
                max_num = val
    return f"OFR-{target_year}-{max_num + 1:03d}"


def is_safe_document_url(url: str) -> bool:
    trimmed = (url or "").strip()
    if not trimmed:
        return False
    if trimmed.startswith("/"):
        return not trimmed.startswith("//")
    return trimmed.startswith("https://") or trimmed.startswith("http://")


def validate_uploaded_file_payload(file_name: str, mime_type: str, base64_data: str) -> dict[str, Any]:
    normalized_mime = (mime_type or "").strip().lower()
    allowed = {
        "application/pdf": (".pdf", lambda b: len(b) >= 4 and b[:4] == b"%PDF"),
        "image/jpeg": (".jpg", lambda b: len(b) >= 3 and b[:3] == b"\xff\xd8\xff"),
        "image/png": (".png", lambda b: len(b) >= 8 and b[:4] == b"\x89PNG"),
    }
    if normalized_mime not in allowed:
        raise ValueError("Only PDF, JPG, and PNG files are allowed.")

    ext, check_magic = allowed[normalized_mime]
    raw_b64 = base64_data.split(",", 1)[1] if "," in base64_data else base64_data
    try:
        buf = base64.b64decode(raw_b64, validate=False)
    except Exception as exc:
        raise ValueError("Invalid base64 file encoding.") from exc

    if len(buf) == 0:
        raise ValueError("Uploaded file is empty.")
    if len(buf) > MAX_UPLOAD_BYTES:
        raise ValueError("Uploaded file exceeds the 5 MB limit.")
    if not check_magic(buf):
        raise ValueError(f"File contents do not match declared type ({normalized_mime}).")

    safe_name = re.sub(r"[^a-zA-Z0-9._ -]", "_", file_name or "")
    safe_name = re.sub(r"\s+", " ", safe_name).strip()[:140] or f"document{ext}"
    return {
        "buffer": buf,
        "ext": ext,
        "mimeType": normalized_mime,
        "size": len(buf),
        "safeOriginalName": safe_name,
    }


def compute_inclusive_leave_days(
    start_date: str,
    end_date: str,
    holiday_dates: set[str] | None = None,
    exclude_weekends: bool = False,
) -> int:
    try:
        start = datetime.date.fromisoformat(start_date)
        end = datetime.date.fromisoformat(end_date)
    except ValueError as exc:
        raise ValueError("Invalid date format. Expected YYYY-MM-DD.") from exc
    if end < start:
        raise ValueError("End date cannot be earlier than start date.")
    if not exclude_weekends and not holiday_dates:
        return (end - start).days + 1
    holidays = holiday_dates or set()
    working_days = 0
    cur = start
    while cur <= end:
        iso = cur.isoformat()
        is_weekend = exclude_weekends and cur.weekday() >= 5
        if not is_weekend and iso not in holidays:
            working_days += 1
        cur += datetime.timedelta(days=1)
    return working_days


def estimate_annual_indian_tds(
    annual_gross: float,
    regime: str = "NEW",
    section_80c: float = 0.0,
    section_80d: float = 0.0,
    hra_exemption: float = 0.0,
    other_exemptions: float = 0.0,
) -> float:
    """
    Computes estimated annual Indian Income Tax (including 4% Health & Education Cess)
    for NEW or OLD tax regimes.
    """
    gross = max(0.0, float(annual_gross))
    if regime.upper() == "OLD":
        std_ded = 50_000.0
        deductions = (
            std_ded
            + min(150_000.0, max(0.0, section_80c))
            + min(100_000.0, max(0.0, section_80d))
            + max(0.0, hra_exemption)
            + max(0.0, other_exemptions)
        )
        taxable = max(0.0, gross - deductions)
        if taxable <= 500_000:
            return 0.0
        tax = 0.0
        if taxable > 250_000:
            tax += min(taxable - 250_000, 250_000) * 0.05
        if taxable > 500_000:
            tax += min(taxable - 500_000, 500_000) * 0.20
        if taxable > 1_000_000:
            tax += (taxable - 1_000_000) * 0.30
        return round_currency(tax * 1.04)

    # NEW Tax Regime (FY 2025-26 slabs with ₹75,000 standard deduction)
    taxable = max(0.0, gross - 75_000.0)
    if taxable <= 1_200_000:
        return 0.0
    slabs = [
        (400_000, 0.00),
        (800_000, 0.05),
        (1_200_000, 0.10),
        (1_600_000, 0.15),
        (2_000_000, 0.20),
        (2_400_000, 0.25),
        (float("inf"), 0.30),
    ]
    tax = 0.0
    prev_limit = 0.0
    for limit, rate in slabs:
        if taxable > prev_limit:
            chunk = min(taxable, limit) - prev_limit
            tax += chunk * rate
            prev_limit = limit
        else:
            break
    return round_currency(tax * 1.04)


def build_epf_ecr_text(rows: list[dict[str, Any]]) -> str:
    """
    Generates EPFO Electronic Challan-cum-Return (ECR 2.0) #~# delimited text file.
    Columns: UAN#~#Member Name#~#Gross Wages#~#EPF Wages#~#EPS Wages#~#EDLI Wages#~#EPF Contr#~#EPS Contr#~#EPF-EPS Diff#~#NCP Days#~#Refund
    """
    lines: list[str] = []
    for r in rows:
        uan = re.sub(r"\D", "", str(r.get("uanRaw") or "")) or "000000000000"
        name = re.sub(r"[^A-Za-z0-9 ]", "", str(r.get("employeeName") or "")).upper()
        gross = int(round(float(r.get("grossEarnings", 0))))
        epf_wages = min(15000, int(round(float(r.get("baseSalary", 0)))))
        eps_wages = epf_wages
        edli_wages = epf_wages
        epf_ee = int(round(epf_wages * 0.12))
        eps_er = int(round(eps_wages * 0.0833))
        epf_diff = max(0, epf_ee - eps_er)
        ncp_days = int(round(float(r.get("lopDays", 0))))
        lines.append(
            f"{uan}#~#{name}#~#{gross}#~#{epf_wages}#~#{eps_wages}#~#{edli_wages}#~#{epf_ee}#~#{eps_er}#~#{epf_diff}#~#{ncp_days}#~#0"
        )
    return "\r\n".join(lines) + ("\r\n" if lines else "")


def build_esic_return_csv(rows: list[dict[str, Any]]) -> str:
    headers = [
        "Employee Code",
        "Employee Name",
        "Days Worked",
        "Gross Wages",
        "Employee ESI (0.75%)",
        "Employer ESI (3.25%)",
        "Total ESI Contribution",
    ]
    lines = [",".join(headers)]
    for r in rows:
        ee = round_currency(float(r.get("esiEmployee", 0)))
        er = round_currency(float(r.get("esiEmployer", 0)))
        lines.append(
            ",".join(
                [
                    escape_csv_cell(r.get("employeeCode", "")),
                    escape_csv_cell(r.get("employeeName", "")),
                    escape_csv_cell(r.get("daysWorked", 30)),
                    escape_csv_cell(f"{float(r.get('grossEarnings', 0)):.2f}"),
                    escape_csv_cell(f"{ee:.2f}"),
                    escape_csv_cell(f"{er:.2f}"),
                    escape_csv_cell(f"{ee + er:.2f}"),
                ]
            )
        )
    return "\r\n".join(lines) + "\r\n"


def can_complete_offboarding(it_clearance: Any, finance_clearance: Any, admin_clearance: Any) -> bool:
    return bool(it_clearance and finance_clearance and admin_clearance)


def build_summary_pdf(lines: list[str]) -> bytes:
    def sanitize(s: str) -> str:
        clean = re.sub(r"[^\x20-\x7E]", " ", s)
        return clean.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    text_ops = []
    for idx, line in enumerate(lines):
        y = 740 - idx * 22
        font_size = 18 if idx == 0 else 11
        font_name = "/F2" if idx == 0 else "/F1"
        text_ops.append(f"BT {font_name} {font_size} Tf 54 {y} Td ({sanitize(line)}) Tj ET")

    stream_content = "\n".join(text_ops) + "\n"
    stream_bytes = stream_content.encode("utf-8")

    objects = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
        "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
        f"6 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n{stream_content}endstream\nendobj\n",
    ]

    pdf = "%PDF-1.4\n"
    offsets = [0]
    for obj in objects:
        offsets.append(len(pdf.encode("utf-8")))
        pdf += obj
    xref_offset = len(pdf.encode("utf-8"))
    pdf += f"xref\n0 {len(objects) + 1}\n"
    pdf += "0000000000 65535 f \n"
    for offset in offsets[1:]:
        pdf += f"{offset:010d} 00000 n \n"
    pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
    return pdf.encode("utf-8")


def escape_csv_cell(value: Any) -> str:
    raw = "" if value is None else str(value)
    trimmed = re.sub(r"\r?\n", " ", raw).strip()
    neutralized = f"'{trimmed}" if re.match(r"^[=+\-@\t\r]", trimmed) else trimmed
    if '"' in neutralized or "," in neutralized:
        return '"' + neutralized.replace('"', '""') + '"'
    return neutralized


def build_corporate_neft_csv(rows: list[dict[str, Any]]) -> str:
    headers = [
        "Beneficiary Name",
        "Account Number",
        "IFSC",
        "Amount",
        "Payment Mode",
        "Narration",
        "Employee Code",
    ]
    lines = [",".join(headers)]
    for row in rows:
        lines.append(
            ",".join(
                [
                    escape_csv_cell(row["beneficiaryName"]),
                    escape_csv_cell(row["accountNumber"]),
                    escape_csv_cell(str(row["ifsc"]).upper()),
                    escape_csv_cell(f"{float(row['amount']):.2f}"),
                    escape_csv_cell(row["paymentMode"]),
                    escape_csv_cell(row["narration"]),
                    escape_csv_cell(row["employeeCode"]),
                ]
            )
        )
    return "\r\n".join(lines) + "\r\n"


def generate_deterministic_utr(ifsc_code: str, payslip_id: int, iso_date: str | None = None) -> str:
    if not iso_date:
        iso_date = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    prefix = re.sub(r"[^A-Z]", "X", ((ifsc_code or "").strip().upper()[:4] or "KSTL"))
    yymmdd = iso_date[2:10].replace("-", "")
    digest = hashlib.sha256(f"kestrel-utr:{payslip_id}:{ifsc_code}".encode("utf-8")).hexdigest()
    numeric_tail = (int(digest[:8], 16) % 90000000) + 10000000
    return f"{prefix}{yymmdd}{numeric_tail:08d}"


def verify_hmac_signature(raw_payload: str, provided_signature: str, secret: str, encoding: str = "hex") -> bool:
    if not provided_signature or not secret:
        return False
    mac = hmac.new(secret.encode("utf-8"), raw_payload.encode("utf-8"), hashlib.sha256)
    expected = base64.b64encode(mac.digest()).decode("utf-8") if encoding == "base64" else mac.hexdigest()
    return hmac.compare_digest(expected.encode("utf-8"), provided_signature.strip().encode("utf-8"))


def parse_ddmmyyyy_to_iso(ddmmyyyy: str) -> str | None:
    cleaned = re.sub(r"\D", "", ddmmyyyy or "").strip()
    if not re.match(r"^\d{8}$", cleaned):
        return None
    day = int(cleaned[0:2])
    month = int(cleaned[2:4])
    year = int(cleaned[4:8])
    if year < 1940 or year > 2012:
        return None
    try:
        dt = datetime.date(year, month, day)
    except ValueError:
        return None
    return dt.isoformat()


def parse_csv_text(csv_text: str) -> list[list[str]]:
    rows: list[list[str]] = []
    current_row: list[str] = []
    current_field: list[str] = []
    in_quotes = False
    text = csv_text.lstrip("\ufeff")
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and text[i + 1] == '"':
                    current_field.append('"')
                    i += 1
                else:
                    in_quotes = False
            else:
                current_field.append(ch)
        elif ch == '"':
            in_quotes = True
        elif ch == ",":
            current_row.append("".join(current_field).strip())
            current_field = []
        elif ch == "\r":
            if i + 1 < n and text[i + 1] == "\n":
                i += 1
            current_row.append("".join(current_field).strip())
            if any(cell for cell in current_row):
                rows.append(current_row)
            current_row = []
            current_field = []
        elif ch == "\n":
            current_row.append("".join(current_field).strip())
            if any(cell for cell in current_row):
                rows.append(current_row)
            current_row = []
            current_field = []
        else:
            current_field.append(ch)
        i += 1

    current_row.append("".join(current_field).strip())
    if any(cell for cell in current_row):
        rows.append(current_row)
    return rows


def build_bulk_import_template_csv() -> str:
    sample1 = [
        "EMP-201", "Aarav", "Kulkarni", "aarav.kulkarni@kestrelhr.io", "+91-98450-11223",
        "15081993", "Senior Backend Engineer", "Engineering", "L4", "elena.rostova@kestrelhr.io",
        "2026-12-15", "95000", "HDFC Bank", "50100482910455", "HDFC0001234", "ABCDE1234F",
    ]
    sample2 = [
        "EMP-202", "Meera", "Iyer", "meera.iyer@kestrelhr.io", "+91-98450-44556",
        "24031995", "Product Designer", "Design", "L3", "daniel.okafor@kestrelhr.io",
        "2026-12-15", "78000", "ICICI Bank", "00040199283712", "ICIC0000004", "PQRST5678G",
    ]
    return "\r\n".join([",".join(BULK_IMPORT_HEADERS), ",".join(sample1), ",".join(sample2)]) + "\r\n"


def validate_bulk_import_rows(
    csv_text: str,
    existing_emails: set[str],
    existing_codes: set[str],
    departments_by_name_or_code: dict[str, dict[str, Any]],
    manager_ids_by_email: dict[str, int],
) -> list[dict[str, Any]]:
    matrix = parse_csv_text(csv_text)
    if len(matrix) < 2:
        return []

    header_map = {col.strip().lower(): idx for idx, col in enumerate(matrix[0])}

    def get_cell(row: list[str], key: str) -> str:
        idx = header_map.get(key)
        if idx is None or idx >= len(row):
            return ""
        return row[idx].strip()

    seen_emails: set[str] = set()
    seen_codes: set[str] = set()
    valid_levels = {"L1", "L2", "L3", "L4", "L5", "L6"}
    results: list[dict[str, Any]] = []

    for i in range(1, len(matrix)):
        row = matrix[i]
        errors: list[str] = []

        emp_code = get_cell(row, "employee_code").upper()
        first_name = get_cell(row, "first_name")
        last_name = get_cell(row, "last_name")
        email = get_cell(row, "email").lower()
        phone = get_cell(row, "phone")
        dob_ddmmyyyy = get_cell(row, "dob_ddmmyyyy")
        designation = get_cell(row, "designation")
        department = get_cell(row, "department")
        company_level = get_cell(row, "company_level").upper()
        manager_email = get_cell(row, "manager_email").lower()
        joining_date = get_cell(row, "joining_date")
        base_salary_str = get_cell(row, "base_salary")
        bank_name = get_cell(row, "bank_name")
        account_raw = re.sub(r"\s+", "", get_cell(row, "account_number"))
        ifsc_code = get_cell(row, "ifsc_code").upper()
        pan_number = get_cell(row, "pan_number").upper()

        if not emp_code:
            errors.append("Missing employee_code")
        elif emp_code in existing_codes or emp_code in seen_codes:
            errors.append(f"Duplicate employee_code ({emp_code})")
        else:
            seen_codes.add(emp_code)

        if not first_name or not last_name:
            errors.append("First & last name required")

        if not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", email):
            errors.append("Invalid email address")
        elif email in existing_emails or email in seen_emails:
            errors.append(f"Duplicate email ({email})")
        else:
            seen_emails.add(email)

        if not phone:
            errors.append("Phone required")

        dob_iso = parse_ddmmyyyy_to_iso(dob_ddmmyyyy)
        if not dob_iso:
            errors.append("DOB must be valid DDMMYYYY")

        if not designation:
            errors.append("Designation required")

        matched_dept = departments_by_name_or_code.get(department.lower())
        if not matched_dept:
            errors.append(f"Unknown department ({department or 'empty'})")

        if company_level not in valid_levels:
            errors.append("Level must be L1–L6")

        reporting_manager_id: int | None = None
        if manager_email:
            mgr_id = manager_ids_by_email.get(manager_email)
            if not mgr_id:
                errors.append(f"Manager email not found ({manager_email})")
            else:
                reporting_manager_id = mgr_id

        if not re.match(r"^\d{4}-\d{2}-\d{2}$", joining_date):
            errors.append("Joining date must be YYYY-MM-DD")

        try:
            base_salary = float(base_salary_str)
            if base_salary <= 0:
                raise ValueError()
        except ValueError:
            base_salary = 0.0
            errors.append("Base salary must be > 0")

        if not bank_name:
            errors.append("Bank name required")

        if not re.match(r"^\d{9,18}$", account_raw):
            errors.append("Account number must be 9–18 digits")

        if not is_valid_ifsc_code(ifsc_code):
            errors.append("Invalid 11-char IFSC")

        if not is_valid_pan_number(pan_number):
            errors.append("Invalid 10-char PAN")

        results.append(
            {
                "rowNumber": i + 1,
                "employeeCode": emp_code,
                "firstName": first_name,
                "lastName": last_name,
                "email": email,
                "phone": phone,
                "dobDdmmyyyy": dob_ddmmyyyy,
                "dobIso": dob_iso,
                "designation": designation,
                "department": matched_dept["name"] if matched_dept else department,
                "departmentId": matched_dept["id"] if matched_dept else None,
                "companyLevel": company_level,
                "managerEmail": manager_email,
                "reportingManagerId": reporting_manager_id,
                "joiningDate": joining_date,
                "baseSalary": base_salary,
                "bankName": bank_name,
                "accountNumberRaw": account_raw,
                "accountNumberMasked": mask_bank_account_number(account_raw) if account_raw else "—",
                "ifscCode": ifsc_code,
                "panNumber": pan_number,
                "isValid": len(errors) == 0,
                "errors": errors,
            }
        )

    return results


def build_audit_log_csv(logs: list[dict[str, Any]]) -> str:
    headers = [
        "Log ID",
        "Timestamp (UTC)",
        "Actor Name",
        "Actor Role",
        "Module",
        "Action Type",
        "Target Entity",
        "Change Summary",
        "IP Address",
    ]
    lines = [",".join(headers)]
    for row in logs:
        lines.append(
            ",".join(
                [
                    escape_csv_cell(row["id"]),
                    escape_csv_cell(row["createdAt"]),
                    escape_csv_cell(row["actorName"]),
                    escape_csv_cell(row["actorRole"]),
                    escape_csv_cell(row["module"]),
                    escape_csv_cell(row["actionType"]),
                    escape_csv_cell(row["targetEntity"]),
                    escape_csv_cell(row["changeSummary"]),
                    escape_csv_cell(row["ipAddress"]),
                ]
            )
        )
    return "\r\n".join(lines) + "\r\n"

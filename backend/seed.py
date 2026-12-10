"""
Idempotent MySQL 8.4 database initializer & demo seeder for Kestrel HR.
1. Connects to MySQL (creates kestrel_hr database & app user if invoked with admin privileges).
2. Executes backend/sql/mysql_schema.sql (all 23 InnoDB tables).
3. Seeds 6 departments, 10 demo employees, documents, attendance, leaves,
   AES-256-GCM encrypted salary structures, payslips, reimbursements, assets,
   licenses, performance reviews & KPIs, offboarding, offer letters, leadership,
   DOB-encrypted vault folders, RBAC demo users, company settings, Indian policies,
   and baseline immutable audit logs.
"""
from __future__ import annotations

import json
import os
import pathlib

from dotenv import load_dotenv
import mysql.connector

from backend.hris_logic import (
    encrypt_sensitive_field,
    format_dob_to_vault_password,
    generate_deterministic_utr,
    hash_vault_password,
    mask_bank_account_number,
    mask_uan_number,
)

load_dotenv()

SCHEMA_PATH = pathlib.Path(__file__).resolve().parent / "sql" / "mysql_schema.sql"


def bootstrap_mysql_database_and_user() -> None:
    """
    Ensures the target database and app user exist using root@localhost (when available).
    """
    host = os.getenv("MYSQL_HOST", "127.0.0.1")
    port = int(os.getenv("MYSQL_PORT", "3306"))
    db_name = os.getenv("MYSQL_DATABASE", "kestrel_hr")
    app_user = os.getenv("MYSQL_USER", "kestrel_app")
    app_pass = os.getenv("MYSQL_PASSWORD", "")
    root_pass = os.getenv("MYSQL_ROOT_PASSWORD", "")

    try:
        root_conn = mysql.connector.connect(
            host=host,
            port=port,
            user="root",
            password=root_pass,
            use_pure=True,
            autocommit=True,
        )
        cur = root_conn.cursor()
        cur.execute(
            f"CREATE DATABASE IF NOT EXISTS `{db_name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
        )
        if app_user != "root":
            cur.execute(
                "CREATE USER IF NOT EXISTS %s@'localhost' IDENTIFIED BY %s",
                (app_user, app_pass),
            )
            cur.execute(
                "CREATE USER IF NOT EXISTS %s@'127.0.0.1' IDENTIFIED BY %s",
                (app_user, app_pass),
            )
            cur.execute("ALTER USER %s@'localhost' IDENTIFIED BY %s", (app_user, app_pass))
            cur.execute("ALTER USER %s@'127.0.0.1' IDENTIFIED BY %s", (app_user, app_pass))
            cur.execute(f"GRANT ALL PRIVILEGES ON `{db_name}`.* TO %s@'localhost'", (app_user,))
            cur.execute(f"GRANT ALL PRIVILEGES ON `{db_name}`.* TO %s@'127.0.0.1'", (app_user,))
            cur.execute("FLUSH PRIVILEGES")
        cur.close()
        root_conn.close()
    except mysql.connector.Error as exc:
        print(f"[Bootstrap note] Skipping root user setup ({exc}); connecting as {app_user}.")


def apply_schema(conn: mysql.connector.MySQLConnection) -> None:
    sql_text = SCHEMA_PATH.read_text(encoding="utf-8")
    db_name = os.getenv("MYSQL_DATABASE", "kestrel_hr")
    # Replace hardcoded schema name if customized via MYSQL_DATABASE
    sql_text = sql_text.replace("kestrel_hr", db_name)

    cur = conn.cursor()
    # Strip full-line comments first, then split statements cleanly on ';'
    non_comment_lines = [ln for ln in sql_text.splitlines() if not ln.strip().startswith("--")]
    cleaned_sql = "\n".join(non_comment_lines)
    for stmt in cleaned_sql.split(";"):
        cleaned = stmt.strip()
        if cleaned:
            cur.execute(cleaned)
    conn.commit()
    cur.close()


def seed_demo_data(conn: mysql.connector.MySQLConnection) -> None:
    cur = conn.cursor(dictionary=True)

    # 1. Departments
    departments = [
        (1, "ENG", "Engineering", "CC-100"),
        (2, "PRD", "Product", "CC-200"),
        (3, "DES", "Design", "CC-300"),
        (4, "FIN", "Finance", "CC-400"),
        (5, "HR", "People & HR", "CC-500"),
        (6, "OPS", "Operations", "CC-600"),
    ]
    cur.executemany(
        "INSERT IGNORE INTO departments (id, code, name, cost_center) VALUES (%s, %s, %s, %s)",
        departments,
    )

    # 2. Employees (10 sample profiles)
    employees = [
        (1, "EMP-101", "Elena", "Rostova", "elena.rostova@kestrelhr.io", "+1-415-555-0101", "1986-04-14", "FEMALE", "VP of Engineering", 1, "L6", None, "2025-07-15", "ACTIVE", "ADMIN"),
        (2, "EMP-102", "Marcus", "Vance", "marcus.vance@kestrelhr.io", "+1-415-555-0102", "1988-09-22", "MALE", "Director of People Ops", 5, "L6", None, "2025-08-01", "ACTIVE", "HR_MANAGER"),
        (3, "EMP-103", "Priya", "Nair", "priya.nair@kestrelhr.io", "+1-415-555-0103", "1991-02-11", "FEMALE", "Staff Backend Architect", 1, "L5", 1, "2025-10-05", "ACTIVE", "TEAM_LEAD"),
        (4, "EMP-104", "Daniel", "Okafor", "daniel.okafor@kestrelhr.io", "+1-415-555-0104", "1993-07-30", "MALE", "Principal Product Manager", 2, "L5", 1, "2026-01-12", "ACTIVE", "TEAM_LEAD"),
        (5, "EMP-105", "Hannah", "Lindqvist", "hannah.lindqvist@kestrelhr.io", "+1-415-555-0105", "1994-11-18", "FEMALE", "Lead Product Designer", 3, "L4", 4, "2026-03-02", "ACTIVE", "EMPLOYEE"),
        (6, "EMP-106", "Kenji", "Takahashi", "kenji.takahashi@kestrelhr.io", "+1-415-555-0106", "1992-05-09", "MALE", "Senior Frontend Engineer", 1, "L4", 3, "2026-05-18", "ON_NOTICE", "EMPLOYEE"),
        (7, "EMP-107", "Sofia", "Mendoza", "sofia.mendoza@kestrelhr.io", "+1-415-555-0107", "1990-08-25", "FEMALE", "Senior Financial Analyst", 4, "L4", 2, "2026-06-22", "ACTIVE", "EMPLOYEE"),
        (8, "EMP-108", "Liam", "Gallagher", "liam.gallagher@kestrelhr.io", "+1-415-555-0108", "1996-01-19", "MALE", "DevOps Engineer", 1, "L3", 3, "2026-08-10", "ACTIVE", "EMPLOYEE"),
        (9, "EMP-109", "Amara", "Diallo", "amara.diallo@kestrelhr.io", "+1-415-555-0109", "1995-12-03", "FEMALE", "Operations Specialist", 6, "L2", 2, "2026-10-14", "ACTIVE", "EMPLOYEE"),
        (10, "EMP-110", "Trevor", "Whitman", "trevor.whitman@kestrelhr.io", "+1-415-555-0110", "1991-06-17", "MALE", "Product Analyst", 2, "L3", 4, "2026-02-09", "EXITED", "EMPLOYEE"),
    ]
    cur.executemany(
        """
        INSERT IGNORE INTO employees (
          id, employee_code, first_name, last_name, email, phone, dob, gender,
          designation, department_id, company_level, reporting_manager_id,
          date_of_joining, employment_status, rbac_role
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        employees,
    )

    # 3. Employee Documents
    docs = [
        (1, 1, "GOVERNMENT_ID", "US Passport — Rostova.pdf", "https://vault.kestrelhr.io/docs/emp-101-passport.pdf", "application/pdf", "VERIFIED", 2, "Verified against original copy"),
        (2, 1, "OFFER_LETTER", "Executive Offer Letter.pdf", "https://vault.kestrelhr.io/docs/emp-101-offer.pdf", "application/pdf", "VERIFIED", 2, "Signed digitally"),
        (3, 3, "TAX_ID", "W-9 Tax Filing — Nair.pdf", "https://vault.kestrelhr.io/docs/emp-103-tax.pdf", "application/pdf", "VERIFIED", 2, "Matched payroll records"),
        (4, 5, "EDUCATIONAL_CERTIFICATE", "M.Des Degree — Lindqvist.pdf", "https://vault.kestrelhr.io/docs/emp-105-degree.pdf", "application/pdf", "PENDING", None, "Awaiting university registrar confirmation"),
        (5, 7, "TAX_ID", "Tax Residency Form — Mendoza.pdf", "https://vault.kestrelhr.io/docs/emp-107-tax.pdf", "application/pdf", "PENDING", None, "Uploaded during Q3 compliance audit"),
        (6, 8, "GOVERNMENT_ID", "Driver License — Gallagher.pdf", "https://vault.kestrelhr.io/docs/emp-108-id.pdf", "application/pdf", "PENDING", None, "Clear scan uploaded; pending HR sign-off"),
        (7, 9, "OFFER_LETTER", "Signed Offer Letter — Diallo.pdf", "https://vault.kestrelhr.io/docs/emp-109-offer.pdf", "application/pdf", "PENDING", None, "New hire onboarding packet"),
        (8, 9, "GOVERNMENT_ID", "National ID — Diallo.pdf", "https://vault.kestrelhr.io/docs/emp-109-govid.pdf", "application/pdf", "VERIFIED", 2, "Verified during orientation"),
        (9, 6, "EDUCATIONAL_CERTIFICATE", "B.S. Computer Science — Takahashi.pdf", "https://vault.kestrelhr.io/docs/emp-106-bscs.pdf", "application/pdf", "VERIFIED", 2, "Verified"),
        (10, 4, "TAX_ID", "Tax ID Verification — Okafor.pdf", "https://vault.kestrelhr.io/docs/emp-104-tax.pdf", "application/pdf", "REJECTED", 2, "Document expired; re-upload requested"),
        (11, 1, "BIRTH_CERTIFICATE", "Birth Certificate — Rostova.pdf", "https://vault.kestrelhr.io/docs/emp-101-birth.pdf", "application/pdf", "VERIFIED", 2, "Original certified record"),
        (12, 2, "EXPERIENCE_LETTER", "Prior Relieving Letter — Vance.pdf", "https://vault.kestrelhr.io/docs/emp-102-exp.pdf", "application/pdf", "VERIFIED", 1, "Verified with former employer"),
    ]
    cur.executemany(
        """
        INSERT IGNORE INTO employee_documents (
          id, employee_id, doc_type, document_name, file_url, mime_type,
          verification_status, verified_by, remarks
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        docs,
    )

    # 4. Leave Balances
    leave_balances = [
        (1, 1, 12, 8, 21),
        (2, 2, 10, 9, 19),
        (3, 3, 11, 7, 16),
        (4, 4, 12, 10, 15),
        (5, 5, 9, 6, 14),
        (6, 6, 8, 4, 11),
        (7, 7, 12, 9, 13),
        (8, 8, 12, 10, 10),
        (9, 9, 12, 10, 8),
        (10, 10, 0, 0, 0),
    ]
    cur.executemany(
        "INSERT IGNORE INTO leave_balances (id, employee_id, sick_leave, casual_leave, earned_leave) VALUES (%s, %s, %s, %s, %s)",
        leave_balances,
    )

    # 5. Attendance Logs
    attendance = [
        (1, 1, "2026-12-03", "08:45:00", "17:30:00", "HYBRID", 8.75, "PRESENT", "Executive engineering sync"),
        (2, 2, "2026-12-03", "09:00:00", "17:45:00", "ONSITE", 8.75, "PRESENT", "Onboarding orientation"),
        (3, 3, "2026-12-03", "09:10:00", "18:00:00", "REMOTE", 8.83, "PRESENT", "Platform architecture sprint"),
        (4, 4, "2026-12-03", "09:42:00", "18:12:00", "HYBRID", 8.50, "LATE", "Transit delay reported"),
        (5, 5, "2026-12-03", "09:05:00", "13:20:00", "REMOTE", 4.25, "HALF_DAY", "Afternoon dental appointment"),
        (6, 6, "2026-12-03", "09:15:00", "17:30:00", "REMOTE", 8.25, "PRESENT", "Knowledge transfer sessions"),
        (7, 7, "2026-12-03", "08:50:00", "17:20:00", "ONSITE", 8.50, "PRESENT", "Monthly payroll reconciliation"),
        (8, 8, "2026-12-03", None, None, "REMOTE", 0.00, "ABSENT", "Unplanned sick day"),
        (9, 9, "2026-12-03", "09:00:00", "17:15:00", "ONSITE", 8.25, "PRESENT", "Facilities & vendor audit"),
    ]
    cur.executemany(
        """
        INSERT IGNORE INTO attendance_logs (
          id, employee_id, attendance_date, check_in, check_out, work_mode, total_hours, status, notes
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        attendance,
    )

    # 6. Leave Requests
    leave_reqs = [
        (1, 5, "EARNED", "2026-12-14", "2026-12-18", 5, "Winter family trip to Stockholm", "PENDING", None, None),
        (2, 8, "SICK", "2026-12-03", "2026-12-04", 2, "Seasonal flu recovery", "PENDING", None, None),
        (3, 7, "CASUAL", "2026-12-10", "2026-12-11", 2, "Personal family commitment", "PENDING", None, None),
        (4, 3, "CASUAL", "2026-11-20", "2026-11-21", 2, "Extended weekend break", "APPROVED", 1, "Approved; sprint handover complete"),
        (5, 9, "EARNED", "2026-11-26", "2026-11-27", 2, "Thanksgiving travel", "APPROVED", 2, "Approved"),
    ]
    cur.executemany(
        """
        INSERT IGNORE INTO leave_requests (
          id, employee_id, leave_type, start_date, end_date, days_count, reason, status, reviewed_by, manager_remarks
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        leave_reqs,
    )

    # 7. Salary Structures (AES-256-GCM encrypted account, PAN, UAN)
    salary_seeds = [
        (1, 1, "Elena Rostova", 16500, 3200, 1800, 1450, 4200, 15850, "First Republic Bank", "50100000014821", "HDFC0001234", "ABCDE1231K"),
        (2, 2, "Marcus Vance", 14800, 2900, 1500, 1320, 3650, 14230, "JPMorgan Chase", "50100000027743", "ICIC0000004", "ABCDE1232K"),
        (3, 3, "Priya Nair", 13400, 2600, 1400, 1200, 3200, 13000, "Bank of America", "50100000033019", "SBIN0001020", "ABCDE1233K"),
        (4, 4, "Daniel Okafor", 12800, 2500, 1200, 1150, 2950, 12400, "Wells Fargo", "50100000046190", "AXIS0000201", "ABCDE1234K"),
        (5, 5, "Hannah Lindqvist", 10800, 2100, 1100, 960, 2350, 10690, "Citibank NA", "50100000058852", "KKBK0000412", "ABCDE1235K"),
        (6, 6, "Kenji Takahashi", 11200, 2200, 1000, 1000, 2480, 10920, "Mercury Financial", "50100000062245", "HDFC0004409", "ABCDE1236K"),
        (7, 7, "Sofia Mendoza", 9800, 1900, 900, 880, 2040, 9680, "JPMorgan Chase", "50100000075518", "ICIC0003301", "ABCDE1237K"),
        (8, 8, "Liam Gallagher", 9200, 1800, 850, 820, 1890, 9140, "Capital One", "50100000089304", "SBIN0003019", "ABCDE1238K"),
        (9, 9, "Amara Diallo", 7600, 1500, 700, 680, 1420, 7700, "Bank of America", "50100000091187", "HDFC0001187", "ABCDE1239K"),
    ]
    for s in salary_seeds:
        sid, eid, holder, base, hra, spec, pf, tax, net, bank, raw_acct, ifsc, pan = s
        raw_uan = f"10148200{eid:04d}"
        uan_masked = mask_uan_number(raw_uan)
        acc_masked = mask_bank_account_number(raw_acct)
        verified = eid <= 5
        cur.execute(
            """
            INSERT IGNORE INTO salary_structures (
              id, employee_id, base_salary, hra, special_allowances, pf_deduction, tax_deduction, net_payable,
              account_holder_name, bank_name, account_number_encrypted, account_number_masked,
              ifsc_routing_code, ifsc_code, tax_pan_ssn_encrypted, tax_pan_ssn_masked, pan_number,
              uan_number, uan_number_encrypted, uan_number_masked,
              gateway_contact_id, gateway_fund_account_id, bank_verification_status
            ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            """,
            (
                sid, eid, base, hra, spec, pf, tax, net,
                holder, bank, encrypt_sensitive_field(raw_acct), acc_masked,
                ifsc, ifsc, encrypt_sensitive_field(pan), pan, pan,
                uan_masked, encrypt_sensitive_field(raw_uan), uan_masked,
                f"cont_sbx_ks{eid:04d}" if verified else None,
                f"fa_sbx_ks{eid:04d}" if verified else None,
                "PENNY_DROP_VERIFIED" if verified else "UNVERIFIED",
            ),
        )

    # 8. Monthly Payslips
    payslip_seeds = [
        (1, 1, 11, 2026, 21500, 5650, 15850, "PAID", "2026-11-30 17:00:00"),
        (2, 2, 11, 2026, 19200, 4970, 14230, "PAID", "2026-11-30 17:00:00"),
        (3, 3, 11, 2026, 17400, 4400, 13000, "PAID", "2026-11-30 17:00:00"),
        (4, 4, 11, 2026, 16500, 4100, 12400, "PAID", "2026-11-30 17:00:00"),
        (5, 5, 11, 2026, 14000, 3310, 10690, "PAID", "2026-11-30 17:00:00"),
        (6, 6, 11, 2026, 14400, 3480, 10920, "PROCESSED", None),
        (7, 7, 11, 2026, 12600, 2920, 9680, "PAID", "2026-11-30 17:00:00"),
        (8, 8, 11, 2026, 11850, 2710, 9140, "DRAFT", None),
        (9, 9, 11, 2026, 9800, 2100, 7700, "DRAFT", None),
    ]
    sal_by_emp = {s[1]: s for s in salary_seeds}
    for pid, eid, mo, yr, gross, ded, net, pstatus, paid_at in payslip_seeds:
        s = sal_by_emp[eid]
        is_paid = pstatus == "PAID"
        utr = generate_deterministic_utr(s[11], pid, "2026-11-30T17:00:00Z") if is_paid else None
        cur.execute(
            """
            INSERT IGNORE INTO payslips (
              id, employee_id, month, year, gross_earnings, total_deductions, net_payable,
              payment_status, paid_at, account_holder_name, bank_name, account_number_masked,
              ifsc_routing_code, pan_number, uan_number, payout_mode,
              gateway_payout_id, utr_number, disbursement_status, disbursed_at
            ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'IMPS',%s,%s,%s,%s)
            """,
            (
                pid, eid, mo, yr, gross, ded, net, pstatus, paid_at,
                s[2], s[9], mask_bank_account_number(s[10]), s[11], s[12],
                mask_uan_number(f"10148200{eid:04d}"),
                f"pout_sbx_legacy_{pid}" if is_paid else None,
                utr,
                "PROCESSED" if is_paid else "PENDING",
                paid_at if is_paid else None,
            ),
        )

    # 9. Reimbursements
    cur.executemany(
        """
        INSERT IGNORE INTO reimbursement_claims (id, employee_id, category, amount, claim_date, description, status)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, 3, "LEARNING", 450.00, "2026-11-18", "Distributed Systems Conference pass", "APPROVED"),
            (2, 5, "EQUIPMENT", 289.50, "2026-11-24", "Ergonomic mechanical keyboard & desk mat", "PENDING"),
            (3, 4, "TRAVEL", 612.80, "2026-11-29", "Customer onsite flight — Seattle", "PENDING"),
            (4, 8, "INTERNET", 85.00, "2026-12-01", "Monthly home fiber stipend", "PAID"),
        ],
    )

    # 10. Company Assets
    cur.executemany(
        """
        INSERT IGNORE INTO company_assets (
          id, asset_tag, category, model_name, serial_number, assigned_to_employee_id,
          assigned_date, condition_status, allocation_status
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, "AST-LP-101", "LAPTOP", 'MacBook Pro 16" M3 Max', "C02X91KLMD6R", 1, "2025-07-15", "EXCELLENT", "ASSIGNED"),
            (2, "AST-LP-102", "LAPTOP", 'MacBook Pro 14" M3 Pro', "C02Y82PQMD4T", 2, "2025-08-01", "EXCELLENT", "ASSIGNED"),
            (3, "AST-LP-103", "LAPTOP", 'MacBook Pro 16" M3 Pro', "C02Z44WRMD1X", 3, "2025-10-05", "GOOD", "ASSIGNED"),
            (4, "AST-MN-201", "MONITOR", 'Dell UltraSharp 32" 4K', "DLU32-990412", 3, "2025-10-06", "EXCELLENT", "ASSIGNED"),
            (5, "AST-LP-106", "LAPTOP", 'MacBook Pro 14" M3 Pro', "C02K19JNMD8P", 6, "2026-05-18", "GOOD", "ASSIGNED"),
            (6, "AST-ID-306", "ID_CARD", "HID Proximity Badge #306", "HID-00306-SF", 6, "2026-05-18", "GOOD", "ASSIGNED"),
            (7, "AST-LP-108", "LAPTOP", "ThinkPad X1 Carbon Gen 12", "PF4R9821X1C", 8, "2026-08-10", "EXCELLENT", "ASSIGNED"),
            (8, "AST-LP-110", "LAPTOP", 'MacBook Air 15" M3', "C02M77VGMD2N", None, None, "GOOD", "RETURNED"),
            (9, "AST-MN-209", "MONITOR", 'LG UltraFine 27" 5K', "LG27-554102", None, None, "EXCELLENT", "AVAILABLE"),
        ],
    )

    # 11. Software Licenses
    cur.executemany(
        """
        INSERT IGNORE INTO software_licenses (
          id, software_name, vendor, license_key_masked, monthly_cost,
          assigned_to_employee_id, status, assigned_date
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, "GitHub Enterprise", "GitHub", "GH-ENT-••••-8821", 21.00, 1, "ACTIVE", "2025-07-15"),
            (2, "GitHub Enterprise", "GitHub", "GH-ENT-••••-4410", 21.00, 3, "ACTIVE", "2025-10-05"),
            (3, "GitHub Enterprise", "GitHub", "GH-ENT-••••-9914", 21.00, 6, "ACTIVE", "2026-05-18"),
            (4, "Figma Organization", "Figma", "FIG-ORG-••••-3109", 45.00, 5, "ACTIVE", "2026-03-02"),
            (5, "Linear Business", "Linear", "LIN-BIZ-••••-5520", 14.00, 4, "ACTIVE", "2026-01-12"),
            (6, "Datadog Pro", "Datadog", "DD-PRO-••••-7122", 31.00, 8, "ACTIVE", "2026-08-10"),
            (7, "NetSuite Finance", "Oracle", "NS-FIN-••••-1180", 99.00, 7, "ACTIVE", "2026-06-22"),
            (8, "Linear Business", "Linear", "LIN-BIZ-••••-2088", 14.00, None, "REVOKED", None),
            (9, "Figma Organization", "Figma", "FIG-ORG-••••-6401", 45.00, None, "AVAILABLE", None),
        ],
    )

    # 12 & 13. Performance Reviews & KPIs
    cur.executemany(
        """
        INSERT IGNORE INTO performance_reviews (
          id, employee_id, reviewer_id, cycle_name, cycle_type, kpi_score,
          self_review_notes, manager_feedback, promotion_recommended, status
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, 3, 1, "Annual 2026", "ANNUAL", 4.80, "Led multi-region database migration with zero downtime and mentored 3 engineers.", "Exceptional architectural leadership; ready for Principal track.", 1, "FINALIZED"),
            (2, 4, 1, "Annual 2026", "ANNUAL", 4.40, "Delivered Q3 self-serve analytics launch ahead of schedule with 34% adoption lift.", "Strong product strategy and crisp cross-functional alignment.", 1, "FINALIZED"),
            (3, 5, 4, "Q4 2026", "QUARTERLY", 4.50, "Unified design token architecture across 7 core HRIS workflows.", "Consistently raises craft bar and accelerates engineering handoff.", 0, "SUBMITTED"),
            (4, 7, 2, "Q4 2026", "QUARTERLY", 4.20, "Automated monthly payroll variance audit, reducing close time by 40%.", "Reliable execution and strong attention to regulatory detail.", 0, "SUBMITTED"),
            (5, 8, 3, "Q4 2026", "QUARTERLY", 3.90, "Improved CI build times by 28% and rolled out container vulnerability scanning.", "Solid first quarter; focus next on incident runbook automation.", 0, "DRAFT"),
        ],
    )
    cur.executemany(
        """
        INSERT IGNORE INTO kpis (id, review_id, employee_id, title, target_metric, achieved_metric, weight_pct, score)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, 1, 3, "Zero-Downtime DB Migration", "99.99% uptime", "100% uptime", 50, 5.00),
            (2, 1, 3, "API P95 Latency Reduction", "< 120ms P95", "84ms P95", 30, 4.70),
            (3, 1, 3, "Engineering Mentorship", "2 mentees", "3 mentees", 20, 4.50),
            (4, 2, 4, "Self-Serve Analytics Adoption", "25% MAU uplift", "34% MAU uplift", 60, 4.60),
            (5, 2, 4, "Roadmap Predictability", "85% on-time", "88% on-time", 40, 4.10),
            (6, 3, 5, "Design System Token Coverage", "90% components", "96% components", 60, 4.60),
            (7, 3, 5, "Usability Test CSAT", "4.2 / 5.0", "4.5 / 5.0", 40, 4.40),
        ],
    )

    # 14. Offboarding Records
    cur.executemany(
        """
        INSERT IGNORE INTO offboarding_records (
          id, employee_id, exit_type, resignation_date, last_working_day, exit_reason,
          it_clearance, finance_clearance, admin_clearance, status, completed_at
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, 6, "RESIGNATION", "2026-11-18", "2026-12-18", "Relocating internationally for family", 1, 1, 0, "IN_PROGRESS", None),
            (2, 10, "RESIGNATION", "2026-09-15", "2026-10-15", "Pursuing full-time MBA program", 1, 1, 1, "COMPLETED", "2026-10-15 17:30:00"),
        ],
    )

    # 15. Offer Letters
    cur.executemany(
        """
        INSERT IGNORE INTO offer_letters (
          id, offer_id, candidate_name, candidate_email, phone, designation, department_id,
          company_level, reporting_manager_id, proposed_ctc_base, hra_allowance,
          joining_date, offer_expiry_date, offer_status, generated_at
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        [
            (1, "OFR-2026-001", "Nadia Kowalski", "nadia.kowalski@example.com", "+1-415-555-0181", "Senior Platform Engineer", 1, "L4", 3, 148000, 28000, "2027-01-05", "2026-12-18", "ACCEPTED", "2026-11-28 10:15:00"),
            (2, "OFR-2026-002", "Rohan Deshmukh", "rohan.deshmukh@example.com", "+1-415-555-0182", "Product Marketing Manager", 2, "L4", 4, 134000, 24000, "2027-01-12", "2026-12-20", "SENT", "2026-12-01 14:30:00"),
            (3, "OFR-2026-003", "Camille Laurent", "camille.laurent@example.com", "+1-415-555-0183", "Senior Brand Designer", 3, "L3", 5, 118000, 21000, "2027-01-19", "2026-12-24", "DRAFT", "2026-12-02 09:45:00"),
            (4, "OFR-2026-004", "Devon Brooks", "devon.brooks@example.com", "+1-415-555-0184", "FP&A Specialist", 4, "L3", 7, 108000, 19000, "2027-01-05", "2026-12-10", "DECLINED", "2026-11-20 16:00:00"),
        ],
    )

    # 16. Leadership Roles
    cur.executemany(
        """
        INSERT IGNORE INTO leadership_roles (
          id, employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
        ) VALUES (%s, %s, %s, %s, %s, %s)
        """,
        [
            (1, 1, 1, 1, 1, None),
            (2, 2, 1, 1, 1, 1),
            (3, 3, 0, 1, 1, 1),
            (4, 4, 1, 1, 1, 1),
            (5, 5, 1, 0, 0, 4),
            (6, 6, 0, 0, 0, 3),
            (7, 7, 1, 0, 0, 2),
            (8, 8, 0, 0, 0, 3),
            (9, 9, 1, 0, 0, 2),
            (10, 10, 0, 0, 0, 4),
        ],
    )

    # 17. Document Vault Folders (DOB DDMMYYYY scrypt-protected)
    for emp in employees:
        eid, emp_code, dob = emp[0], emp[1], emp[6]
        dob_pass = format_dob_to_vault_password(dob)
        cur.execute(
            """
            INSERT IGNORE INTO document_vault_folders (folder_id, employee_id, encryption_hash, is_locked)
            VALUES (%s, %s, %s, 1)
            """,
            (f"VLT-{emp_code}", eid, hash_vault_password(dob_pass)),
        )

    # 18. Company Settings (id = 1)
    cur.execute(
        """
        INSERT IGNORE INTO company_settings (
          id, company_name, legal_entity_name, registered_address,
          gstin, tan_number, pf_establishment_code, brand_accent_color
        ) VALUES (1, %s, %s, %s, %s, %s, %s, %s)
        """,
        (
            "Kestrel HR",
            "Kestrel HR Technologies Private Limited",
            "Level 8, Prestige Tech Park, Outer Ring Road, Bengaluru, Karnataka 560103, India",
            "29AABCK4821F1Z5",
            "BLRK14829D",
            "PY/KRN/0094821/000",
            "#1d4ed8",
        ),
    )

    # 19. Policy Configurations (id = 1)
    default_holidays = [
        {"id": "hol-1", "date": "2026-01-26", "name": "Republic Day", "type": "NATIONAL"},
        {"id": "hol-2", "date": "2026-03-04", "name": "Holi", "type": "FESTIVAL"},
        {"id": "hol-3", "date": "2026-05-01", "name": "Maharashtra / Labour Day", "type": "REGIONAL"},
        {"id": "hol-4", "date": "2026-08-15", "name": "Independence Day", "type": "NATIONAL"},
        {"id": "hol-5", "date": "2026-10-02", "name": "Gandhi Jayanti", "type": "NATIONAL"},
        {"id": "hol-6", "date": "2026-10-20", "name": "Dussehra", "type": "FESTIVAL"},
        {"id": "hol-7", "date": "2026-11-08", "name": "Diwali (Deepavali)", "type": "FESTIVAL"},
        {"id": "hol-8", "date": "2026-12-25", "name": "Christmas Day", "type": "NATIONAL"},
    ]
    cur.execute(
        """
        INSERT IGNORE INTO policy_configurations (
          id, casual_leave_quota, sick_leave_quota, earned_leave_quota,
          epf_employee_pct, epf_employer_pct, esi_enabled, esi_wage_threshold,
          esi_employee_pct, esi_employer_pct, professional_tax_enabled,
          professional_tax_monthly, holidays_json
        ) VALUES (1, 12, 12, 18, 12.00, 12.00, 1, 21000.00, 0.75, 3.25, 1, 200.00, %s)
        """,
        (json.dumps(default_holidays),),
    )

    # 20. RBAC Demo Users (password: Kestrel@2026)
    cur.execute("SELECT COUNT(*) AS cnt FROM users")
    if cur.fetchone()["cnt"] == 0:
        default_pw_hash = hash_vault_password("Kestrel@2026")
        cur.executemany(
            """
            INSERT IGNORE INTO users (user_id, employee_id, display_name, email, password_hash, role, is_active)
            VALUES (%s, %s, %s, %s, %s, %s, 1)
            """,
            [
                (1, 2, "Marcus Vance", "marcus.vance@kestrelhr.io", default_pw_hash, "SUPER_ADMIN"),
                (2, None, "Ananya Sharma", "hr.admin@kestrelhr.io", default_pw_hash, "HR_MANAGER"),
                (3, 1, "Elena Rostova", "elena.rostova@kestrelhr.io", default_pw_hash, "REPORTING_MANAGER"),
                (4, 3, "Priya Nair", "priya.nair@kestrelhr.io", default_pw_hash, "EMPLOYEE"),
            ],
        )

    # 21. Baseline Audit Logs
    cur.execute("SELECT COUNT(*) AS cnt FROM audit_logs")
    if cur.fetchone()["cnt"] == 0:
        cur.executemany(
            """
            INSERT INTO audit_logs (
              actor_user_id, actor_name, actor_role, module, action_type,
              target_entity, change_summary, ip_address, created_at
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            [
                (1, "Marcus Vance", "SUPER_ADMIN", "SETTINGS", "INITIALIZE_TENANT", "company_settings#1",
                 "Provisioned Kestrel HR Technologies Private Limited Indian statutory rules (EPF 12%, ESI ₹21,000, PT ₹200).",
                 "10.24.0.12", "2026-12-01 09:00:00"),
                (1, "Marcus Vance", "SUPER_ADMIN", "PAYROLL", "VERIFY_BANK", "EMP-101 / Elena Rostova",
                 "Completed ₹1 Penny Drop verification for First Republic Bank account XXXXXX4821.",
                 "10.24.0.12", "2026-12-02 11:20:00"),
                (3, "Elena Rostova", "REPORTING_MANAGER", "ATTENDANCE", "APPROVE_LEAVE", "Leave Request #4 (EMP-103)",
                 "Approved 2 days Casual Leave for Priya Nair (2026-11-20 to 2026-11-21).",
                 "10.24.1.48", "2026-12-02 14:45:00"),
                (1, "Marcus Vance", "SUPER_ADMIN", "DOCUMENT_VAULT", "PROVISION_VAULT", "All Employee Folders",
                 "Initialized DOB (DDMMYYYY) scrypt-protected document vault folders and AES-256-GCM bank/PAN/UAN encryption.",
                 "10.24.0.12", "2026-12-03 08:30:00"),
            ],
        )

    conn.commit()
    cur.close()


def init_and_seed() -> dict[str, int]:
    bootstrap_mysql_database_and_user()
    conn = mysql.connector.connect(
        host=os.getenv("MYSQL_HOST", "127.0.0.1"),
        port=int(os.getenv("MYSQL_PORT", "3306")),
        user=os.getenv("MYSQL_USER", "kestrel_app"),
        password=os.getenv("MYSQL_PASSWORD", ""),
        database=os.getenv("MYSQL_DATABASE", "kestrel_hr"),
        charset="utf8mb4",
        use_pure=True,
        autocommit=False,
    )
    try:
        apply_schema(conn)
        seed_demo_data(conn)
        cur = conn.cursor()
        cur.execute("SHOW TABLES")
        tables_count = len(cur.fetchall())
        cur.execute("SELECT COUNT(*) FROM employees")
        emp_count = int(cur.fetchone()[0])
        cur.close()
        return {"tables": tables_count, "employees": emp_count}
    finally:
        conn.close()


if __name__ == "__main__":
    summary = init_and_seed()
    print(f"MySQL kestrel_hr ready: {summary['tables']} tables, {summary['employees']} employees seeded.")

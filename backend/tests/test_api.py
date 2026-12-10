"""
Comprehensive end-to-end integration test suite for Kestrel HR (Python FastAPI + MySQL 8.4):
  - P0 Security: health probes, request IDs, production guards, login rate-limiting,
    password reset, TOTP 2FA, session revocation, DB-backed vault sessions, RBAC sync,
    offboarding account deactivation, webhook signature enforcement, SQLi safety.
  - P1 HRIS & Payroll: departments CRUD, employee soft delete, holiday/weekend-aware leave,
    overlap rejection, leave cancellation + refund, LOP-prorated payroll, reimbursement folding,
    Maker-Checker approval, Indian TDS declarations, Form 16 / Payslip / Offer / Relieving PDFs,
    EPF ECR & ESIC statutory exports, F&F settlement preview.
  - P2 Scale & Ops: opt-in pagination, background job queue & maintenance sweeps.
"""
from __future__ import annotations

import os
import uuid

from fastapi.testclient import TestClient
import pyotp

from backend.config import Settings, reload_settings
from backend.db import fetch_one, get_db_cursor
from backend.main import app

client = TestClient(app)


def _login_as(role: str) -> dict[str, str]:
    res = client.post("/api/auth/demo-login", json={"role": role})
    assert res.status_code == 200, res.text
    token = res.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_health_probes_headers_and_public_branding():
    live = client.get("/api/health/live")
    assert live.status_code == 200
    assert live.json()["status"] == "alive"
    assert live.headers.get("x-request-id")
    assert live.headers.get("x-content-type-options") == "nosniff"
    assert live.headers.get("x-frame-options") == "DENY"

    ready = client.get("/api/health/ready")
    assert ready.status_code == 200
    rbody = ready.json()
    assert rbody["status"] == "ready"
    assert rbody["alembic_version"] == "0002_enterprise_production"

    health = client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "ok"
    assert body["backend"] == "fastapi"
    assert body["database"] == "mysql"
    assert "8.4" in body["version"]

    pub = client.get("/api/settings/public")
    assert pub.status_code == 200
    assert pub.json()["companyName"] == "Kestrel HR"


def test_production_guards_and_fail_fast(monkeypatch):
    # 1. Fail-fast when HRIS_ENCRYPTION_KEY is invalid in production
    prod_bad = Settings(
        ENVIRONMENT="production",
        HRIS_ENCRYPTION_KEY="not-a-valid-hex-key",
        MYSQL_PASSWORD="secret",
    )
    try:
        prod_bad.validate_production_readiness()
        raise AssertionError("Expected RuntimeError for missing encryption key in production")
    except RuntimeError as exc:
        assert "HRIS_ENCRYPTION_KEY" in str(exc)

    # 2. Production mode blocks demo-login, clear-sample-data, and unverified webhooks
    headers = _login_as("SUPER_ADMIN")
    monkeypatch.setenv("ENVIRONMENT", "production")
    reload_settings()
    try:
        demo_res = client.post("/api/auth/demo-login", json={"role": "SUPER_ADMIN"})
        assert demo_res.status_code == 403

        wipe_res = client.post(
            "/api/settings/clear-sample-data",
            headers=headers,
            json={"confirmationPhrase": "CLEAR SAMPLE DATA"},
        )
        assert wipe_res.status_code == 403

        wh_res = client.post("/api/webhooks/payout-status", json={"payoutId": "pout_1", "status": "PROCESSED"})
        assert wh_res.status_code == 401
    finally:
        monkeypatch.setenv("ENVIRONMENT", "development")
        reload_settings()


def test_auth_rate_limiting_password_reset_2fa_and_sessions():
    admin_headers = _login_as("SUPER_ADMIN")
    tag = uuid.uuid4().hex[:8]
    email = f"sec.{tag}@kestrelhr.io"

    # 1. Provision user with auto-generated temp password
    create_u = client.post(
        "/api/users",
        headers=admin_headers,
        json={"displayName": f"Security User {tag}", "email": email, "role": "EMPLOYEE"},
    )
    assert create_u.status_code == 201, create_u.text
    u_data = create_u.json()
    uid = u_data["user"]["userId"]
    temp_pw = u_data["devTemporaryPassword"]
    assert u_data["user"]["mustChangePassword"] is True

    try:
        # 2. Trigger brute-force lockout (5 bad logins -> 6th returns 429)
        for _ in range(5):
            bad = client.post("/api/auth/login", json={"email": email, "password": "WrongPassword99"})
            assert bad.status_code == 401
        locked = client.post("/api/auth/login", json={"email": email, "password": temp_pw})
        assert locked.status_code == 429

        # 3. Password reset flow clears lockout and updates password
        fp = client.post("/api/auth/forgot-password", json={"email": email})
        assert fp.status_code == 200
        reset_tok = fp.json()["devResetToken"]
        assert reset_tok

        new_pw = "KestrelNew@2026"
        rp = client.post("/api/auth/reset-password", json={"token": reset_tok, "newPassword": new_pw})
        assert rp.status_code == 200

        # Replay of used token must fail
        rp_again = client.post("/api/auth/reset-password", json={"token": reset_tok, "newPassword": new_pw})
        assert rp_again.status_code == 400

        # Login with reset password
        login_res = client.post("/api/auth/login", json={"email": email, "password": new_pw})
        assert login_res.status_code == 200, login_res.text
        u_headers = {"Authorization": f"Bearer {login_res.json()['token']}"}

        # 4. Change password
        pw2 = "KestrelUpdated@2026"
        cp = client.post(
            "/api/auth/change-password",
            headers=u_headers,
            json={"currentPassword": new_pw, "newPassword": pw2},
        )
        assert cp.status_code == 200

        # 5. Setup & enable TOTP 2FA
        setup = client.post("/api/auth/2fa/setup", headers=u_headers)
        assert setup.status_code == 200
        secret = setup.json()["secret"]
        assert "otpauth://" in setup.json()["provisioningUri"]

        code = pyotp.TOTP(secret).now()
        enable = client.post("/api/auth/2fa/enable", headers=u_headers, json={"code": code})
        assert enable.status_code == 200 and enable.json()["enabled"] is True

        # Login without TOTP must fail (401); login with valid TOTP succeeds (200)
        no_totp = client.post("/api/auth/login", json={"email": email, "password": pw2})
        assert no_totp.status_code == 401
        with_totp = client.post(
            "/api/auth/login",
            json={"email": email, "password": pw2, "totpCode": pyotp.TOTP(secret).now()},
        )
        assert with_totp.status_code == 200, with_totp.text

        # 6. List and revoke other sessions
        sess_list = client.get("/api/auth/sessions", headers=u_headers)
        assert sess_list.status_code == 200 and len(sess_list.json()) >= 2

        rev = client.delete("/api/auth/sessions", headers=u_headers)
        assert rev.status_code == 200 and rev.json()["revokedSessions"] >= 1

        # Disable 2FA
        dis = client.post("/api/auth/2fa/disable", headers=u_headers, json={"code": pyotp.TOTP(secret).now()})
        assert dis.status_code == 200 and dis.json()["enabled"] is False
    finally:
        with get_db_cursor(dictionary=False) as (_, cursor):
            cursor.execute("DELETE FROM login_attempts WHERE identifier = %s", (email,))
            cursor.execute("DELETE FROM users WHERE user_id = %s", (uid,))


def test_departments_crud_and_soft_delete():
    headers = _login_as("SUPER_ADMIN")
    tag = uuid.uuid4().hex[:5].upper()
    code = f"D{tag}"

    created = client.post(
        "/api/departments",
        headers=headers,
        json={"code": code, "name": f"Platform Ops {tag}", "costCenter": f"CC-{tag}"},
    )
    assert created.status_code == 201, created.text
    dept_id = created.json()["id"]

    try:
        patched = client.patch(
            f"/api/departments/{dept_id}",
            headers=headers,
            json={"name": f"Platform SRE {tag}"},
        )
        assert patched.status_code == 200
        assert patched.json()["name"] == f"Platform SRE {tag}"

        deleted = client.delete(f"/api/departments/{dept_id}", headers=headers)
        assert deleted.status_code == 200 and deleted.json()["deleted"] is True

        depts = client.get("/api/departments", headers=headers).json()
        assert all(d["id"] != dept_id for d in depts)
    finally:
        with get_db_cursor(dictionary=False) as (_, cursor):
            cursor.execute("DELETE FROM departments WHERE id = %s", (dept_id,))


def test_sql_injection_safety_in_employee_search():
    headers = _login_as("SUPER_ADMIN")
    payload = "' OR 1=1; DROP TABLE employees; --"
    res = client.get("/api/employees", params={"search": payload}, headers=headers)
    assert res.status_code == 200
    assert res.json()["total"] == 0

    cnt = fetch_one("SELECT COUNT(*) AS cnt FROM employees")
    assert cnt is not None and int(cnt["cnt"]) >= 10


def test_employee_lifecycle_vault_leaves_rbac_and_offboarding():
    headers = _login_as("SUPER_ADMIN")
    tag = uuid.uuid4().hex[:8]
    email = f"pytest.{tag}@kestrelhr.io"

    # 1. Create employee
    create_res = client.post(
        "/api/employees",
        headers=headers,
        json={
            "firstName": "Aanya",
            "lastName": f"Verma-{tag}",
            "email": email,
            "phone": "+91-98765-43210",
            "dob": "1994-05-12",
            "gender": "FEMALE",
            "designation": "Staff QA Engineer",
            "departmentId": 1,
            "companyLevel": "L4",
            "reportingManagerId": 1,
            "dateOfJoining": "2020-01-10",
            "employmentStatus": "ACTIVE",
            "rbacRole": "EMPLOYEE",
        },
    )
    assert create_res.status_code == 201, create_res.text
    created = create_res.json()
    emp_id = created["id"]
    linked_uid = None

    try:
        # Provision linked user account for RBAC sync + offboarding revocation tests
        u_res = client.post(
            "/api/users",
            headers=headers,
            json={
                "displayName": f"Aanya Verma-{tag}",
                "email": email,
                "role": "EMPLOYEE",
                "employeeId": emp_id,
                "password": "UserPass@2026",
            },
        )
        assert u_res.status_code == 201, u_res.text
        linked_uid = u_res.json()["user"]["userId"]

        # 2. Verify RBAC sync: updating employees.rbac_role syncs users.role
        rbac_res = client.patch(f"/api/rbac/{emp_id}", headers=headers, json={"rbacRole": "HR_MANAGER"})
        assert rbac_res.status_code == 200
        u_row = fetch_one("SELECT role FROM users WHERE user_id = %s", (linked_uid,))
        assert u_row["role"] == "HR_MANAGER"

        # Log in as the linked user so we have an active Bearer token
        emp_login = client.post("/api/auth/login", json={"email": email, "password": "UserPass@2026"})
        assert emp_login.status_code == 200
        emp_headers = {"Authorization": f"Bearer {emp_login.json()['token']}"}
        assert client.get("/api/auth/me", headers=emp_headers).status_code == 200

        # 3. Persistent MySQL Vault Sessions check
        vf_row = fetch_one("SELECT * FROM document_vault_folders WHERE employee_id = %s", (emp_id,))
        assert vf_row is not None
        assert client.post(f"/api/vault/folders/{vf_row['id']}/unlock", headers=headers, json={"password": "00000000"}).status_code == 401
        unlock_res = client.post(f"/api/vault/folders/{vf_row['id']}/unlock", headers=headers, json={"password": "12051994"})
        assert unlock_res.status_code == 200
        v_token = unlock_res.json()["unlockToken"]
        vs_row = fetch_one("SELECT COUNT(*) AS cnt FROM vault_sessions WHERE folder_id = %s", (vf_row["id"],))
        assert int(vs_row["cnt"]) >= 1
        lock_res = client.post(
            f"/api/vault/folders/{vf_row['id']}/lock",
            headers={**headers, "x-vault-token": v_token},
        )
        assert lock_res.status_code == 200

        # 4. Attendance + Weekend-aware Leave + Overlap Detection + Cancel & Refund
        att_res = client.post(
            "/api/attendance",
            headers=headers,
            json={
                "employeeId": emp_id,
                "attendanceDate": "2026-12-07",
                "checkIn": "09:00",
                "checkOut": "17:30",
                "workMode": "HYBRID",
            },
        )
        assert att_res.status_code == 201 and att_res.json()["totalHours"] == 8.5

        # 2026-12-21 (Mon) to 2026-12-22 (Tue) -> 2 working days
        leave_res = client.post(
            "/api/leaves/requests",
            headers=headers,
            json={
                "employeeId": emp_id,
                "leaveType": "CASUAL",
                "startDate": "2026-12-21",
                "endDate": "2026-12-22",
                "reason": "Family event",
            },
        )
        assert leave_res.status_code == 201, leave_res.text
        leave_id = leave_res.json()["id"]
        assert float(leave_res.json()["daysCount"]) == 2.0

        # Overlapping request must be rejected with 409
        overlap_res = client.post(
            "/api/leaves/requests",
            headers=headers,
            json={
                "employeeId": emp_id,
                "leaveType": "CASUAL",
                "startDate": "2026-12-22",
                "endDate": "2026-12-23",
                "reason": "Overlap check",
            },
        )
        assert overlap_res.status_code == 409

        # Approve -> balance drops from 12 to 10
        assert client.patch(f"/api/leaves/requests/{leave_id}", headers=headers, json={"status": "APPROVED"}).status_code == 200
        bal_after = fetch_one("SELECT casual_leave FROM leave_balances WHERE employee_id = %s", (emp_id,))
        assert float(bal_after["casual_leave"]) == 10.0

        # Cancel approved leave -> balance atomically refunded back to 12
        cancel_res = client.post(
            f"/api/leaves/requests/{leave_id}/cancel",
            headers=headers,
            json={"reason": "Trip postponed"},
        )
        assert cancel_res.status_code == 200 and float(cancel_res.json()["refundedDays"]) == 2.0
        bal_refunded = fetch_one("SELECT casual_leave FROM leave_balances WHERE employee_id = %s", (emp_id,))
        assert float(bal_refunded["casual_leave"]) == 12.0

        # 5. Offboarding: F&F preview, Relieving Letter PDF, ACID completion & session revocation
        off_res = client.post(
            "/api/offboarding",
            headers=headers,
            json={
                "employeeId": emp_id,
                "exitType": "RESIGNATION",
                "resignationDate": "2026-12-07",
                "lastWorkingDay": "2026-12-31",
                "exitReason": "Automated ACID test exit",
            },
        )
        assert off_res.status_code == 201
        off_id = off_res.json()["id"]

        fnf = client.get(f"/api/offboarding/{off_id}/fnf-preview", headers=headers)
        assert fnf.status_code == 200
        assert fnf.json()["gratuityEligible"] is True

        rel_pdf = client.get(f"/api/offboarding/{off_id}/relieving-letter.pdf", headers=headers)
        assert rel_pdf.status_code == 200
        assert rel_pdf.content.startswith(b"%PDF")

        # Cannot complete before clearances
        assert client.post(f"/api/offboarding/{off_id}/complete", headers=headers).status_code == 400

        assert client.patch(
            f"/api/offboarding/{off_id}/clearance",
            headers=headers,
            json={"itClearance": True, "financeClearance": True, "adminClearance": True},
        ).status_code == 200

        done = client.post(f"/api/offboarding/{off_id}/complete", headers=headers)
        assert done.status_code == 200
        assert done.json()["completed"] is True
        assert done.json()["usersDeactivated"] == 1

        # Former employee's Bearer token is IMMEDIATELY invalid (401)!
        assert client.get("/api/auth/me", headers=emp_headers).status_code == 401
    finally:
        with get_db_cursor(dictionary=False) as (_, cursor):
            if linked_uid:
                cursor.execute("DELETE FROM users WHERE user_id = %s", (linked_uid,))
            cursor.execute("DELETE FROM employees WHERE id = %s", (emp_id,))


def test_enterprise_payroll_lop_reimbursements_maker_checker_tax_and_pdfs():
    headers = _login_as("SUPER_ADMIN")
    tag = uuid.uuid4().hex[:8]
    email = f"pay.{tag}@kestrelhr.io"
    test_month = 2
    test_year = 2029  # Isolated future period so seeded payslips aren't touched

    create_res = client.post(
        "/api/employees",
        headers=headers,
        json={
            "firstName": "Rohan",
            "lastName": f"Mehta-{tag}",
            "email": email,
            "phone": "+91-99887-76655",
            "dob": "1992-08-15",
            "gender": "MALE",
            "designation": "Backend Engineer",
            "departmentId": 1,
            "companyLevel": "L3",
            "reportingManagerId": 1,
            "dateOfJoining": "2026-01-01",
            "employmentStatus": "ACTIVE",
            "rbacRole": "EMPLOYEE",
        },
    )
    assert create_res.status_code == 201
    emp_id = create_res.json()["id"]

    try:
        # 1. Penny Drop + Salary Structure
        penny = client.post(
            "/api/payroll/verify-bank",
            headers=headers,
            json={
                "employeeId": emp_id,
                "accountHolderName": "Rohan Mehta",
                "bankName": "HDFC Bank",
                "accountNumber": "50100998877665",
                "ifscCode": "HDFC0001234",
            },
        ).json()
        assert penny["bankVerificationStatus"] == "PENNY_DROP_VERIFIED"

        sal_res = client.post(
            "/api/payroll/structures",
            headers=headers,
            json={
                "employeeId": emp_id,
                "baseSalary": 100000,
                "hra": 40000,
                "specialAllowances": 10000,
                "pfDeduction": 12000,
                "taxDeduction": 10000,
                "accountHolderName": "Rohan Mehta",
                "bankName": "HDFC Bank",
                "accountNumber": "50100998877665",
                "ifscRoutingCode": "HDFC0001234",
                "taxPanSsn": "ABCDE1234F",
                "uanNumber": "101234567890",
                "verificationProof": penny["verificationProof"],
            },
        )
        assert sal_res.status_code == 201

        # 2. Log 2 ABSENT days in 2029-02 (28-day month) for LOP proration
        for day in ("2029-02-05", "2029-02-06"):
            assert client.post(
                "/api/attendance",
                headers=headers,
                json={"employeeId": emp_id, "attendanceDate": day, "workMode": "ONSITE", "status": "ABSENT"},
            ).status_code == 201

        # 3. Create & approve a reimbursement claim (₹3,500)
        reimb = client.post(
            "/api/payroll/reimbursements",
            headers=headers,
            json={
                "employeeId": emp_id,
                "category": "INTERNET",
                "amount": 3500,
                "claimDate": "2029-02-10",
                "description": "Broadband bill",
            },
        )
        assert reimb.status_code == 201
        claim_id = reimb.json()["id"]
        assert client.patch(f"/api/payroll/reimbursements/{claim_id}", headers=headers, json={"status": "APPROVED"}).status_code == 200

        # 4. Submit Tax Declaration (OLD regime) + Form 16 PDF
        td_res = client.put(
            "/api/payroll/tax-declarations",
            headers=headers,
            json={
                "employeeId": emp_id,
                "fiscalYear": "2028-29",
                "taxRegime": "OLD",
                "section80c": 150000,
                "section80d": 25000,
                "hraExemption": 120000,
            },
        )
        assert td_res.status_code == 200
        assert td_res.json()["taxEstimate"]["monthlyTds"] > 0

        f16 = client.get(f"/api/payroll/form16/{emp_id}/pdf", params={"fiscalYear": "2028-29"}, headers=headers)
        assert f16.status_code == 200 and f16.content.startswith(b"%PDF")

        # 5. Run Payroll with Maker-Checker requireApproval=True
        run_res = client.post(
            "/api/payroll/run",
            headers=headers,
            json={"month": test_month, "year": test_year, "requireApproval": True},
        )
        assert run_res.status_code == 201, run_res.text
        assert run_res.json()["approvalStatus"] == "PENDING_APPROVAL"
        assert run_res.json()["reimbursementsFolded"] >= 1

        # Fetch generated payslip for this employee
        ps_list = client.get(
            "/api/payroll/payslips",
            params={"month": test_month, "year": test_year},
            headers=headers,
        ).json()
        my_ps = next(p for p in ps_list if p["employeeId"] == emp_id)
        ps_id = my_ps["id"]
        assert float(my_ps["lopDays"]) == 2.0
        assert float(my_ps["reimbursementAmount"]) == 3500.0
        assert my_ps["approvalStatus"] == "PENDING_APPROVAL"

        # 6. Disbursement MUST skip unapproved payslip!
        blocked_disb = client.post(
            "/api/payroll/disburse-gateway",
            headers=headers,
            json={"month": test_month, "year": test_year, "payoutMode": "IMPS", "payslipIds": [ps_id]},
        )
        assert blocked_disb.status_code == 200
        assert blocked_disb.json()["disbursedCount"] == 0
        assert blocked_disb.json()["skippedUnapprovedCount"] == 1

        # 7. Maker-Checker Approve -> Disburse -> Reimbursement auto-marked PAID
        app_res = client.post(
            "/api/payroll/payslips/approve",
            headers=headers,
            json={"month": test_month, "year": test_year, "payslipIds": [ps_id], "decision": "APPROVED"},
        )
        assert app_res.status_code == 200 and app_res.json()["updatedCount"] == 1

        disb_res = client.post(
            "/api/payroll/disburse-gateway",
            headers=headers,
            json={"month": test_month, "year": test_year, "payoutMode": "IMPS", "payslipIds": [ps_id]},
        )
        assert disb_res.status_code == 200 and disb_res.json()["disbursedCount"] == 1

        claim_after = fetch_one("SELECT status FROM reimbursement_claims WHERE id = %s", (claim_id,))
        assert claim_after["status"] == "PAID"

        # 8. Official Payslip PDF, EPF ECR .txt, ESIC .csv & opt-in pagination
        ps_pdf = client.get(f"/api/payroll/payslips/{ps_id}/pdf", headers=headers)
        assert ps_pdf.status_code == 200 and ps_pdf.content.startswith(b"%PDF")

        ecr = client.get("/api/payroll/export-epf-ecr", params={"month": test_month, "year": test_year}, headers=headers)
        assert ecr.status_code == 200 and "#~#" in ecr.text

        esic = client.get("/api/payroll/export-esic-csv", params={"month": test_month, "year": test_year}, headers=headers)
        assert esic.status_code == 200 and "Employee Code,Employee Name" in esic.text

        paged = client.get(
            "/api/payroll/payslips",
            params={"month": test_month, "year": test_year, "paginated": "true", "page": 1, "pageSize": 5},
            headers=headers,
        )
        assert paged.status_code == 200
        assert "items" in paged.json() and paged.json()["total"] >= 1
    finally:
        with get_db_cursor(dictionary=False) as (_, cursor):
            cursor.execute("DELETE FROM payslips WHERE month = %s AND year = %s", (test_month, test_year))
            cursor.execute("DELETE FROM employees WHERE id = %s", (emp_id,))


def test_offer_pdf_send_and_background_maintenance_jobs():
    headers = _login_as("SUPER_ADMIN")
    tag = uuid.uuid4().hex[:6]

    offer_res = client.post(
        "/api/offers",
        headers=headers,
        json={
            "candidateName": f"Candidate {tag}",
            "candidateEmail": f"cand.{tag}@example.com",
            "phone": "+91-90000-11111",
            "designation": "Product Designer",
            "departmentId": 1,
            "companyLevel": "L3",
            "proposedCtcBase": 1200000,
            "hraAllowance": 480000,
            "joiningDate": "2027-01-15",
            "offerExpiryDate": "2027-01-05",
            "offerStatus": "DRAFT",
        },
    )
    assert offer_res.status_code == 201
    offer_pk = offer_res.json()["id"]

    try:
        pdf_res = client.get(f"/api/offers/{offer_pk}/pdf", headers=headers)
        assert pdf_res.status_code == 200 and pdf_res.content.startswith(b"%PDF")

        send_res = client.post(f"/api/offers/{offer_pk}/send", headers=headers)
        assert send_res.status_code == 200 and send_res.json()["sent"] is True

        maint_res = client.post(
            "/api/jobs/maintenance",
            headers=headers,
            json={"runPruneSessions": True, "runExpireOffers": True, "runMonthlyLeaveAccrual": False},
        )
        assert maint_res.status_code == 200
        assert maint_res.json()["processed"] >= 2

        jobs_res = client.get("/api/jobs", headers=headers)
        assert jobs_res.status_code == 200 and len(jobs_res.json()) >= 2
    finally:
        with get_db_cursor(dictionary=False) as (_, cursor):
            cursor.execute("DELETE FROM offer_letters WHERE id = %s", (offer_pk,))

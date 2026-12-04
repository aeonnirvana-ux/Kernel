-- =============================================================================
-- Kestrel HR — Enterprise HRIS Normalized 3NF Relational Database Schema
-- Dialect: SQLite 3 (Strict Foreign Keys + CHECK ENUM Constraints)
-- PostgreSQL Migration Note: Replace INTEGER PRIMARY KEY AUTOINCREMENT with
-- SERIAL PRIMARY KEY and TEXT CHECK(...) with CREATE TYPE ... AS ENUM (...).
-- =============================================================================

PRAGMA foreign_keys = ON;

-- 1. Departments (3NF lookup entity)
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE,
  cost_center TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. Employees (Core entity with self-referencing reporting_manager_id FK)
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_code TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL,
  dob TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('MALE', 'FEMALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY')),
  designation TEXT NOT NULL,
  department_id INTEGER NOT NULL,
  company_level TEXT NOT NULL CHECK (company_level IN ('L1', 'L2', 'L3', 'L4', 'L5', 'L6')),
  reporting_manager_id INTEGER,
  date_of_joining TEXT NOT NULL,
  employment_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (employment_status IN ('ACTIVE', 'ON_NOTICE', 'EXITED')),
  rbac_role TEXT NOT NULL DEFAULT 'EMPLOYEE' CHECK (rbac_role IN ('ADMIN', 'HR_MANAGER', 'TEAM_LEAD', 'EMPLOYEE')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_employees_department
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE RESTRICT,
  CONSTRAINT fk_employees_manager
    FOREIGN KEY (reporting_manager_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_employees_department_id ON employees(department_id);
CREATE INDEX IF NOT EXISTS idx_employees_status ON employees(employment_status);
CREATE INDEX IF NOT EXISTS idx_employees_manager_id ON employees(reporting_manager_id);
CREATE INDEX IF NOT EXISTS idx_employees_code ON employees(employee_code);

-- 3. Employee Documents (Onboarding compliance & verification metadata + uploaded files)
CREATE TABLE IF NOT EXISTS employee_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN (
    'BIRTH_CERTIFICATE',
    'GOVERNMENT_ID',
    'TAX_ID',
    'EDUCATIONAL_CERTIFICATE',
    'EXPERIENCE_LETTER',
    'OFFER_LETTER'
  )),
  document_name TEXT NOT NULL,
  file_url TEXT NOT NULL,
  stored_filename TEXT,
  mime_type TEXT,
  file_size INTEGER,
  verification_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (verification_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  verified_by INTEGER,
  remarks TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_documents_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_documents_verifier
    FOREIGN KEY (verified_by) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_employee_documents_employee_id ON employee_documents(employee_id);
CREATE INDEX IF NOT EXISTS idx_employee_documents_status ON employee_documents(verification_status);

-- 4. Attendance Logs (Daily check-in/out & work mode tracking)
CREATE TABLE IF NOT EXISTS attendance_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  attendance_date TEXT NOT NULL,
  check_in TEXT,
  check_out TEXT,
  work_mode TEXT NOT NULL CHECK (work_mode IN ('ONSITE', 'REMOTE', 'HYBRID')),
  total_hours REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT', 'HALF_DAY', 'LATE')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_attendance_employee_date UNIQUE (employee_id, attendance_date),
  CONSTRAINT fk_attendance_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attendance_employee_id ON attendance_logs(employee_id);
CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_logs(attendance_date);
CREATE INDEX IF NOT EXISTS idx_attendance_status ON attendance_logs(status);

-- 5. Leave Balances (Per-employee leave ledger)
CREATE TABLE IF NOT EXISTS leave_balances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL UNIQUE,
  sick_leave REAL NOT NULL DEFAULT 12 CHECK (sick_leave >= 0),
  casual_leave REAL NOT NULL DEFAULT 10 CHECK (casual_leave >= 0),
  earned_leave REAL NOT NULL DEFAULT 18 CHECK (earned_leave >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_leave_balances_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_leave_balances_employee_id ON leave_balances(employee_id);

-- 6. Leave Requests (Approval workflow queue)
CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  leave_type TEXT NOT NULL CHECK (leave_type IN ('SICK', 'CASUAL', 'EARNED')),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  days_count REAL NOT NULL CHECK (days_count > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by INTEGER,
  manager_remarks TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_leave_requests_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_leave_requests_reviewer
    FOREIGN KEY (reviewed_by) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_leave_requests_employee_id ON leave_requests(employee_id);
CREATE INDEX IF NOT EXISTS idx_leave_requests_status ON leave_requests(status);

-- 7. Salary Structures (Compensation & encrypted/masked banking records + payout gateway metadata)
CREATE TABLE IF NOT EXISTS salary_structures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL UNIQUE,
  base_salary REAL NOT NULL CHECK (base_salary >= 0),
  hra REAL NOT NULL DEFAULT 0 CHECK (hra >= 0),
  special_allowances REAL NOT NULL DEFAULT 0 CHECK (special_allowances >= 0),
  pf_deduction REAL NOT NULL DEFAULT 0 CHECK (pf_deduction >= 0),
  tax_deduction REAL NOT NULL DEFAULT 0 CHECK (tax_deduction >= 0),
  net_payable REAL NOT NULL CHECK (net_payable >= 0),
  account_holder_name TEXT,
  bank_name TEXT NOT NULL,
  account_number_encrypted TEXT NOT NULL,
  account_number_masked TEXT NOT NULL,
  ifsc_routing_code TEXT NOT NULL,
  ifsc_code TEXT,
  tax_pan_ssn_encrypted TEXT NOT NULL,
  tax_pan_ssn_masked TEXT NOT NULL,
  pan_number TEXT,
  uan_number TEXT,
  gateway_contact_id TEXT,
  gateway_fund_account_id TEXT,
  bank_verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (bank_verification_status IN ('UNVERIFIED', 'PENNY_DROP_VERIFIED', 'FAILED')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_salary_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_salary_employee_id ON salary_structures(employee_id);
CREATE INDEX IF NOT EXISTS idx_salary_bank_verification ON salary_structures(bank_verification_status);

-- 8. Payslips (Monthly batch payroll ledger + payout disbursement & UTR tracking)
CREATE TABLE IF NOT EXISTS payslips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  year INTEGER NOT NULL CHECK (year >= 2000),
  gross_earnings REAL NOT NULL,
  total_deductions REAL NOT NULL,
  net_payable REAL NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (payment_status IN ('DRAFT', 'PROCESSED', 'PAID')),
  paid_at TEXT,
  account_holder_name TEXT,
  bank_name TEXT,
  account_number_masked TEXT,
  ifsc_routing_code TEXT,
  pan_number TEXT,
  uan_number TEXT,
  payout_mode TEXT NOT NULL DEFAULT 'IMPS' CHECK (payout_mode IN ('IMPS', 'NEFT', 'RTGS')),
  gateway_payout_id TEXT UNIQUE,
  utr_number TEXT,
  disbursement_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (disbursement_status IN ('PENDING', 'PROCESSING', 'PROCESSED', 'REVERSED')),
  disbursed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_payslip_employee_period UNIQUE (employee_id, month, year),
  CONSTRAINT fk_payslips_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_payslips_employee_id ON payslips(employee_id);
CREATE INDEX IF NOT EXISTS idx_payslips_status ON payslips(payment_status);
CREATE INDEX IF NOT EXISTS idx_payslips_period ON payslips(year, month);
CREATE INDEX IF NOT EXISTS idx_payslips_disbursement_status ON payslips(disbursement_status);
CREATE INDEX IF NOT EXISTS idx_payslips_gateway_payout_id ON payslips(gateway_payout_id);

-- 9. Reimbursement Claims
CREATE TABLE IF NOT EXISTS reimbursement_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('TRAVEL', 'EQUIPMENT', 'MEALS', 'LEARNING', 'INTERNET', 'OTHER')),
  amount REAL NOT NULL CHECK (amount > 0),
  claim_date TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_reimbursements_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reimbursements_employee_id ON reimbursement_claims(employee_id);
CREATE INDEX IF NOT EXISTS idx_reimbursements_status ON reimbursement_claims(status);

-- 10. Company Assets (Hardware inventory & assignment)
CREATE TABLE IF NOT EXISTS company_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_tag TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('LAPTOP', 'MONITOR', 'ID_CARD', 'PHONE', 'ACCESSORY')),
  model_name TEXT NOT NULL,
  serial_number TEXT NOT NULL UNIQUE,
  assigned_to_employee_id INTEGER,
  assigned_date TEXT,
  condition_status TEXT NOT NULL DEFAULT 'EXCELLENT' CHECK (condition_status IN ('EXCELLENT', 'GOOD', 'FAIR', 'NEEDS_REPAIR', 'RETIRED')),
  allocation_status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (allocation_status IN ('ASSIGNED', 'AVAILABLE', 'RETURNED', 'MAINTENANCE')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_assets_employee
    FOREIGN KEY (assigned_to_employee_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_assigned_employee ON company_assets(assigned_to_employee_id);
CREATE INDEX IF NOT EXISTS idx_assets_status ON company_assets(allocation_status);

-- 11. Software Licenses (SaaS license tracking)
CREATE TABLE IF NOT EXISTS software_licenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  software_name TEXT NOT NULL,
  vendor TEXT NOT NULL,
  license_key_masked TEXT NOT NULL,
  monthly_cost REAL NOT NULL DEFAULT 0 CHECK (monthly_cost >= 0),
  assigned_to_employee_id INTEGER,
  status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('ACTIVE', 'REVOKED', 'AVAILABLE')),
  assigned_date TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_licenses_employee
    FOREIGN KEY (assigned_to_employee_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_licenses_employee_id ON software_licenses(assigned_to_employee_id);
CREATE INDEX IF NOT EXISTS idx_licenses_status ON software_licenses(status);

-- 12. Performance Reviews (Appraisal cycles)
CREATE TABLE IF NOT EXISTS performance_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  reviewer_id INTEGER NOT NULL,
  cycle_name TEXT NOT NULL,
  cycle_type TEXT NOT NULL CHECK (cycle_type IN ('QUARTERLY', 'ANNUAL')),
  kpi_score REAL NOT NULL CHECK (kpi_score >= 1.0 AND kpi_score <= 5.0),
  self_review_notes TEXT NOT NULL,
  manager_feedback TEXT NOT NULL,
  promotion_recommended INTEGER NOT NULL DEFAULT 0 CHECK (promotion_recommended IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('DRAFT', 'SUBMITTED', 'FINALIZED')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_reviews_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_reviewer
    FOREIGN KEY (reviewer_id) REFERENCES employees(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_reviews_employee_id ON performance_reviews(employee_id);
CREATE INDEX IF NOT EXISTS idx_reviews_reviewer_id ON performance_reviews(reviewer_id);

-- 13. KPIs (Individual key performance indicators linked to reviews)
CREATE TABLE IF NOT EXISTS kpis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  target_metric TEXT NOT NULL,
  achieved_metric TEXT NOT NULL,
  weight_pct INTEGER NOT NULL CHECK (weight_pct > 0 AND weight_pct <= 100),
  score REAL NOT NULL CHECK (score >= 1.0 AND score <= 5.0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_kpis_review
    FOREIGN KEY (review_id) REFERENCES performance_reviews(id) ON DELETE CASCADE,
  CONSTRAINT fk_kpis_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_kpis_review_id ON kpis(review_id);
CREATE INDEX IF NOT EXISTS idx_kpis_employee_id ON kpis(employee_id);

-- 14. Offboarding Records (Exit workflow & multi-department clearance)
CREATE TABLE IF NOT EXISTS offboarding_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL UNIQUE,
  exit_type TEXT NOT NULL CHECK (exit_type IN ('RESIGNATION', 'TERMINATION', 'RETIREMENT')),
  resignation_date TEXT NOT NULL,
  last_working_day TEXT NOT NULL,
  exit_reason TEXT NOT NULL,
  it_clearance INTEGER NOT NULL DEFAULT 0 CHECK (it_clearance IN (0, 1)),
  finance_clearance INTEGER NOT NULL DEFAULT 0 CHECK (finance_clearance IN (0, 1)),
  admin_clearance INTEGER NOT NULL DEFAULT 0 CHECK (admin_clearance IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_offboarding_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_offboarding_employee_id ON offboarding_records(employee_id);
CREATE INDEX IF NOT EXISTS idx_offboarding_status ON offboarding_records(status);

-- 15. Offer Letters (Pre-joining applicant pipeline & branded offer generator)
CREATE TABLE IF NOT EXISTS offer_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL UNIQUE,
  candidate_name TEXT NOT NULL,
  candidate_email TEXT NOT NULL,
  phone TEXT NOT NULL,
  designation TEXT NOT NULL,
  department_id INTEGER NOT NULL,
  company_level TEXT NOT NULL CHECK (company_level IN ('L1', 'L2', 'L3', 'L4', 'L5', 'L6')),
  reporting_manager_id INTEGER,
  proposed_ctc_base REAL NOT NULL CHECK (proposed_ctc_base >= 0),
  hra_allowance REAL NOT NULL DEFAULT 0 CHECK (hra_allowance >= 0),
  joining_date TEXT NOT NULL,
  offer_expiry_date TEXT NOT NULL,
  offer_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (offer_status IN ('DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED_TO_EMPLOYEE')),
  converted_employee_id INTEGER,
  generated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_offer_department
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE RESTRICT,
  CONSTRAINT fk_offer_manager
    FOREIGN KEY (reporting_manager_id) REFERENCES employees(id) ON DELETE SET NULL,
  CONSTRAINT fk_offer_converted_employee
    FOREIGN KEY (converted_employee_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_offer_letters_status ON offer_letters(offer_status);
CREATE INDEX IF NOT EXISTS idx_offer_letters_department_id ON offer_letters(department_id);
CREATE INDEX IF NOT EXISTS idx_offer_letters_manager_id ON offer_letters(reporting_manager_id);

-- 16. Leadership Roles & Designated Reviewer Assignments (Tab 8)
CREATE TABLE IF NOT EXISTS leadership_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL UNIQUE,
  department_head INTEGER NOT NULL DEFAULT 0 CHECK (department_head IN (0, 1)),
  reporting_manager INTEGER NOT NULL DEFAULT 0 CHECK (reporting_manager IN (0, 1)),
  performance_reviewer INTEGER NOT NULL DEFAULT 0 CHECK (performance_reviewer IN (0, 1)),
  assigned_reviewer_id INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_leadership_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_leadership_reviewer
    FOREIGN KEY (assigned_reviewer_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_leadership_employee_id ON leadership_roles(employee_id);
CREATE INDEX IF NOT EXISTS idx_leadership_reviewer_id ON leadership_roles(assigned_reviewer_id);

-- 17. Document Vault Folders (Tab 9: DOB-protected employee folders + access audit)
CREATE TABLE IF NOT EXISTS document_vault_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id TEXT NOT NULL UNIQUE,
  employee_id INTEGER NOT NULL UNIQUE,
  encryption_hash TEXT NOT NULL,
  is_locked INTEGER NOT NULL DEFAULT 1 CHECK (is_locked IN (0, 1)),
  last_accessed_by TEXT,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_vault_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_vault_folders_employee_id ON document_vault_folders(employee_id);

-- 18. Users & Authentication Accounts (RBAC)
CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER,
  display_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER', 'EMPLOYEE')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_login TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_users_employee
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_users_employee_id ON users(employee_id);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 19. Active Sessions (stores SHA-256 digest of Bearer token)
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_sessions_user
    FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

-- 20. Document Binary Blobs Storage (SQL Blob adapter, S3/Supabase-ready interface)
CREATE TABLE IF NOT EXISTS document_blobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL UNIQUE,
  storage_provider TEXT NOT NULL DEFAULT 'SQL_BLOB',
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size >= 0),
  content_base64 TEXT NOT NULL,
  sha256_checksum TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_document_blobs_doc
    FOREIGN KEY (document_id) REFERENCES employee_documents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_document_blobs_document_id ON document_blobs(document_id);

-- 21. Company Branding & Legal Entity Profile (Tab 10)
CREATE TABLE IF NOT EXISTS company_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_name TEXT NOT NULL,
  legal_entity_name TEXT NOT NULL,
  registered_address TEXT NOT NULL,
  gstin TEXT NOT NULL,
  tan_number TEXT NOT NULL,
  pf_establishment_code TEXT NOT NULL,
  brand_accent_color TEXT NOT NULL DEFAULT '#1d4ed8',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 22. Leave Policies & Indian Statutory Payroll Configurations (Tab 10)
CREATE TABLE IF NOT EXISTS policy_configurations (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  casual_leave_quota INTEGER NOT NULL DEFAULT 12 CHECK (casual_leave_quota >= 0),
  sick_leave_quota INTEGER NOT NULL DEFAULT 12 CHECK (sick_leave_quota >= 0),
  earned_leave_quota INTEGER NOT NULL DEFAULT 18 CHECK (earned_leave_quota >= 0),
  epf_employee_pct REAL NOT NULL DEFAULT 12 CHECK (epf_employee_pct >= 0 AND epf_employee_pct <= 25),
  epf_employer_pct REAL NOT NULL DEFAULT 12 CHECK (epf_employer_pct >= 0 AND epf_employer_pct <= 25),
  esi_enabled INTEGER NOT NULL DEFAULT 1 CHECK (esi_enabled IN (0, 1)),
  esi_wage_threshold REAL NOT NULL DEFAULT 21000 CHECK (esi_wage_threshold >= 0),
  esi_employee_pct REAL NOT NULL DEFAULT 0.75,
  esi_employer_pct REAL NOT NULL DEFAULT 3.25,
  professional_tax_enabled INTEGER NOT NULL DEFAULT 1 CHECK (professional_tax_enabled IN (0, 1)),
  professional_tax_monthly REAL NOT NULL DEFAULT 200 CHECK (professional_tax_monthly >= 0),
  holidays_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 23. Immutable Security & Compliance Audit Logs (Tab 10)
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  module TEXT NOT NULL,
  action_type TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  change_summary TEXT NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '127.0.0.1',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_module ON audit_logs(module);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);


-- =============================================================================
-- SEED DATA: 6 Departments, 10 Sample Employees, Offer Letters, Leadership & Vault
-- =============================================================================

INSERT OR IGNORE INTO departments (id, code, name, cost_center) VALUES
  (1, 'ENG', 'Engineering', 'CC-100'),
  (2, 'PRD', 'Product', 'CC-200'),
  (3, 'DES', 'Design', 'CC-300'),
  (4, 'FIN', 'Finance', 'CC-400'),
  (5, 'HR',  'People & HR', 'CC-500'),
  (6, 'OPS', 'Operations', 'CC-600');

INSERT OR IGNORE INTO employees (
  id, employee_code, first_name, last_name, email, phone, dob, gender,
  designation, department_id, company_level, reporting_manager_id,
  date_of_joining, employment_status, rbac_role
) VALUES
  (1,  'EMP-101', 'Elena',   'Rostova',   'elena.rostova@kestrelhr.io',   '+1-415-555-0101', '1986-04-14', 'FEMALE',     'VP of Engineering',         1, 'L6', NULL, '2025-07-15', 'ACTIVE',    'ADMIN'),
  (2,  'EMP-102', 'Marcus',  'Vance',     'marcus.vance@kestrelhr.io',    '+1-415-555-0102', '1988-09-22', 'MALE',       'Director of People Ops',    5, 'L6', NULL, '2025-08-01', 'ACTIVE',    'HR_MANAGER'),
  (3,  'EMP-103', 'Priya',   'Nair',      'priya.nair@kestrelhr.io',      '+1-415-555-0103', '1991-02-11', 'FEMALE',     'Staff Backend Architect',   1, 'L5', 1,    '2025-10-05', 'ACTIVE',    'TEAM_LEAD'),
  (4,  'EMP-104', 'Daniel',  'Okafor',    'daniel.okafor@kestrelhr.io',   '+1-415-555-0104', '1993-07-30', 'MALE',       'Principal Product Manager', 2, 'L5', 1,    '2026-01-12', 'ACTIVE',    'TEAM_LEAD'),
  (5,  'EMP-105', 'Hannah',  'Lindqvist', 'hannah.lindqvist@kestrelhr.io','+1-415-555-0105', '1994-11-18', 'FEMALE',     'Lead Product Designer',     3, 'L4', 4,    '2026-03-02', 'ACTIVE',    'EMPLOYEE'),
  (6,  'EMP-106', 'Kenji',   'Takahashi', 'kenji.takahashi@kestrelhr.io', '+1-415-555-0106', '1992-05-09', 'MALE',       'Senior Frontend Engineer',  1, 'L4', 3,    '2026-05-18', 'ON_NOTICE', 'EMPLOYEE'),
  (7,  'EMP-107', 'Sofia',   'Mendoza',   'sofia.mendoza@kestrelhr.io',   '+1-415-555-0107', '1990-08-25', 'FEMALE',     'Senior Financial Analyst',  4, 'L4', 2,    '2026-06-22', 'ACTIVE',    'EMPLOYEE'),
  (8,  'EMP-108', 'Liam',    'Gallagher', 'liam.gallagher@kestrelhr.io',  '+1-415-555-0108', '1996-01-19', 'MALE',       'DevOps Engineer',           1, 'L3', 3,    '2026-08-10', 'ACTIVE',    'EMPLOYEE'),
  (9,  'EMP-109', 'Amara',   'Diallo',    'amara.diallo@kestrelhr.io',    '+1-415-555-0109', '1995-12-03', 'FEMALE',     'Operations Specialist',     6, 'L2', 2,    '2026-10-14', 'ACTIVE',    'EMPLOYEE'),
  (10, 'EMP-110', 'Trevor',  'Whitman',   'trevor.whitman@kestrelhr.io',  '+1-415-555-0110', '1991-06-17', 'MALE',       'Product Analyst',           2, 'L3', 4,    '2026-02-09', 'EXITED',    'EMPLOYEE');

-- Employee Documents (including 4 PENDING verifications + new categories)
INSERT OR IGNORE INTO employee_documents (
  id, employee_id, doc_type, document_name, file_url, mime_type, verification_status, verified_by, remarks
) VALUES
  (1, 1,  'GOVERNMENT_ID',           'US Passport — Rostova.pdf',          'https://vault.kestrelhr.io/docs/emp-101-passport.pdf',    'application/pdf', 'VERIFIED', 2,    'Verified against original copy'),
  (2, 1,  'OFFER_LETTER',            'Executive Offer Letter.pdf',         'https://vault.kestrelhr.io/docs/emp-101-offer.pdf',       'application/pdf', 'VERIFIED', 2,    'Signed digitally'),
  (3, 3,  'TAX_ID',                  'W-9 Tax Filing — Nair.pdf',          'https://vault.kestrelhr.io/docs/emp-103-tax.pdf',         'application/pdf', 'VERIFIED', 2,    'Matched payroll records'),
  (4, 5,  'EDUCATIONAL_CERTIFICATE', 'M.Des Degree — Lindqvist.pdf',       'https://vault.kestrelhr.io/docs/emp-105-degree.pdf',      'application/pdf', 'PENDING',  NULL, 'Awaiting university registrar confirmation'),
  (5, 7,  'TAX_ID',                  'Tax Residency Form — Mendoza.pdf',   'https://vault.kestrelhr.io/docs/emp-107-tax.pdf',         'application/pdf', 'PENDING',  NULL, 'Uploaded during Q3 compliance audit'),
  (6, 8,  'GOVERNMENT_ID',           'Driver License — Gallagher.pdf',     'https://vault.kestrelhr.io/docs/emp-108-id.pdf',          'application/pdf', 'PENDING',  NULL, 'Clear scan uploaded; pending HR sign-off'),
  (7, 9,  'OFFER_LETTER',            'Signed Offer Letter — Diallo.pdf',   'https://vault.kestrelhr.io/docs/emp-109-offer.pdf',       'application/pdf', 'PENDING',  NULL, 'New hire onboarding packet'),
  (8, 9,  'GOVERNMENT_ID',           'National ID — Diallo.pdf',           'https://vault.kestrelhr.io/docs/emp-109-govid.pdf',       'application/pdf', 'VERIFIED', 2,    'Verified during orientation'),
  (9, 6,  'EDUCATIONAL_CERTIFICATE', 'B.S. Computer Science — Takahashi.pdf','https://vault.kestrelhr.io/docs/emp-106-bscs.pdf',      'application/pdf', 'VERIFIED', 2,    'Verified'),
  (10, 4, 'TAX_ID',                  'Tax ID Verification — Okafor.pdf',   'https://vault.kestrelhr.io/docs/emp-104-tax.pdf',         'application/pdf', 'REJECTED', 2,    'Document expired; re-upload requested'),
  (11, 1, 'BIRTH_CERTIFICATE',       'Birth Certificate — Rostova.pdf',    'https://vault.kestrelhr.io/docs/emp-101-birth.pdf',       'application/pdf', 'VERIFIED', 2,    'Original certified record'),
  (12, 2, 'EXPERIENCE_LETTER',       'Prior Relieving Letter — Vance.pdf', 'https://vault.kestrelhr.io/docs/emp-102-exp.pdf',         'application/pdf', 'VERIFIED', 1,    'Verified with former employer');

-- Leave Balances (one row per employee)
INSERT OR IGNORE INTO leave_balances (id, employee_id, sick_leave, casual_leave, earned_leave) VALUES
  (1, 1,  12, 8,  21),
  (2, 2,  10, 9,  19),
  (3, 3,  11, 7,  16),
  (4, 4,  12, 10, 15),
  (5, 5,  9,  6,  14),
  (6, 6,  8,  4,  11),
  (7, 7,  12, 9,  13),
  (8, 8,  12, 10, 10),
  (9, 9,  12, 10, 8),
  (10, 10, 0,  0,  0);

-- Daily Attendance Logs
INSERT OR IGNORE INTO attendance_logs (
  id, employee_id, attendance_date, check_in, check_out, work_mode, total_hours, status, notes
) VALUES
  (1, 1, '2026-12-03', '08:45', '17:30', 'HYBRID', 8.75, 'PRESENT',  'Executive engineering sync'),
  (2, 2, '2026-12-03', '09:00', '17:45', 'ONSITE', 8.75, 'PRESENT',  'Onboarding orientation'),
  (3, 3, '2026-12-03', '09:10', '18:00', 'REMOTE', 8.83, 'PRESENT',  'Platform architecture sprint'),
  (4, 4, '2026-12-03', '09:42', '18:12', 'HYBRID', 8.50, 'LATE',     'Transit delay reported'),
  (5, 5, '2026-12-03', '09:05', '13:20', 'REMOTE', 4.25, 'HALF_DAY', 'Afternoon dental appointment'),
  (6, 6, '2026-12-03', '09:15', '17:30', 'REMOTE', 8.25, 'PRESENT',  'Knowledge transfer sessions'),
  (7, 7, '2026-12-03', '08:50', '17:20', 'ONSITE', 8.50, 'PRESENT',  'Monthly payroll reconciliation'),
  (8, 8, '2026-12-03', NULL,    NULL,    'REMOTE', 0.00, 'ABSENT',   'Unplanned sick day'),
  (9, 9, '2026-12-03', '09:00', '17:15', 'ONSITE', 8.25, 'PRESENT',  'Facilities & vendor audit');

-- Leave Requests
INSERT OR IGNORE INTO leave_requests (
  id, employee_id, leave_type, start_date, end_date, days_count, reason, status, reviewed_by, manager_remarks
) VALUES
  (1, 5, 'EARNED', '2026-12-14', '2026-12-18', 5, 'Winter family trip to Stockholm',    'PENDING',  NULL, NULL),
  (2, 8, 'SICK',   '2026-12-03', '2026-12-04', 2, 'Seasonal flu recovery',              'PENDING',  NULL, NULL),
  (3, 7, 'CASUAL', '2026-12-10', '2026-12-11', 2, 'Personal family commitment',         'PENDING',  NULL, NULL),
  (4, 3, 'CASUAL', '2026-11-20', '2026-11-21', 2, 'Extended weekend break',             'APPROVED', 1,    'Approved; sprint handover complete'),
  (5, 9, 'EARNED', '2026-11-26', '2026-11-27', 2, 'Thanksgiving travel',                'APPROVED', 2,    'Approved');

-- Salary Structures
INSERT OR IGNORE INTO salary_structures (
  id, employee_id, base_salary, hra, special_allowances, pf_deduction, tax_deduction, net_payable,
  bank_name, account_number_encrypted, account_number_masked, ifsc_routing_code, tax_pan_ssn_encrypted, tax_pan_ssn_masked
) VALUES
  (1, 1, 16500, 3200, 1800, 1450, 4200, 15850, 'First Republic Bank',  'SEED_ENC_01', '••••••4821', 'FRBK0012901', 'SEED_TAX_01', '•••••91A'),
  (2, 2, 14800, 2900, 1500, 1320, 3650, 14230, 'JPMorgan Chase',       'SEED_ENC_02', '••••••7743', 'CHASUS33001', 'SEED_TAX_02', '•••••44C'),
  (3, 3, 13400, 2600, 1400, 1200, 3200, 13000, 'Bank of America',      'SEED_ENC_03', '••••••3019', 'BOFAUS3N002', 'SEED_TAX_03', '•••••82K'),
  (4, 4, 12800, 2500, 1200, 1150, 2950, 12400, 'Wells Fargo',          'SEED_ENC_04', '••••••6190', 'WFBIUS6S010', 'SEED_TAX_04', '•••••19M'),
  (5, 5, 10800, 2100, 1100, 960,  2350, 10690, 'Citibank NA',          'SEED_ENC_05', '••••••8852', 'CITIUS33104', 'SEED_TAX_05', '•••••53P'),
  (6, 6, 11200, 2200, 1000, 1000, 2480, 10920, 'Mercury Financial',    'SEED_ENC_06', '••••••2245', 'MRCYUS44091', 'SEED_TAX_06', '•••••76T'),
  (7, 7, 9800,  1900, 900,  880,  2040, 9680,  'JPMorgan Chase',       'SEED_ENC_07', '••••••5518', 'CHASUS33001', 'SEED_TAX_07', '•••••28R'),
  (8, 8, 9200,  1800, 850,  820,  1890, 9140,  'Capital One',          'SEED_ENC_08', '••••••9304', 'NFBKUS33019', 'SEED_TAX_08', '•••••65V'),
  (9, 9, 7600,  1500, 700,  680,  1420, 7700,  'Bank of America',      'SEED_ENC_09', '••••••1187', 'BOFAUS3N002', 'SEED_TAX_09', '•••••37W');

-- Monthly Payslips
INSERT OR IGNORE INTO payslips (
  id, employee_id, month, year, gross_earnings, total_deductions, net_payable, payment_status, paid_at
) VALUES
  (1, 1, 11, 2026, 21500, 5650, 15850, 'PAID',      '2026-11-30T17:00:00Z'),
  (2, 2, 11, 2026, 19200, 4970, 14230, 'PAID',      '2026-11-30T17:00:00Z'),
  (3, 3, 11, 2026, 17400, 4400, 13000, 'PAID',      '2026-11-30T17:00:00Z'),
  (4, 4, 11, 2026, 16500, 4100, 12400, 'PAID',      '2026-11-30T17:00:00Z'),
  (5, 5, 11, 2026, 14000, 3310, 10690, 'PAID',      '2026-11-30T17:00:00Z'),
  (6, 6, 11, 2026, 14400, 3480, 10920, 'PROCESSED', NULL),
  (7, 7, 11, 2026, 12600, 2920, 9680,  'PAID',      '2026-11-30T17:00:00Z'),
  (8, 8, 11, 2026, 11850, 2710, 9140,  'DRAFT',     NULL),
  (9, 9, 11, 2026, 9800,  2100, 7700,  'DRAFT',     NULL);

-- Reimbursement Claims
INSERT OR IGNORE INTO reimbursement_claims (
  id, employee_id, category, amount, claim_date, description, status
) VALUES
  (1, 3, 'LEARNING',  450.00, '2026-11-18', 'Distributed Systems Conference pass',      'APPROVED'),
  (2, 5, 'EQUIPMENT', 289.50, '2026-11-24', 'Ergonomic mechanical keyboard & desk mat', 'PENDING'),
  (3, 4, 'TRAVEL',    612.80, '2026-11-29', 'Customer onsite flight — Seattle',         'PENDING'),
  (4, 8, 'INTERNET',  85.00,  '2026-12-01', 'Monthly home fiber stipend',               'PAID');

-- Company Hardware Assets
INSERT OR IGNORE INTO company_assets (
  id, asset_tag, category, model_name, serial_number, assigned_to_employee_id, assigned_date, condition_status, allocation_status
) VALUES
  (1,  'AST-LP-101', 'LAPTOP',  'MacBook Pro 16" M3 Max',   'C02X91KLMD6R', 1,    '2025-07-15', 'EXCELLENT', 'ASSIGNED'),
  (2,  'AST-LP-102', 'LAPTOP',  'MacBook Pro 14" M3 Pro',   'C02Y82PQMD4T', 2,    '2025-08-01', 'EXCELLENT', 'ASSIGNED'),
  (3,  'AST-LP-103', 'LAPTOP',  'MacBook Pro 16" M3 Pro',   'C02Z44WRMD1X', 3,    '2025-10-05', 'GOOD',      'ASSIGNED'),
  (4,  'AST-MN-201', 'MONITOR', 'Dell UltraSharp 32" 4K',   'DLU32-990412', 3,    '2025-10-06', 'EXCELLENT', 'ASSIGNED'),
  (5,  'AST-LP-106', 'LAPTOP',  'MacBook Pro 14" M3 Pro',   'C02K19JNMD8P', 6,    '2026-05-18', 'GOOD',      'ASSIGNED'),
  (6,  'AST-ID-306', 'ID_CARD', 'HID Proximity Badge #306', 'HID-00306-SF', 6,    '2026-05-18', 'GOOD',      'ASSIGNED'),
  (7,  'AST-LP-108', 'LAPTOP',  'ThinkPad X1 Carbon Gen 12','PF4R9821X1C',  8,    '2026-08-10', 'EXCELLENT', 'ASSIGNED'),
  (8,  'AST-LP-110', 'LAPTOP',  'MacBook Air 15" M3',       'C02M77VGMD2N', NULL, NULL,         'GOOD',      'RETURNED'),
  (9,  'AST-MN-209', 'MONITOR', 'LG UltraFine 27" 5K',      'LG27-554102',  NULL, NULL,         'EXCELLENT', 'AVAILABLE');

-- Software Licenses
INSERT OR IGNORE INTO software_licenses (
  id, software_name, vendor, license_key_masked, monthly_cost, assigned_to_employee_id, status, assigned_date
) VALUES
  (1, 'GitHub Enterprise', 'GitHub',    'GH-ENT-••••-8821', 21.00, 1,    'ACTIVE',    '2025-07-15'),
  (2, 'GitHub Enterprise', 'GitHub',    'GH-ENT-••••-4410', 21.00, 3,    'ACTIVE',    '2025-10-05'),
  (3, 'GitHub Enterprise', 'GitHub',    'GH-ENT-••••-9914', 21.00, 6,    'ACTIVE',    '2026-05-18'),
  (4, 'Figma Organization','Figma',     'FIG-ORG-••••-3109', 45.00, 5,   'ACTIVE',    '2026-03-02'),
  (5, 'Linear Business',   'Linear',    'LIN-BIZ-••••-5520', 14.00, 4,   'ACTIVE',    '2026-01-12'),
  (6, 'Datadog Pro',       'Datadog',   'DD-PRO-••••-7122',  31.00, 8,   'ACTIVE',    '2026-08-10'),
  (7, 'NetSuite Finance',  'Oracle',    'NS-FIN-••••-1180',  99.00, 7,   'ACTIVE',    '2026-06-22'),
  (8, 'Linear Business',   'Linear',    'LIN-BIZ-••••-2088', 14.00, NULL,'REVOKED',   NULL),
  (9, 'Figma Organization','Figma',     'FIG-ORG-••••-6401', 45.00, NULL,'AVAILABLE', NULL);

-- Performance Reviews & KPIs
INSERT OR IGNORE INTO performance_reviews (
  id, employee_id, reviewer_id, cycle_name, cycle_type, kpi_score, self_review_notes, manager_feedback, promotion_recommended, status
) VALUES
  (1, 3, 1, 'Annual 2026', 'ANNUAL',    4.8, 'Led multi-region database migration with zero downtime and mentored 3 engineers.', 'Exceptional architectural leadership; ready for Principal track.', 1, 'FINALIZED'),
  (2, 4, 1, 'Annual 2026', 'ANNUAL',    4.4, 'Delivered Q3 self-serve analytics launch ahead of schedule with 34% adoption lift.', 'Strong product strategy and crisp cross-functional alignment.', 1, 'FINALIZED'),
  (3, 5, 4, 'Q4 2026',     'QUARTERLY', 4.5, 'Unified design token architecture across 7 core HRIS workflows.', 'Consistently raises craft bar and accelerates engineering handoff.', 0, 'SUBMITTED'),
  (4, 7, 2, 'Q4 2026',     'QUARTERLY', 4.2, 'Automated monthly payroll variance audit, reducing close time by 40%.', 'Reliable execution and strong attention to regulatory detail.', 0, 'SUBMITTED'),
  (5, 8, 3, 'Q4 2026',     'QUARTERLY', 3.9, 'Improved CI build times by 28% and rolled out container vulnerability scanning.', 'Solid first quarter; focus next on incident runbook automation.', 0, 'DRAFT');

INSERT OR IGNORE INTO kpis (id, review_id, employee_id, title, target_metric, achieved_metric, weight_pct, score) VALUES
  (1, 1, 3, 'Zero-Downtime DB Migration',     '99.99% uptime',   '100% uptime',       50, 5.0),
  (2, 1, 3, 'API P95 Latency Reduction',      '< 120ms P95',     '84ms P95',          30, 4.7),
  (3, 1, 3, 'Engineering Mentorship',         '2 mentees',       '3 mentees',         20, 4.5),
  (4, 2, 4, 'Self-Serve Analytics Adoption',  '25% MAU uplift',  '34% MAU uplift',    60, 4.6),
  (5, 2, 4, 'Roadmap Predictability',         '85% on-time',     '88% on-time',       40, 4.1),
  (6, 3, 5, 'Design System Token Coverage',   '90% components',  '96% components',    60, 4.6),
  (7, 3, 5, 'Usability Test CSAT',            '4.2 / 5.0',       '4.5 / 5.0',         40, 4.4);

-- Offboarding Records
INSERT OR IGNORE INTO offboarding_records (
  id, employee_id, exit_type, resignation_date, last_working_day, exit_reason,
  it_clearance, finance_clearance, admin_clearance, status, completed_at
) VALUES
  (1, 6,  'RESIGNATION', '2026-11-18', '2026-12-18', 'Relocating internationally for family', 1, 1, 0, 'IN_PROGRESS', NULL),
  (2, 10, 'RESIGNATION', '2026-09-15', '2026-10-15', 'Pursuing full-time MBA program',        1, 1, 1, 'COMPLETED',   '2026-10-15T17:30:00Z');

-- Sample Offer Letters (Tab 2 Offer Letters & Applicants pipeline)
INSERT OR IGNORE INTO offer_letters (
  id, offer_id, candidate_name, candidate_email, phone, designation, department_id,
  company_level, reporting_manager_id, proposed_ctc_base, hra_allowance,
  joining_date, offer_expiry_date, offer_status, generated_at
) VALUES
  (1, 'OFR-2026-001', 'Nadia Kowalski', 'nadia.kowalski@example.com', '+1-415-555-0181', 'Senior Platform Engineer',   1, 'L4', 3, 148000, 28000, '2027-01-05', '2026-12-18', 'ACCEPTED', '2026-11-28T10:15:00Z'),
  (2, 'OFR-2026-002', 'Rohan Deshmukh', 'rohan.deshmukh@example.com', '+1-415-555-0182', 'Product Marketing Manager',  2, 'L4', 4, 134000, 24000, '2027-01-12', '2026-12-20', 'SENT',     '2026-12-01T14:30:00Z'),
  (3, 'OFR-2026-003', 'Camille Laurent', 'camille.laurent@example.com','+1-415-555-0183', 'Senior Brand Designer',     3, 'L3', 5, 118000, 21000, '2027-01-19', '2026-12-24', 'DRAFT',    '2026-12-02T09:45:00Z'),
  (4, 'OFR-2026-004', 'Devon Brooks',   'devon.brooks@example.com',   '+1-415-555-0184', 'FP&A Specialist',           4, 'L3', 7, 108000, 19000, '2027-01-05', '2026-12-10', 'DECLINED', '2026-11-20T16:00:00Z');

-- Leadership Roles & Reviewer Mappings for all 10 Sample Employees (Tab 8)
INSERT OR IGNORE INTO leadership_roles (
  id, employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
) VALUES
  (1,  1, 1, 1, 1, NULL),
  (2,  2, 1, 1, 1, 1),
  (3,  3, 0, 1, 1, 1),
  (4,  4, 1, 1, 1, 1),
  (5,  5, 1, 0, 0, 4),
  (6,  6, 0, 0, 0, 3),
  (7,  7, 1, 0, 0, 2),
  (8,  8, 0, 0, 0, 3),
  (9,  9, 1, 0, 0, 2),
  (10, 10, 0, 0, 0, 4);

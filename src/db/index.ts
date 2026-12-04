import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import * as schema from './schema.ts';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  formatDobToVaultPassword,
  generateDeterministicUtr,
  hashVaultPassword,
  maskUanNumber,
} from '../utils/hrisLogic.ts';

export interface DatabaseContext {
  sqlite: Database.Database;
  db: BetterSQLite3Database<typeof schema>;
  uploadsDir: string;
}

function ensureUpgradedSchema(sqlite: Database.Database): void {
  // 1. Check if employee_documents lacks new columns or updated CHECK constraint
  const docTableInfo = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='employee_documents'")
    .get() as { sql: string } | undefined;

  if (docTableInfo && !docTableInfo.sql.includes('BIRTH_CERTIFICATE')) {
    sqlite.pragma('foreign_keys = OFF');
    sqlite.exec(`
      CREATE TABLE employee_documents_v2 (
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
      INSERT INTO employee_documents_v2 (
        id, employee_id, doc_type, document_name, file_url, mime_type, verification_status, verified_by, remarks, created_at, updated_at
      )
      SELECT id, employee_id, doc_type, document_name, file_url, 'application/pdf', verification_status, verified_by, remarks, created_at, updated_at
      FROM employee_documents;
      DROP TABLE employee_documents;
      ALTER TABLE employee_documents_v2 RENAME TO employee_documents;
      CREATE INDEX IF NOT EXISTS idx_employee_documents_employee_id ON employee_documents(employee_id);
      CREATE INDEX IF NOT EXISTS idx_employee_documents_status ON employee_documents(verification_status);
    `);
    sqlite.pragma('foreign_keys = ON');
  }

  // 2. Ensure new tables (offer_letters, leadership_roles, document_vault_folders) exist on upgraded DBs
  sqlite.exec(`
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
      CONSTRAINT fk_offer_department FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE RESTRICT,
      CONSTRAINT fk_offer_manager FOREIGN KEY (reporting_manager_id) REFERENCES employees(id) ON DELETE SET NULL,
      CONSTRAINT fk_offer_converted_employee FOREIGN KEY (converted_employee_id) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_offer_letters_status ON offer_letters(offer_status);
    CREATE INDEX IF NOT EXISTS idx_offer_letters_department_id ON offer_letters(department_id);
    CREATE INDEX IF NOT EXISTS idx_offer_letters_manager_id ON offer_letters(reporting_manager_id);

    CREATE TABLE IF NOT EXISTS leadership_roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL UNIQUE,
      department_head INTEGER NOT NULL DEFAULT 0 CHECK (department_head IN (0, 1)),
      reporting_manager INTEGER NOT NULL DEFAULT 0 CHECK (reporting_manager IN (0, 1)),
      performance_reviewer INTEGER NOT NULL DEFAULT 0 CHECK (performance_reviewer IN (0, 1)),
      assigned_reviewer_id INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_leadership_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
      CONSTRAINT fk_leadership_reviewer FOREIGN KEY (assigned_reviewer_id) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leadership_employee_id ON leadership_roles(employee_id);
    CREATE INDEX IF NOT EXISTS idx_leadership_reviewer_id ON leadership_roles(assigned_reviewer_id);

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
      CONSTRAINT fk_vault_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_vault_folders_employee_id ON document_vault_folders(employee_id);
  `);

  // 3. Seed sample offer letters if empty (preserves existing data on upgrades)
  const offerCount = sqlite.prepare('SELECT COUNT(*) AS cnt FROM offer_letters').get() as {
    cnt: number;
  };
  if (offerCount.cnt === 0) {
    sqlite.exec(`
      INSERT OR IGNORE INTO offer_letters (
        id, offer_id, candidate_name, candidate_email, phone, designation, department_id,
        company_level, reporting_manager_id, proposed_ctc_base, hra_allowance,
        joining_date, offer_expiry_date, offer_status, generated_at
      ) VALUES
        (1, 'OFR-2026-001', 'Nadia Kowalski', 'nadia.kowalski@example.com', '+1-415-555-0181', 'Senior Platform Engineer',   1, 'L4', 3, 148000, 28000, '2027-01-05', '2026-12-18', 'ACCEPTED', '2026-11-28T10:15:00Z'),
        (2, 'OFR-2026-002', 'Rohan Deshmukh', 'rohan.deshmukh@example.com', '+1-415-555-0182', 'Product Marketing Manager',  2, 'L4', 4, 134000, 24000, '2027-01-12', '2026-12-20', 'SENT',     '2026-12-01T14:30:00Z'),
        (3, 'OFR-2026-003', 'Camille Laurent', 'camille.laurent@example.com','+1-415-555-0183', 'Senior Brand Designer',     3, 'L3', 5, 118000, 21000, '2027-01-19', '2026-12-24', 'DRAFT',    '2026-12-02T09:45:00Z'),
        (4, 'OFR-2026-004', 'Devon Brooks',   'devon.brooks@example.com',   '+1-415-555-0184', 'FP&A Specialist',           4, 'L3', 7, 108000, 19000, '2027-01-05', '2026-12-10', 'DECLINED', '2026-11-20T16:00:00Z');
    `);
  }

  // 4. Backfill leadership_roles for any employee lacking a row
  const missingLeadership = sqlite
    .prepare(
      `SELECT e.id, e.reporting_manager_id, e.company_level,
              (SELECT COUNT(*) FROM employees r WHERE r.reporting_manager_id = e.id) AS directReports,
              (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.reviewer_id = e.id) AS reviewCount
       FROM employees e
       LEFT JOIN leadership_roles lr ON lr.employee_id = e.id
       WHERE lr.id IS NULL`
    )
    .all() as Array<{
    id: number;
    reporting_manager_id: number | null;
    company_level: string;
    directReports: number;
    reviewCount: number;
  }>;

  if (missingLeadership.length > 0) {
    const insertLeadership = sqlite.prepare(
      `INSERT OR IGNORE INTO leadership_roles (
         employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
       ) VALUES (?, ?, ?, ?, ?)`
    );
    const seedLeadershipTx = sqlite.transaction(() => {
      for (const emp of missingLeadership) {
        const isDeptHead = [1, 2, 4, 5, 7, 9].includes(emp.id) ? 1 : 0;
        const isMgr = emp.directReports > 0 ? 1 : 0;
        const isRev = emp.reviewCount > 0 || emp.directReports > 0 ? 1 : 0;
        insertLeadership.run(emp.id, isDeptHead, isMgr, isRev, emp.reporting_manager_id ?? null);
      }
    });
    seedLeadershipTx();
  }

  // 5. Provision encrypted DOB-protected vault folders for every employee lacking one
  const missingVaults = sqlite
    .prepare(
      `SELECT e.id, e.employee_code, e.dob
       FROM employees e
       LEFT JOIN document_vault_folders vf ON vf.employee_id = e.id
       WHERE vf.id IS NULL`
    )
    .all() as Array<{ id: number; employee_code: string; dob: string }>;

  if (missingVaults.length > 0) {
    const insertVault = sqlite.prepare(
      `INSERT OR IGNORE INTO document_vault_folders (
         folder_id, employee_id, encryption_hash, is_locked
       ) VALUES (?, ?, ?, 1)`
    );
    const seedVaultTx = sqlite.transaction(() => {
      for (const emp of missingVaults) {
        const dobPassword = formatDobToVaultPassword(emp.dob);
        const hash = hashVaultPassword(dobPassword);
        insertVault.run(`VLT-${emp.employee_code}`, emp.id, hash);
      }
    });
    seedVaultTx();
  }

  // 6. Non-destructively upgrade salary_structures with banking, statutory & payout gateway columns
  const salaryCols = sqlite.prepare('PRAGMA table_info(salary_structures)').all() as Array<{
    name: string;
  }>;
  const salaryColNames = new Set(salaryCols.map((c) => c.name));
  if (!salaryColNames.has('account_holder_name')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN account_holder_name TEXT');
  }
  if (!salaryColNames.has('uan_number')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN uan_number TEXT');
  }
  if (!salaryColNames.has('ifsc_code')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN ifsc_code TEXT');
  }
  if (!salaryColNames.has('pan_number')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN pan_number TEXT');
  }
  if (!salaryColNames.has('gateway_contact_id')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN gateway_contact_id TEXT');
  }
  if (!salaryColNames.has('gateway_fund_account_id')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN gateway_fund_account_id TEXT');
  }
  if (!salaryColNames.has('bank_verification_status')) {
    sqlite.exec(
      "ALTER TABLE salary_structures ADD COLUMN bank_verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'"
    );
  }
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS idx_salary_bank_verification ON salary_structures(bank_verification_status)'
  );

  // Backfill account_holder_name, ifsc_code, pan_number, and normalize legacy bullet masks to XXXXXX1234
  sqlite.exec(`
    UPDATE salary_structures
    SET account_holder_name = (
      SELECT e.first_name || ' ' || e.last_name FROM employees e WHERE e.id = salary_structures.employee_id
    )
    WHERE account_holder_name IS NULL OR TRIM(account_holder_name) = '';

    UPDATE salary_structures
    SET ifsc_code = ifsc_routing_code
    WHERE ifsc_code IS NULL OR TRIM(ifsc_code) = '';

    UPDATE salary_structures
    SET pan_number = tax_pan_ssn_masked
    WHERE pan_number IS NULL OR TRIM(pan_number) = '';
  `);

  const legacyMasks = sqlite
    .prepare("SELECT id, account_number_masked FROM salary_structures WHERE account_number_masked LIKE '•%'")
    .all() as Array<{ id: number; account_number_masked: string }>;
  if (legacyMasks.length > 0) {
    const updMask = sqlite.prepare(
      'UPDATE salary_structures SET account_number_masked = ? WHERE id = ?'
    );
    const normTx = sqlite.transaction(() => {
      for (const row of legacyMasks) {
        const tail4 = row.account_number_masked.slice(-4);
        updMask.run(`XXXXXX${tail4}`, row.id);
      }
    });
    normTx();
  }

  // If running in preview/dev without a persistent HRIS_ENCRYPTION_KEY across restarts, ensure
  // seeded/existing account_number_encrypted can be decrypted for NEFT CSV & Payout Gateway calls
  const allSalRows = sqlite
    .prepare('SELECT id, employee_id, account_number_encrypted, account_number_masked, bank_verification_status, gateway_contact_id FROM salary_structures ORDER BY id ASC')
    .all() as Array<{
    id: number;
    employee_id: number;
    account_number_encrypted: string;
    account_number_masked: string;
    bank_verification_status: string;
    gateway_contact_id: string | null;
  }>;

  const updReEncrypt = sqlite.prepare(
    'UPDATE salary_structures SET account_number_encrypted = ? WHERE id = ?'
  );
  const reEncryptTx = sqlite.transaction(() => {
    for (const row of allSalRows) {
      const decrypted = decryptSensitiveField(row.account_number_encrypted);
      if (!decrypted) {
        const tail4 = row.account_number_masked.replace(/\D/g, '').slice(-4).padStart(4, '1');
        const sandboxAccount = `50100${String(row.employee_id).padStart(5, '0')}${tail4}`;
        updReEncrypt.run(encryptSensitiveField(sandboxAccount), row.id);
      }
    }
  });
  reEncryptTx();

  // On first upgrade to payout verification schema, mark the first 5 seeded accounts PENNY_DROP_VERIFIED
  // so HR sees both verified and unverified accounts ready for disbursement and Penny Drop testing.
  const anyVerified = sqlite
    .prepare(
      "SELECT COUNT(*) AS cnt FROM salary_structures WHERE bank_verification_status = 'PENNY_DROP_VERIFIED'"
    )
    .get() as { cnt: number };
  if (anyVerified.cnt === 0 && allSalRows.length > 0) {
    const updVerify = sqlite.prepare(
      `UPDATE salary_structures
       SET bank_verification_status = 'PENNY_DROP_VERIFIED',
           gateway_contact_id = ?,
           gateway_fund_account_id = ?
       WHERE id = ?`
    );
    const seedVerifyTx = sqlite.transaction(() => {
      for (const row of allSalRows.slice(0, 5)) {
        const suffix = String(row.employee_id).padStart(4, '0');
        updVerify.run(`cont_sbx_ks${suffix}`, `fa_sbx_ks${suffix}`, row.id);
      }
    });
    seedVerifyTx();
  }

  // 7. Non-destructively upgrade payslips with banking snapshot & payout disbursement columns
  const payslipCols = sqlite.prepare('PRAGMA table_info(payslips)').all() as Array<{
    name: string;
  }>;
  const payslipColNames = new Set(payslipCols.map((c) => c.name));
  if (!payslipColNames.has('account_holder_name')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN account_holder_name TEXT');
  }
  if (!payslipColNames.has('bank_name')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN bank_name TEXT');
  }
  if (!payslipColNames.has('account_number_masked')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN account_number_masked TEXT');
  }
  if (!payslipColNames.has('ifsc_routing_code')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN ifsc_routing_code TEXT');
  }
  if (!payslipColNames.has('pan_number')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN pan_number TEXT');
  }
  if (!payslipColNames.has('uan_number')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN uan_number TEXT');
  }
  if (!payslipColNames.has('payout_mode')) {
    sqlite.exec("ALTER TABLE payslips ADD COLUMN payout_mode TEXT NOT NULL DEFAULT 'IMPS'");
  }
  if (!payslipColNames.has('gateway_payout_id')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN gateway_payout_id TEXT');
  }
  if (!payslipColNames.has('utr_number')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN utr_number TEXT');
  }
  if (!payslipColNames.has('disbursement_status')) {
    sqlite.exec(
      "ALTER TABLE payslips ADD COLUMN disbursement_status TEXT NOT NULL DEFAULT 'PENDING'"
    );
  }
  if (!payslipColNames.has('disbursed_at')) {
    sqlite.exec('ALTER TABLE payslips ADD COLUMN disbursed_at TEXT');
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_payslips_disbursement_status ON payslips(disbursement_status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payslips_gateway_payout_id ON payslips(gateway_payout_id);
  `);

  // Backfill existing payslips from current salary_structures where bank snapshot is empty
  sqlite.exec(`
    UPDATE payslips
    SET
      account_holder_name = COALESCE(account_holder_name, (SELECT s.account_holder_name FROM salary_structures s WHERE s.employee_id = payslips.employee_id)),
      bank_name = COALESCE(bank_name, (SELECT s.bank_name FROM salary_structures s WHERE s.employee_id = payslips.employee_id)),
      account_number_masked = COALESCE(account_number_masked, (SELECT s.account_number_masked FROM salary_structures s WHERE s.employee_id = payslips.employee_id)),
      ifsc_routing_code = COALESCE(ifsc_routing_code, (SELECT s.ifsc_routing_code FROM salary_structures s WHERE s.employee_id = payslips.employee_id)),
      pan_number = COALESCE(pan_number, (SELECT s.tax_pan_ssn_masked FROM salary_structures s WHERE s.employee_id = payslips.employee_id)),
      uan_number = COALESCE(uan_number, (SELECT s.uan_number FROM salary_structures s WHERE s.employee_id = payslips.employee_id))
    WHERE bank_name IS NULL;
  `);

  // Backfill already-PAID legacy payslips with PROCESSED disbursement status and deterministic UTR
  const paidLegacy = sqlite
    .prepare(
      "SELECT id, ifsc_routing_code, paid_at FROM payslips WHERE payment_status = 'PAID' AND (disbursement_status = 'PENDING' OR utr_number IS NULL)"
    )
    .all() as Array<{ id: number; ifsc_routing_code: string | null; paid_at: string | null }>;
  if (paidLegacy.length > 0) {
    const updPaid = sqlite.prepare(
      `UPDATE payslips
       SET disbursement_status = 'PROCESSED',
           payout_mode = COALESCE(NULLIF(payout_mode, ''), 'IMPS'),
           gateway_payout_id = COALESCE(gateway_payout_id, ?),
           utr_number = COALESCE(utr_number, ?),
           disbursed_at = COALESCE(disbursed_at, paid_at, CURRENT_TIMESTAMP)
       WHERE id = ?`
    );
    const paidTx = sqlite.transaction(() => {
      for (const p of paidLegacy) {
        const disbursedIso = p.paid_at ?? '2026-11-30T10:00:00Z';
        updPaid.run(
          `pout_sbx_legacy_${p.id}`,
          generateDeterministicUtr(p.ifsc_routing_code ?? 'HDFC0001234', p.id, disbursedIso),
          p.id
        );
      }
    });
    paidTx();
  }

  // 8. Encrypt UAN at rest in salary_structures (uan_number_encrypted & uan_number_masked)
  const refreshedSalaryCols = new Set(
    (sqlite.prepare('PRAGMA table_info(salary_structures)').all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  if (!refreshedSalaryCols.has('uan_number_encrypted')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN uan_number_encrypted TEXT');
  }
  if (!refreshedSalaryCols.has('uan_number_masked')) {
    sqlite.exec('ALTER TABLE salary_structures ADD COLUMN uan_number_masked TEXT');
  }

  const uanRows = sqlite
    .prepare(
      'SELECT id, employee_id, uan_number, uan_number_encrypted, uan_number_masked FROM salary_structures'
    )
    .all() as Array<{
    id: number;
    employee_id: number;
    uan_number: string | null;
    uan_number_encrypted: string | null;
    uan_number_masked: string | null;
  }>;

  const updUan = sqlite.prepare(
    'UPDATE salary_structures SET uan_number = ?, uan_number_encrypted = ?, uan_number_masked = ? WHERE id = ?'
  );
  const uanTx = sqlite.transaction(() => {
    for (const row of uanRows) {
      const existingDecrypted = row.uan_number_encrypted
        ? decryptSensitiveField(row.uan_number_encrypted)
        : '';
      if (!existingDecrypted) {
        const candidateRaw =
          row.uan_number && /^\d{12}$/.test(row.uan_number.trim())
            ? row.uan_number.trim()
            : `10148200${String(row.employee_id).padStart(4, '0')}`;
        const masked = maskUanNumber(candidateRaw);
        updUan.run(masked, encryptSensitiveField(candidateRaw), masked, row.id);
      } else if (!row.uan_number_masked) {
        const masked = maskUanNumber(existingDecrypted);
        updUan.run(masked, row.uan_number_encrypted, masked, row.id);
      }
    }
  });
  uanTx();

  // 9. Enterprise security, blob storage, company branding, Indian policies, and audit tables
  sqlite.exec(`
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
      CONSTRAINT fk_users_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_employee_id ON users(employee_id);
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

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
      CONSTRAINT fk_document_blobs_doc FOREIGN KEY (document_id) REFERENCES employee_documents(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_document_blobs_document_id ON document_blobs(document_id);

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
  `);

  // 10. Seed Company Settings (id = 1)
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO company_settings (
         id, company_name, legal_entity_name, registered_address,
         gstin, tan_number, pf_establishment_code, brand_accent_color
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'Kestrel HR',
      'Kestrel HR Technologies Private Limited',
      'Level 8, Prestige Tech Park, Outer Ring Road, Bengaluru, Karnataka 560103, India',
      '29AABCK4821F1Z5',
      'BLRK14829D',
      'PY/KRN/0094821/000',
      '#1d4ed8'
    );

  // 11. Seed Indian Leave & Statutory Payroll Policies (id = 1)
  const defaultHolidays = [
    { id: 'hol-1', date: '2026-01-26', name: 'Republic Day', type: 'NATIONAL' },
    { id: 'hol-2', date: '2026-03-04', name: 'Holi', type: 'FESTIVAL' },
    { id: 'hol-3', date: '2026-05-01', name: 'Maharashtra / Labour Day', type: 'REGIONAL' },
    { id: 'hol-4', date: '2026-08-15', name: 'Independence Day', type: 'NATIONAL' },
    { id: 'hol-5', date: '2026-10-02', name: 'Gandhi Jayanti', type: 'NATIONAL' },
    { id: 'hol-6', date: '2026-10-20', name: 'Dussehra', type: 'FESTIVAL' },
    { id: 'hol-7', date: '2026-11-08', name: 'Diwali (Deepavali)', type: 'FESTIVAL' },
    { id: 'hol-8', date: '2026-12-25', name: 'Christmas Day', type: 'NATIONAL' },
  ];

  sqlite
    .prepare(
      `INSERT OR IGNORE INTO policy_configurations (
         id, casual_leave_quota, sick_leave_quota, earned_leave_quota,
         epf_employee_pct, epf_employer_pct, esi_enabled, esi_wage_threshold,
         esi_employee_pct, esi_employer_pct, professional_tax_enabled,
         professional_tax_monthly, holidays_json
       ) VALUES (1, 12, 12, 18, 12, 12, 1, 21000, 0.75, 3.25, 1, 200, ?)`
    )
    .run(JSON.stringify(defaultHolidays));

  // 12. Seed RBAC Users (password for all seeded demo accounts: Kestrel@2026)
  const userCount = sqlite.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
  if (userCount.cnt === 0) {
    const defaultPasswordHash = hashVaultPassword('Kestrel@2026');
    const insertUser = sqlite.prepare(
      `INSERT OR IGNORE INTO users (
         employee_id, display_name, email, password_hash, role, is_active
       ) VALUES (?, ?, ?, ?, ?, 1)`
    );
    const seedUsersTx = sqlite.transaction(() => {
      const empExists = (id: number) =>
        Boolean(sqlite.prepare('SELECT id FROM employees WHERE id = ?').get(id));

      insertUser.run(
        empExists(2) ? 2 : null,
        'Marcus Vance',
        'marcus.vance@kestrelhr.io',
        defaultPasswordHash,
        'SUPER_ADMIN'
      );
      insertUser.run(
        null,
        'Ananya Sharma',
        'hr.admin@kestrelhr.io',
        defaultPasswordHash,
        'HR_MANAGER'
      );
      insertUser.run(
        empExists(1) ? 1 : null,
        'Elena Rostova',
        'elena.rostova@kestrelhr.io',
        defaultPasswordHash,
        'REPORTING_MANAGER'
      );
      insertUser.run(
        empExists(3) ? 3 : null,
        'Priya Nair',
        'priya.nair@kestrelhr.io',
        defaultPasswordHash,
        'EMPLOYEE'
      );
    });
    seedUsersTx();
  }

  // 13. Seed baseline immutable Audit Logs if empty
  const auditCount = sqlite.prepare('SELECT COUNT(*) AS cnt FROM audit_logs').get() as {
    cnt: number;
  };
  if (auditCount.cnt === 0) {
    const insertAudit = sqlite.prepare(
      `INSERT INTO audit_logs (
         actor_user_id, actor_name, actor_role, module, action_type, target_entity, change_summary, ip_address, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seedAuditTx = sqlite.transaction(() => {
      insertAudit.run(
        1,
        'Marcus Vance',
        'SUPER_ADMIN',
        'SETTINGS',
        'INITIALIZE_TENANT',
        'company_settings#1',
        'Provisioned Kestrel HR Technologies Private Limited Indian statutory rules (EPF 12%, ESI ₹21,000, PT ₹200).',
        '10.24.0.12',
        '2026-12-01T09:00:00Z'
      );
      insertAudit.run(
        1,
        'Marcus Vance',
        'SUPER_ADMIN',
        'PAYROLL',
        'VERIFY_BANK',
        'EMP-101 / Elena Rostova',
        'Completed ₹1 Penny Drop verification for First Republic Bank account XXXXXX4821.',
        '10.24.0.12',
        '2026-12-02T11:20:00Z'
      );
      insertAudit.run(
        3,
        'Elena Rostova',
        'REPORTING_MANAGER',
        'ATTENDANCE',
        'APPROVE_LEAVE',
        'Leave Request #4 (EMP-103)',
        'Approved 2 days Casual Leave for Priya Nair (2026-11-20 to 2026-11-21).',
        '10.24.1.48',
        '2026-12-02T14:45:00Z'
      );
      insertAudit.run(
        1,
        'Marcus Vance',
        'SUPER_ADMIN',
        'DOCUMENT_VAULT',
        'PROVISION_VAULT',
        'All Employee Folders',
        'Initialized DOB (DDMMYYYY) scrypt-protected document vault folders and AES-256-GCM bank/PAN/UAN encryption.',
        '10.24.0.12',
        '2026-12-03T08:30:00Z'
      );
    });
    seedAuditTx();
  }
}

export function createDatabase(dbPath?: string): DatabaseContext {
  const resolvedPath =
    dbPath ?? process.env.HRIS_DB_PATH?.trim() ?? path.resolve(process.cwd(), 'data', 'hris.db');

  const uploadsDir =
    resolvedPath === ':memory:'
      ? path.resolve(process.cwd(), 'data', 'test-uploads')
      : path.resolve(path.dirname(resolvedPath), 'uploads');

  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const sqlite = new Database(resolvedPath);
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('journal_mode = WAL');

  const schemaSqlPath = path.resolve(process.cwd(), 'schema.sql');
  const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');

  const existingTables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='employees'")
    .get();

  if (!existingTables) {
    sqlite.exec(schemaSql);
    const seedSalaries = sqlite
      .prepare('SELECT id, account_number_encrypted, tax_pan_ssn_encrypted FROM salary_structures')
      .all() as Array<{
      id: number;
      account_number_encrypted: string;
      tax_pan_ssn_encrypted: string;
    }>;

    const updateStmt = sqlite.prepare(
      'UPDATE salary_structures SET account_number_encrypted = ?, tax_pan_ssn_encrypted = ? WHERE id = ?'
    );
    const encryptSeeds = sqlite.transaction(() => {
      for (const row of seedSalaries) {
        if (row.account_number_encrypted.startsWith('SEED_ENC_')) {
          updateStmt.run(
            encryptSensitiveField(`400019283${row.id}4821`),
            encryptSensitiveField(`ABCDE123${row.id}K`),
            row.id
          );
        }
      }
    });
    encryptSeeds();
  }

  // Always run idempotent schema upgrade & vault/leadership backfill
  ensureUpgradedSchema(sqlite);

  const db = drizzle(sqlite, { schema });
  return { sqlite, db, uploadsDir };
}

const defaultContext = createDatabase();
export const sqlite = defaultContext.sqlite;
export const db = defaultContext.db;
export const uploadsDir = defaultContext.uploadsDir;

import { Router, type Response } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { AuthRole, CompanySettings, HolidayItem, PolicyConfiguration } from '../types/hris.ts';
import {
  buildAuditLogCsv,
  buildBulkImportTemplateCsv,
  calculateCompensation,
  computeDefaultHra,
  encryptSensitiveField,
  formatDobToVaultPassword,
  hashVaultPassword,
  isValidGstin,
  isValidTan,
  maskBankAccountNumber,
  maskUanNumber,
  validateBulkImportRows,
  verifyVaultPassword,
} from '../utils/hrisLogic.ts';
import {
  createUserSession,
  extractClientIp,
  loadAuthUserById,
  requireRoles,
  revokeSessionToken,
  writeAuditLog,
  type AuthenticatedRequest,
} from './enterpriseSecurity.ts';

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid work email address.'),
  password: z.string().min(4, 'Password is required.').max(128),
});

const demoLoginSchema = z.object({
  role: z.enum(['SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER', 'EMPLOYEE']),
});

const bulkCsvSchema = z.object({
  csvText: z.string().min(10, 'CSV content is empty.').max(2_000_000),
});

const companySettingsUpdateSchema = z.object({
  companyName: z.string().trim().min(2, 'Company name is required').max(100),
  legalEntityName: z.string().trim().min(2, 'Legal entity name is required').max(160),
  registeredAddress: z.string().trim().min(5, 'Registered address is required').max(300),
  gstin: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(isValidGstin, 'GSTIN must be a valid 15-character Indian GSTIN (e.g., 29AABCK4821F1Z5)'),
  tanNumber: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(isValidTan, 'TAN must be a valid 10-character Indian TAN (e.g., BLRK14829D)'),
  pfEstablishmentCode: z.string().trim().min(4, 'PF Establishment Code is required').max(60),
  brandAccentColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Brand accent color must be a valid 6-digit hex code.'),
});

const holidayItemSchema = z.object({
  id: z.string().trim().min(1).max(40),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Holiday date must be YYYY-MM-DD'),
  name: z.string().trim().min(2).max(100),
  type: z.enum(['NATIONAL', 'REGIONAL', 'FESTIVAL', 'COMPANY']),
});

const policyUpdateSchema = z.object({
  casualLeaveQuota: z.coerce.number().int().min(0).max(60),
  sickLeaveQuota: z.coerce.number().int().min(0).max(60),
  earnedLeaveQuota: z.coerce.number().int().min(0).max(90),
  epfEmployeePct: z.coerce.number().min(0).max(25),
  epfEmployerPct: z.coerce.number().min(0).max(25),
  esiEnabled: z.boolean(),
  esiWageThreshold: z.coerce.number().min(0).max(200000),
  esiEmployeePct: z.coerce.number().min(0).max(10).default(0.75),
  esiEmployerPct: z.coerce.number().min(0).max(15).default(3.25),
  professionalTaxEnabled: z.boolean(),
  professionalTaxMonthly: z.coerce.number().min(0).max(5000),
  holidays: z.array(holidayItemSchema).max(50),
});

const clearSampleSchema = z.object({
  confirmationPhrase: z.string().trim(),
});

export function getCompanySettings(sqlite: Database.Database): CompanySettings {
  const row = sqlite
    .prepare(
      `SELECT id, company_name AS companyName, legal_entity_name AS legalEntityName,
              registered_address AS registeredAddress, gstin, tan_number AS tanNumber,
              pf_establishment_code AS pfEstablishmentCode, brand_accent_color AS brandAccentColor,
              updated_at AS updatedAt
       FROM company_settings WHERE id = 1`
    )
    .get() as CompanySettings | undefined;

  if (row) return row;

  return {
    id: 1,
    companyName: 'Kestrel HR',
    legalEntityName: 'Kestrel HR Technologies Private Limited',
    registeredAddress: 'Bengaluru, Karnataka, India',
    gstin: '29AABCK4821F1Z5',
    tanNumber: 'BLRK14829D',
    pfEstablishmentCode: 'PY/KRN/0094821/000',
    brandAccentColor: '#1d4ed8',
    updatedAt: new Date().toISOString(),
  };
}

export function getPolicyConfiguration(sqlite: Database.Database): PolicyConfiguration {
  const row = sqlite
    .prepare(
      `SELECT id, casual_leave_quota AS casualLeaveQuota, sick_leave_quota AS sickLeaveQuota,
              earned_leave_quota AS earnedLeaveQuota, epf_employee_pct AS epfEmployeePct,
              epf_employer_pct AS epfEmployerPct, esi_enabled AS esiEnabled,
              esi_wage_threshold AS esiWageThreshold, esi_employee_pct AS esiEmployeePct,
              esi_employer_pct AS esiEmployerPct, professional_tax_enabled AS professionalTaxEnabled,
              professional_tax_monthly AS professionalTaxMonthly, holidays_json AS holidaysJson,
              updated_at AS updatedAt
       FROM policy_configurations WHERE id = 1`
    )
    .get() as
    | {
        id: number;
        casualLeaveQuota: number;
        sickLeaveQuota: number;
        earnedLeaveQuota: number;
        epfEmployeePct: number;
        epfEmployerPct: number;
        esiEnabled: number;
        esiWageThreshold: number;
        esiEmployeePct: number;
        esiEmployerPct: number;
        professionalTaxEnabled: number;
        professionalTaxMonthly: number;
        holidaysJson: string;
        updatedAt: string;
      }
    | undefined;

  let holidays: HolidayItem[] = [];
  if (row?.holidaysJson) {
    try {
      holidays = JSON.parse(row.holidaysJson) as HolidayItem[];
    } catch {
      holidays = [];
    }
  }

  return {
    id: 1,
    casualLeaveQuota: row?.casualLeaveQuota ?? 12,
    sickLeaveQuota: row?.sickLeaveQuota ?? 12,
    earnedLeaveQuota: row?.earnedLeaveQuota ?? 18,
    epfEmployeePct: row?.epfEmployeePct ?? 12,
    epfEmployerPct: row?.epfEmployerPct ?? 12,
    esiEnabled: Boolean(row ? row.esiEnabled : 1),
    esiWageThreshold: row?.esiWageThreshold ?? 21000,
    esiEmployeePct: row?.esiEmployeePct ?? 0.75,
    esiEmployerPct: row?.esiEmployerPct ?? 3.25,
    professionalTaxEnabled: Boolean(row ? row.professionalTaxEnabled : 1),
    professionalTaxMonthly: row?.professionalTaxMonthly ?? 200,
    holidays,
    updatedAt: row?.updatedAt ?? new Date().toISOString(),
  };
}

function buildBulkValidationContext(sqlite: Database.Database) {
  const existingEmps = sqlite
    .prepare('SELECT id, employee_code, email FROM employees')
    .all() as Array<{ id: number; employee_code: string; email: string }>;

  const depts = sqlite.prepare('SELECT id, code, name FROM departments').all() as Array<{
    id: number;
    code: string;
    name: string;
  }>;

  const existingEmails = new Set<string>();
  const existingCodes = new Set<string>();
  const managerIdsByEmail = new Map<string, number>();

  for (const emp of existingEmps) {
    const emailLower = emp.email.trim().toLowerCase();
    existingEmails.add(emailLower);
    existingCodes.add(emp.employee_code.trim().toUpperCase());
    managerIdsByEmail.set(emailLower, emp.id);
  }

  const departmentsByNameOrCode = new Map<string, { id: number; name: string }>();
  for (const dept of depts) {
    departmentsByNameOrCode.set(dept.name.trim().toLowerCase(), { id: dept.id, name: dept.name });
    departmentsByNameOrCode.set(dept.code.trim().toLowerCase(), { id: dept.id, name: dept.name });
  }

  return { existingEmails, existingCodes, departmentsByNameOrCode, managerIdsByEmail };
}

/**
 * Single ACID transaction committing all valid rows from a Bulk CSV Import:
 * inserts employees, initializes leave_balances from active policy_configurations,
 * initializes leadership_roles, inserts AES-256-GCM encrypted salary_structures,
 * and provisions DDMMYYYY salted-scrypt Document Vault folders.
 */
export function commitBulkImportTransaction(
  sqlite: Database.Database,
  csvText: string
): { importedCount: number; skippedCount: number; importedEmployeeCodes: string[] } {
  const context = buildBulkValidationContext(sqlite);
  const validatedRows = validateBulkImportRows(csvText, context);
  const validRows = validatedRows.filter((r) => r.isValid);
  const skippedCount = validatedRows.length - validRows.length;

  if (validRows.length === 0) {
    throw new Error('NO_VALID_ROWS');
  }

  const policy = getPolicyConfiguration(sqlite);
  const defaultUserPassHash = hashVaultPassword('Kestrel@2026');

  const tx = sqlite.transaction(() => {
    const insertEmp = sqlite.prepare(
      `INSERT INTO employees (
         employee_code, first_name, last_name, email, phone, dob, gender,
         designation, department_id, company_level, reporting_manager_id,
         date_of_joining, employment_status, rbac_role
       ) VALUES (?, ?, ?, ?, ?, ?, 'PREFER_NOT_TO_SAY', ?, ?, ?, ?, ?, 'ACTIVE', 'EMPLOYEE')`
    );

    const insertLeave = sqlite.prepare(
      `INSERT INTO leave_balances (employee_id, sick_leave, casual_leave, earned_leave)
       VALUES (?, ?, ?, ?)`
    );

    const insertLeadership = sqlite.prepare(
      `INSERT INTO leadership_roles (
         employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
       ) VALUES (?, 0, 0, 0, ?)`
    );

    const markManager = sqlite.prepare(
      `INSERT INTO leadership_roles (employee_id, reporting_manager, performance_reviewer)
       VALUES (?, 1, 1)
       ON CONFLICT(employee_id) DO UPDATE SET reporting_manager = 1, updated_at = CURRENT_TIMESTAMP`
    );

    const insertSalary = sqlite.prepare(
      `INSERT INTO salary_structures (
         employee_id, base_salary, hra, special_allowances, pf_deduction, tax_deduction, net_payable,
         account_holder_name, bank_name, account_number_encrypted, account_number_masked,
         ifsc_routing_code, ifsc_code, tax_pan_ssn_encrypted, tax_pan_ssn_masked, pan_number,
         uan_number, uan_number_encrypted, uan_number_masked, bank_verification_status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED')`
    );

    const insertVault = sqlite.prepare(
      `INSERT INTO document_vault_folders (folder_id, employee_id, encryption_hash, is_locked)
       VALUES (?, ?, ?, 1)`
    );

    const insertUser = sqlite.prepare(
      `INSERT OR IGNORE INTO users (employee_id, display_name, email, password_hash, role, is_active)
       VALUES (?, ?, ?, ?, 'EMPLOYEE', 1)`
    );

    const importedCodes: string[] = [];

    for (const row of validRows) {
      const dobIso = row.dobIso!;
      const empInfo = insertEmp.run(
        row.employeeCode,
        row.firstName,
        row.lastName,
        row.email,
        row.phone,
        dobIso,
        row.designation,
        row.departmentId!,
        row.companyLevel,
        row.reportingManagerId,
        row.joiningDate
      );
      const empId = Number(empInfo.lastInsertRowid);

      insertLeave.run(
        empId,
        policy.sickLeaveQuota,
        policy.casualLeaveQuota,
        policy.earnedLeaveQuota
      );

      insertLeadership.run(empId, row.reportingManagerId);
      if (row.reportingManagerId) {
        markManager.run(row.reportingManagerId);
      }

      const hra = computeDefaultHra(row.baseSalary);
      const specialAllowances = Math.round(row.baseSalary * 0.1);
      const pfDeduction = Math.round((row.baseSalary * policy.epfEmployeePct) / 100);
      const pt = policy.professionalTaxEnabled ? policy.professionalTaxMonthly : 0;
      const comp = calculateCompensation({
        baseSalary: row.baseSalary,
        hra,
        specialAllowances,
        pfDeduction,
        taxDeduction: pt,
      });

      const holderName = `${row.firstName} ${row.lastName}`;
      const accEncrypted = encryptSensitiveField(row.accountNumberRaw);
      const accMasked = maskBankAccountNumber(row.accountNumberRaw);
      const panEncrypted = encryptSensitiveField(row.panNumber);
      const generatedUan = `10199${String(empId).padStart(7, '0')}`;
      const uanMasked = maskUanNumber(generatedUan);

      insertSalary.run(
        empId,
        row.baseSalary,
        hra,
        specialAllowances,
        pfDeduction,
        pt,
        comp.netPayable,
        holderName,
        row.bankName,
        accEncrypted,
        accMasked,
        row.ifscCode,
        row.ifscCode,
        panEncrypted,
        row.panNumber,
        row.panNumber,
        uanMasked,
        encryptSensitiveField(generatedUan),
        uanMasked
      );

      const vaultPassword = formatDobToVaultPassword(dobIso);
      const vaultHash = hashVaultPassword(vaultPassword);
      insertVault.run(`VLT-${row.employeeCode}`, empId, vaultHash);

      insertUser.run(empId, holderName, row.email, defaultUserPassHash);
      importedCodes.push(row.employeeCode);
    }

    return {
      importedCount: importedCodes.length,
      skippedCount,
      importedEmployeeCodes: importedCodes,
    };
  });

  return tx();
}

/**
 * Clean Handover Utility: atomically wipes sample operational employee records so a client can
 * immediately import their live workforce via Bulk CSV Import, while preserving departments,
 * company_settings, policy_configurations, immutable audit_logs, and the signed-in admin account.
 */
export function clearSampleDataTransaction(
  sqlite: Database.Database,
  keepUserId: number
): { removedEmployees: number } {
  const tx = sqlite.transaction(() => {
    const empCount = (
      sqlite.prepare('SELECT COUNT(*) AS cnt FROM employees').get() as { cnt: number }
    ).cnt;

    sqlite.prepare('DELETE FROM document_blobs').run();
    sqlite.prepare('DELETE FROM document_vault_folders').run();
    sqlite.prepare('DELETE FROM employee_documents').run();
    sqlite.prepare('DELETE FROM offer_letters').run();
    sqlite.prepare('DELETE FROM leadership_roles').run();
    sqlite.prepare('DELETE FROM offboarding_records').run();
    sqlite.prepare('DELETE FROM kpis').run();
    sqlite.prepare('DELETE FROM performance_reviews').run();
    sqlite.prepare('DELETE FROM software_licenses').run();
    sqlite.prepare('DELETE FROM company_assets').run();
    sqlite.prepare('DELETE FROM reimbursement_claims').run();
    sqlite.prepare('DELETE FROM payslips').run();
    sqlite.prepare('DELETE FROM salary_structures').run();
    sqlite.prepare('DELETE FROM leave_requests').run();
    sqlite.prepare('DELETE FROM leave_balances').run();
    sqlite.prepare('DELETE FROM attendance_logs').run();

    // Detach kept admin user from sample employee row, remove other sample users, wipe employees
    sqlite.prepare('UPDATE users SET employee_id = NULL WHERE user_id = ?').run(keepUserId);
    sqlite.prepare('DELETE FROM users WHERE user_id != ?').run(keepUserId);
    sqlite.prepare('DELETE FROM employees').run();

    return { removedEmployees: empCount };
  });

  return tx();
}

export function mountGovernanceRoutes(router: Router, sqlite: Database.Database): void {
  // =========================================================================
  // PUBLIC BRANDING ENDPOINT (USED BY LOGIN SCREEN BEFORE AUTH)
  // =========================================================================
  router.get('/settings/public', (_req, res: Response) => {
    const settings = getCompanySettings(sqlite);
    res.json({
      companyName: settings.companyName,
      legalEntityName: settings.legalEntityName,
      brandAccentColor: settings.brandAccentColor,
    });
  });

  // =========================================================================
  // AUTHENTICATION & DEMO QUICK-SWITCHER
  // =========================================================================
  router.post('/auth/login', (req: AuthenticatedRequest, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid login credentials.' });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const userRow = sqlite
      .prepare(
        'SELECT user_id, display_name, email, password_hash, role, is_active FROM users WHERE LOWER(email) = ?'
      )
      .get(email) as
      | {
          user_id: number;
          display_name: string;
          email: string;
          password_hash: string;
          role: AuthRole;
          is_active: number;
        }
      | undefined;

    if (!userRow || !userRow.is_active || !verifyVaultPassword(parsed.data.password, userRow.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const session = createUserSession(sqlite, userRow.user_id, {
      ipAddress: extractClientIp(req),
      userAgent: req.header('user-agent') ?? 'unknown',
    });
    const user = loadAuthUserById(sqlite, userRow.user_id);

    writeAuditLog(sqlite, {
      actorUserId: userRow.user_id,
      actorName: userRow.display_name,
      actorRole: userRow.role,
      module: 'AUTH',
      actionType: 'LOGIN',
      targetEntity: userRow.email,
      changeSummary: `Signed in via email/password portal (${userRow.role}).`,
      ipAddress: extractClientIp(req),
    });

    res.json({ token: session.token, expiresAt: session.expiresAt, user });
  });

  router.post('/auth/demo-login', (req: AuthenticatedRequest, res: Response) => {
    const parsed = demoLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Select a valid demo role.' });
      return;
    }

    const userRow = sqlite
      .prepare(
        'SELECT user_id, display_name, email, role FROM users WHERE role = ? AND is_active = 1 ORDER BY user_id ASC LIMIT 1'
      )
      .get(parsed.data.role) as
      | { user_id: number; display_name: string; email: string; role: AuthRole }
      | undefined;

    if (!userRow) {
      res.status(404).json({ error: `No active user account found for role ${parsed.data.role}.` });
      return;
    }

    const session = createUserSession(sqlite, userRow.user_id, {
      ipAddress: extractClientIp(req),
      userAgent: req.header('user-agent') ?? 'unknown',
    });
    const user = loadAuthUserById(sqlite, userRow.user_id);

    writeAuditLog(sqlite, {
      actorUserId: userRow.user_id,
      actorName: userRow.display_name,
      actorRole: userRow.role,
      module: 'AUTH',
      actionType: 'DEMO_ROLE_LOGIN',
      targetEntity: userRow.email,
      changeSummary: `Authenticated via Demo Handover Role Switcher as ${userRow.role}.`,
      ipAddress: extractClientIp(req),
    });

    res.json({ token: session.token, expiresAt: session.expiresAt, user });
  });

  router.get('/auth/me', (req: AuthenticatedRequest, res: Response) => {
    res.json({ user: req.authUser });
  });

  router.post('/auth/logout', (req: AuthenticatedRequest, res: Response) => {
    if (req.rawSessionToken) {
      revokeSessionToken(sqlite, req.rawSessionToken);
    }
    if (req.authUser) {
      writeAuditLog(sqlite, {
        req,
        module: 'AUTH',
        actionType: 'LOGOUT',
        targetEntity: req.authUser.email,
        changeSummary: 'Signed out and revoked active session token.',
      });
    }
    res.json({ loggedOut: true });
  });

  // =========================================================================
  // BULK EMPLOYEE CSV ONBOARDING (HR / ADMIN ONLY)
  // =========================================================================
  router.get(
    '/employees/bulk-import/template',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
      const csv = buildBulkImportTemplateCsv();
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="employee_import_template.csv"');
      res.setHeader('Cache-Control', 'no-store');
      res.send(csv);
    }
  );

  router.post(
    '/employees/bulk-import/preview',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const parsed = bulkCsvSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid CSV payload.' });
        return;
      }

      const context = buildBulkValidationContext(sqlite);
      const rows = validateBulkImportRows(parsed.data.csvText, context);
      const validCount = rows.filter((r) => r.isValid).length;

      res.json({
        totalRows: rows.length,
        validCount,
        invalidCount: rows.length - validCount,
        rows: rows.map((r) => ({
          rowNumber: r.rowNumber,
          employeeCode: r.employeeCode,
          firstName: r.firstName,
          lastName: r.lastName,
          email: r.email,
          phone: r.phone,
          dobDdmmyyyy: r.dobDdmmyyyy,
          dobIso: r.dobIso,
          designation: r.designation,
          department: r.department,
          companyLevel: r.companyLevel,
          managerEmail: r.managerEmail,
          joiningDate: r.joiningDate,
          baseSalary: r.baseSalary,
          bankName: r.bankName,
          accountNumberMasked: r.accountNumberMasked,
          ifscCode: r.ifscCode,
          panNumber: r.panNumber,
          isValid: r.isValid,
          errors: r.errors,
        })),
      });
    }
  );

  router.post(
    '/employees/bulk-import/commit',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const parsed = bulkCsvSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid CSV payload.' });
        return;
      }

      try {
        const result = commitBulkImportTransaction(sqlite, parsed.data.csvText);
        writeAuditLog(sqlite, {
          req,
          module: 'EMPLOYEES',
          actionType: 'BULK_CSV_IMPORT',
          targetEntity: `${result.importedCount} employee records`,
          changeSummary: `Imported ${result.importedCount} employees (${result.importedEmployeeCodes.join(', ')}) with leave balances, AES-256 encrypted bank/PAN/UAN structures, and DDMMYYYY vault folders. Skipped ${result.skippedCount} invalid rows.`,
        });
        res.status(201).json(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'NO_VALID_ROWS') {
          res.status(400).json({ error: 'No valid rows found in CSV to import. Fix highlighted errors first.' });
          return;
        }
        console.error('[Bulk CSV Import Error]', err);
        res.status(500).json({ error: 'Bulk CSV import transaction failed and was rolled back.' });
      }
    }
  );

  // =========================================================================
  // TAB 10: COMPANY SETTINGS, INDIAN STATUTORY RULES & AUDIT LOGS
  // =========================================================================
  router.get(
    '/settings/company',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
      res.json(getCompanySettings(sqlite));
    }
  );

  router.put(
    '/settings/company',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const parsed = companySettingsUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid company profile.' });
        return;
      }

      const d = parsed.data;
      sqlite
        .prepare(
          `UPDATE company_settings
           SET company_name = ?, legal_entity_name = ?, registered_address = ?,
               gstin = ?, tan_number = ?, pf_establishment_code = ?,
               brand_accent_color = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = 1`
        )
        .run(
          d.companyName,
          d.legalEntityName,
          d.registeredAddress,
          d.gstin,
          d.tanNumber,
          d.pfEstablishmentCode,
          d.brandAccentColor
        );

      writeAuditLog(sqlite, {
        req,
        module: 'SETTINGS',
        actionType: 'UPDATE_COMPANY_PROFILE',
        targetEntity: d.companyName,
        changeSummary: `Updated company branding ("${d.companyName}"), legal entity ("${d.legalEntityName}"), GSTIN ${d.gstin}, TAN ${d.tanNumber}, PF ${d.pfEstablishmentCode}.`,
      });

      res.json(getCompanySettings(sqlite));
    }
  );

  router.get(
    '/settings/policies',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER', 'EMPLOYEE'),
    (_req: AuthenticatedRequest, res: Response) => {
      res.json(getPolicyConfiguration(sqlite));
    }
  );

  router.put(
    '/settings/policies',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const parsed = policyUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid policy settings.' });
        return;
      }

      const d = parsed.data;
      sqlite
        .prepare(
          `UPDATE policy_configurations
           SET casual_leave_quota = ?, sick_leave_quota = ?, earned_leave_quota = ?,
               epf_employee_pct = ?, epf_employer_pct = ?, esi_enabled = ?,
               esi_wage_threshold = ?, esi_employee_pct = ?, esi_employer_pct = ?,
               professional_tax_enabled = ?, professional_tax_monthly = ?,
               holidays_json = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = 1`
        )
        .run(
          d.casualLeaveQuota,
          d.sickLeaveQuota,
          d.earnedLeaveQuota,
          d.epfEmployeePct,
          d.epfEmployerPct,
          d.esiEnabled ? 1 : 0,
          d.esiWageThreshold,
          d.esiEmployeePct,
          d.esiEmployerPct,
          d.professionalTaxEnabled ? 1 : 0,
          d.professionalTaxMonthly,
          JSON.stringify(d.holidays)
        );

      writeAuditLog(sqlite, {
        req,
        module: 'SETTINGS',
        actionType: 'UPDATE_STATUTORY_POLICIES',
        targetEntity: 'policy_configurations#1',
        changeSummary: `Updated leave quotas (CL ${d.casualLeaveQuota}, SL ${d.sickLeaveQuota}, EL ${d.earnedLeaveQuota}), EPF ${d.epfEmployeePct}%/${d.epfEmployerPct}%, ESI ${d.esiEnabled ? `₹${d.esiWageThreshold}` : 'OFF'}, PT ${d.professionalTaxEnabled ? `₹${d.professionalTaxMonthly}/mo` : 'OFF'}, and ${d.holidays.length} holidays.`,
      });

      res.json(getPolicyConfiguration(sqlite));
    }
  );

  router.post(
    '/settings/clear-sample-data',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const parsed = clearSampleSchema.safeParse(req.body);
      if (!parsed.success || parsed.data.confirmationPhrase !== 'CLEAR SAMPLE DATA') {
        res.status(400).json({
          error: 'Type "CLEAR SAMPLE DATA" exactly to confirm wiping sample records.',
        });
        return;
      }

      const result = clearSampleDataTransaction(sqlite, req.authUser!.userId);
      writeAuditLog(sqlite, {
        req,
        module: 'SETTINGS',
        actionType: 'CLEAR_SAMPLE_DATA',
        targetEntity: 'Workspace Reset',
        changeSummary: `Cleared ${result.removedEmployees} sample employee profiles and operational records to prepare workspace for live company import.`,
      });

      res.json({ cleared: true, ...result });
    }
  );

  router.get(
    '/audit-logs',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const moduleFilter = typeof req.query.module === 'string' ? req.query.module.trim().toUpperCase() : '';
      const roleFilter = typeof req.query.role === 'string' ? req.query.role.trim().toUpperCase() : '';
      const limit = Math.min(300, Math.max(10, Number(req.query.limit) || 120));

      const where: string[] = [];
      const params: unknown[] = [];

      if (search) {
        const pattern = `%${search}%`;
        where.push(
          `(actor_name LIKE ? OR action_type LIKE ? OR target_entity LIKE ? OR change_summary LIKE ? OR ip_address LIKE ?)`
        );
        params.push(pattern, pattern, pattern, pattern, pattern);
      }
      if (moduleFilter && moduleFilter !== 'ALL') {
        where.push('module = ?');
        params.push(moduleFilter);
      }
      if (roleFilter && roleFilter !== 'ALL') {
        where.push('actor_role = ?');
        params.push(roleFilter);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = sqlite
        .prepare(
          `SELECT id, actor_user_id AS actorUserId, actor_name AS actorName, actor_role AS actorRole,
                  module, action_type AS actionType, target_entity AS targetEntity,
                  change_summary AS changeSummary, ip_address AS ipAddress, created_at AS createdAt
           FROM audit_logs
           ${whereSql}
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(...params, limit);

      res.json(rows);
    }
  );

  router.get(
    '/audit-logs/export-csv',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
      const moduleFilter = typeof req.query.module === 'string' ? req.query.module.trim().toUpperCase() : '';
      const hasModule = moduleFilter && moduleFilter !== 'ALL';

      const rows = sqlite
        .prepare(
          `SELECT id, actor_name AS actorName, actor_role AS actorRole, module,
                  action_type AS actionType, target_entity AS targetEntity,
                  change_summary AS changeSummary, ip_address AS ipAddress, created_at AS createdAt
           FROM audit_logs
           ${hasModule ? 'WHERE module = ?' : ''}
           ORDER BY id DESC
           LIMIT 1000`
        )
        .all(...(hasModule ? [moduleFilter] : [])) as Array<{
        id: number;
        createdAt: string;
        actorName: string;
        actorRole: string;
        module: string;
        actionType: string;
        targetEntity: string;
        changeSummary: string;
        ipAddress: string;
      }>;

      const csv = buildAuditLogCsv(rows);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="kestrel_audit_logs_${stamp}.csv"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(csv);
    }
  );
}

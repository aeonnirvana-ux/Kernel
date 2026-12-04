import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq, like, or, sql } from 'drizzle-orm';
import type Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.ts';
import {
  calculateAttendanceMetrics,
  calculateCompensation,
  canCompleteOffboarding,
  computeInclusiveLeaveDays,
  encryptSensitiveField,
  formatDobToVaultPassword,
  generateNextEmployeeCode,
  hashVaultPassword,
  isSafeDocumentUrl,
  isValidIfscCode,
  isValidPanNumber,
  isValidUanNumber,
  maskBankAccountNumber,
  maskSensitiveIdentifier,
  maskUanNumber,
} from '../utils/hrisLogic.ts';
import crypto from 'node:crypto';
import {
  ALL_DOC_TYPES,
  mountExtendedRoutes,
  persistUploadedFile,
} from './extendedRoutes.ts';
import {
  applyPayoutWebhookUpdate,
  disbursePayslipsViaGateway,
  exportCorporateNeftCsvForPeriod,
  getPayoutGatewayStatus,
  verifyEmployeeBankAccount,
  verifyPayoutWebhookRequest,
} from './payoutGateway.ts';
import {
  createAuthMiddleware,
  getAssignedRevieweeIds,
  getDirectReportIds,
  isHrOrAdmin,
  requireRoles,
  saveDocumentBlob,
  writeAuditLog,
  type AuthenticatedRequest,
} from './enterpriseSecurity.ts';
import { getPolicyConfiguration, mountGovernanceRoutes } from './governanceRoutes.ts';

const PENNY_DROP_PROOF_SECRET = crypto.randomBytes(32);

function signPennyDropProof(payload: {
  employeeId: number;
  ifscCode: string;
  accountMasked: string;
  contactId: string | null;
  fundAccountId: string | null;
}): string {
  const data = `${payload.employeeId}|${payload.ifscCode}|${payload.accountMasked}|${payload.contactId ?? ''}|${payload.fundAccountId ?? ''}`;
  return crypto.createHmac('sha256', PENNY_DROP_PROOF_SECRET).update(data).digest('hex');
}

function verifyPennyDropProof(
  payload: {
    employeeId: number;
    ifscCode: string;
    accountMasked: string;
    contactId: string | null;
    fundAccountId: string | null;
  },
  proof?: string | null
): boolean {
  if (!proof) return false;
  const expected = signPennyDropProof(payload);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(proof.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface ApiDeps {
  sqlite: Database.Database;
  db: BetterSQLite3Database<typeof schema>;
  uploadsDir?: string;
}

const uploadedOnboardingDocSchema = z.object({
  docType: z.enum(ALL_DOC_TYPES),
  fileName: z.string().trim().min(1).max(160),
  mimeType: z.string().trim().min(1).max(80),
  base64Data: z.string().min(4),
});

const employeeCreateSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required').max(80),
  lastName: z.string().trim().min(1, 'Last name is required').max(80),
  email: z.string().trim().email('Valid work email is required').max(150),
  phone: z.string().trim().min(5, 'Phone number is required').max(30),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'DOB must be YYYY-MM-DD'),
  gender: z.enum(['MALE', 'FEMALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY']),
  designation: z.string().trim().min(2, 'Designation is required').max(120),
  departmentId: z.coerce.number().int().positive('Department is required'),
  companyLevel: z.enum(['L1', 'L2', 'L3', 'L4', 'L5', 'L6']),
  reportingManagerId: z.coerce.number().int().positive().nullable().optional(),
  dateOfJoining: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of joining must be YYYY-MM-DD'),
  employmentStatus: z.enum(['ACTIVE', 'ON_NOTICE', 'EXITED']).default('ACTIVE'),
  rbacRole: z.enum(['ADMIN', 'HR_MANAGER', 'TEAM_LEAD', 'EMPLOYEE']).default('EMPLOYEE'),
  sourceOfferId: z.coerce.number().int().positive().nullable().optional(),
  documents: z.array(uploadedOnboardingDocSchema).max(12).optional(),
});

const employeeUpdateSchema = employeeCreateSchema.omit({ documents: true, sourceOfferId: true }).partial();

const documentCreateSchema = z.object({
  docType: z.enum(ALL_DOC_TYPES),
  documentName: z.string().trim().min(2).max(160),
  fileUrl: z
    .string()
    .trim()
    .min(1)
    .refine(isSafeDocumentUrl, 'Document URL must be a valid https://, http://, or relative / path'),
  remarks: z.string().trim().max(300).optional().nullable(),
});

const documentVerifySchema = z.object({
  verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
  verifiedBy: z.coerce.number().int().positive().optional().nullable(),
  remarks: z.string().trim().max(300).optional().nullable(),
});

const attendanceCreateSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  attendanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checkIn: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  checkOut: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  workMode: z.enum(['ONSITE', 'REMOTE', 'HYBRID']),
  status: z.enum(['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE']).optional(),
  notes: z.string().trim().max(250).optional().nullable(),
});

const leaveRequestCreateSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  leaveType: z.enum(['SICK', 'CASUAL', 'EARNED']),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(3, 'Reason is required').max(300),
});

const leaveDecisionSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
  reviewedBy: z.coerce.number().int().positive().optional().nullable(),
  managerRemarks: z.string().trim().max(300).optional().nullable(),
});

const salaryStructureSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  baseSalary: z.coerce.number().min(0),
  hra: z.coerce.number().min(0),
  specialAllowances: z.coerce.number().min(0),
  pfDeduction: z.coerce.number().min(0),
  taxDeduction: z.coerce.number().min(0),
  accountHolderName: z.string().trim().min(2, 'Account holder name is required').max(120).optional(),
  bankName: z.string().trim().min(2, 'Bank name is required').max(120),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, 'Account number must be 6 to 20 digits')
    .optional(),
  ifscRoutingCode: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(isValidIfscCode, 'IFSC Code must be 11 uppercase characters (e.g., HDFC0001234)'),
  taxPanSsn: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(isValidPanNumber, 'PAN must be 10 uppercase characters (e.g., ABCDE1234F)')
    .optional(),
  uanNumber: z
    .string()
    .trim()
    .refine(isValidUanNumber, 'UAN / PF number must be exactly 12 digits')
    .optional()
    .nullable(),
  verificationProof: z
    .object({
      contactId: z.string().nullable(),
      fundAccountId: z.string().nullable(),
      signature: z.string().min(16),
    })
    .optional()
    .nullable(),
});

const verifyBankSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  accountHolderName: z.string().trim().min(2).max(120).optional(),
  bankName: z.string().trim().min(2).max(120).optional(),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, 'Account number must be 6 to 20 digits')
    .optional(),
  ifscCode: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(isValidIfscCode, 'IFSC Code must be 11 uppercase characters (e.g., HDFC0001234)')
    .optional(),
});

const disburseGatewaySchema = z.object({
  month: z.coerce.number().int().min(1).max(12),
  year: z.coerce.number().int().min(2020).max(2040),
  payoutMode: z.enum(['IMPS', 'NEFT', 'RTGS']).default('IMPS'),
  payslipIds: z.array(z.coerce.number().int().positive()).max(500).optional(),
});

const payrollRunSchema = z.object({
  month: z.coerce.number().int().min(1).max(12),
  year: z.coerce.number().int().min(2020).max(2040),
});

const payslipStatusSchema = z.object({
  paymentStatus: z.enum(['DRAFT', 'PROCESSED', 'PAID']),
});

const reimbursementCreateSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  category: z.enum(['TRAVEL', 'EQUIPMENT', 'MEALS', 'LEARNING', 'INTERNET', 'OTHER']),
  amount: z.coerce.number().positive(),
  claimDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().trim().min(3).max(300),
});

const reimbursementUpdateSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'PAID', 'REJECTED']),
});

const assetCreateSchema = z.object({
  assetTag: z.string().trim().min(3).max(40),
  category: z.enum(['LAPTOP', 'MONITOR', 'ID_CARD', 'PHONE', 'ACCESSORY']),
  modelName: z.string().trim().min(2).max(120),
  serialNumber: z.string().trim().min(3).max(80),
  assignedToEmployeeId: z.coerce.number().int().positive().nullable().optional(),
  conditionStatus: z.enum(['EXCELLENT', 'GOOD', 'FAIR', 'NEEDS_REPAIR', 'RETIRED']).default('EXCELLENT'),
});

const assetUpdateSchema = z.object({
  assignedToEmployeeId: z.coerce.number().int().positive().nullable().optional(),
  conditionStatus: z.enum(['EXCELLENT', 'GOOD', 'FAIR', 'NEEDS_REPAIR', 'RETIRED']).optional(),
  allocationStatus: z.enum(['ASSIGNED', 'AVAILABLE', 'RETURNED', 'MAINTENANCE']).optional(),
});

const licenseCreateSchema = z.object({
  softwareName: z.string().trim().min(2).max(100),
  vendor: z.string().trim().min(2).max(100),
  licenseKey: z.string().trim().min(4).max(80),
  monthlyCost: z.coerce.number().min(0),
  assignedToEmployeeId: z.coerce.number().int().positive().nullable().optional(),
});

const licenseUpdateSchema = z.object({
  assignedToEmployeeId: z.coerce.number().int().positive().nullable().optional(),
  status: z.enum(['ACTIVE', 'REVOKED', 'AVAILABLE']).optional(),
});

const rbacUpdateSchema = z.object({
  rbacRole: z.enum(['ADMIN', 'HR_MANAGER', 'TEAM_LEAD', 'EMPLOYEE']),
});

const reviewCreateSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  reviewerId: z.coerce.number().int().positive(),
  cycleName: z.string().trim().min(2).max(60),
  cycleType: z.enum(['QUARTERLY', 'ANNUAL']),
  kpiScore: z.coerce.number().min(1).max(5),
  selfReviewNotes: z.string().trim().min(3).max(1000),
  managerFeedback: z.string().trim().min(3).max(1000),
  promotionRecommended: z.boolean().default(false),
  status: z.enum(['DRAFT', 'SUBMITTED', 'FINALIZED']).default('SUBMITTED'),
  kpis: z
    .array(
      z.object({
        title: z.string().trim().min(2).max(120),
        targetMetric: z.string().trim().min(1).max(80),
        achievedMetric: z.string().trim().min(1).max(80),
        weightPct: z.coerce.number().int().min(1).max(100),
        score: z.coerce.number().min(1).max(5),
      })
    )
    .optional(),
});

const reviewUpdateSchema = z.object({
  kpiScore: z.coerce.number().min(1).max(5).optional(),
  selfReviewNotes: z.string().trim().min(3).max(1000).optional(),
  managerFeedback: z.string().trim().min(3).max(1000).optional(),
  promotionRecommended: z.boolean().optional(),
  status: z.enum(['DRAFT', 'SUBMITTED', 'FINALIZED']).optional(),
});

const offboardingCreateSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  exitType: z.enum(['RESIGNATION', 'TERMINATION', 'RETIREMENT']),
  resignationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lastWorkingDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  exitReason: z.string().trim().min(3).max(500),
});

const offboardingClearanceSchema = z.object({
  itClearance: z.boolean().optional(),
  financeClearance: z.boolean().optional(),
  adminClearance: z.boolean().optional(),
});

function parseId(param: string): number | null {
  const n = Number(param);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sendSqlError(res: Response, err: unknown, fallback = 'Operation failed'): void {
  const message = err instanceof Error ? err.message : fallback;
  if (message.includes('UNIQUE constraint failed')) {
    res.status(409).json({ error: 'A record with this unique identifier already exists.' });
    return;
  }
  if (message.includes('FOREIGN KEY constraint failed')) {
    res.status(400).json({ error: 'Referenced record does not exist or cannot be removed.' });
    return;
  }
  console.error('[HRIS API Error]', err);
  res.status(500).json({ error: fallback });
}

export function runMonthlyPayrollBatchTransaction(
  sqlite: Database.Database,
  month: number,
  year: number
): { createdCount: number; skippedCount: number; month: number; year: number } {
  const runBatch = sqlite.transaction(() => {
    const eligible = sqlite
      .prepare(
        `SELECT s.employee_id, s.base_salary, s.hra, s.special_allowances, s.pf_deduction, s.tax_deduction,
                COALESCE(NULLIF(TRIM(s.account_holder_name), ''), e.first_name || ' ' || e.last_name) AS account_holder_name,
                s.bank_name, s.account_number_masked, s.ifsc_routing_code, s.tax_pan_ssn_masked, s.uan_number
         FROM salary_structures s
         INNER JOIN employees e ON e.id = s.employee_id
         WHERE e.employment_status IN ('ACTIVE', 'ON_NOTICE')`
      )
      .all() as Array<{
      employee_id: number;
      base_salary: number;
      hra: number;
      special_allowances: number;
      pf_deduction: number;
      tax_deduction: number;
      account_holder_name: string;
      bank_name: string;
      account_number_masked: string;
      ifsc_routing_code: string;
      tax_pan_ssn_masked: string;
      uan_number: string | null;
    }>;

    const insertStmt = sqlite.prepare(
      `INSERT OR IGNORE INTO payslips (
         employee_id, month, year, gross_earnings, total_deductions, net_payable, payment_status,
         account_holder_name, bank_name, account_number_masked, ifsc_routing_code, pan_number, uan_number
       ) VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?)`
    );

    let createdCount = 0;
    let skippedCount = 0;

    for (const emp of eligible) {
      const comp = calculateCompensation({
        baseSalary: emp.base_salary,
        hra: emp.hra,
        specialAllowances: emp.special_allowances,
        pfDeduction: emp.pf_deduction,
        taxDeduction: emp.tax_deduction,
      });
      const result = insertStmt.run(
        emp.employee_id,
        month,
        year,
        comp.grossEarnings,
        comp.totalDeductions,
        comp.netPayable,
        emp.account_holder_name,
        emp.bank_name,
        emp.account_number_masked,
        emp.ifsc_routing_code,
        emp.tax_pan_ssn_masked,
        emp.uan_number
      );
      if (result.changes > 0) createdCount += 1;
      else skippedCount += 1;
    }

    return { createdCount, skippedCount, month, year };
  });

  return runBatch();
}

export function completeOffboardingTransaction(
  sqlite: Database.Database,
  offboardingId: number
): { completed: true; employeeId: number; assetsReturned: number; licensesRevoked: number } {
  const tx = sqlite.transaction((id: number) => {
    const record = sqlite
      .prepare(
        `SELECT id, employee_id, it_clearance, finance_clearance, admin_clearance, status
         FROM offboarding_records WHERE id = ?`
      )
      .get(id) as
      | {
          id: number;
          employee_id: number;
          it_clearance: number;
          finance_clearance: number;
          admin_clearance: number;
          status: string;
        }
      | undefined;

    if (!record) {
      throw new Error('NOT_FOUND');
    }
    if (record.status === 'COMPLETED') {
      throw new Error('ALREADY_COMPLETED');
    }
    if (
      !canCompleteOffboarding({
        itClearance: record.it_clearance,
        financeClearance: record.finance_clearance,
        adminClearance: record.admin_clearance,
      })
    ) {
      throw new Error('CLEARANCE_INCOMPLETE');
    }

    const nowIso = new Date().toISOString();

    sqlite
      .prepare(
        `UPDATE offboarding_records
         SET status = 'COMPLETED', completed_at = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(nowIso, id);

    sqlite
      .prepare(
        `UPDATE employees
         SET employment_status = 'EXITED', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(record.employee_id);

    const assetsResult = sqlite
      .prepare(
        `UPDATE company_assets
         SET assigned_to_employee_id = NULL,
             allocation_status = 'RETURNED',
             updated_at = CURRENT_TIMESTAMP
         WHERE assigned_to_employee_id = ?`
      )
      .run(record.employee_id);

    const licensesResult = sqlite
      .prepare(
        `UPDATE software_licenses
         SET assigned_to_employee_id = NULL,
             status = 'REVOKED',
             updated_at = CURRENT_TIMESTAMP
         WHERE assigned_to_employee_id = ? AND status = 'ACTIVE'`
      )
      .run(record.employee_id);

    sqlite
      .prepare(
        `UPDATE leave_balances
         SET sick_leave = 0, casual_leave = 0, earned_leave = 0, updated_at = CURRENT_TIMESTAMP
         WHERE employee_id = ?`
      )
      .run(record.employee_id);

    return {
      completed: true as const,
      employeeId: record.employee_id,
      assetsReturned: assetsResult.changes,
      licensesRevoked: licensesResult.changes,
    };
  });

  return tx(offboardingId);
}

export function decideLeaveRequestTransaction(
  sqlite: Database.Database,
  requestId: number,
  decision: { status: 'APPROVED' | 'REJECTED'; reviewedBy?: number | null; managerRemarks?: string | null }
) {
  const tx = sqlite.transaction(() => {
    const reqRow = sqlite
      .prepare(
        `SELECT id, employee_id, leave_type, days_count, status
         FROM leave_requests WHERE id = ?`
      )
      .get(requestId) as
      | {
          id: number;
          employee_id: number;
          leave_type: 'SICK' | 'CASUAL' | 'EARNED';
          days_count: number;
          status: string;
        }
      | undefined;

    if (!reqRow) {
      throw new Error('NOT_FOUND');
    }
    if (reqRow.status !== 'PENDING') {
      throw new Error('ALREADY_DECIDED');
    }

    if (decision.status === 'APPROVED') {
      const balance = sqlite
        .prepare(
          `SELECT sick_leave, casual_leave, earned_leave FROM leave_balances WHERE employee_id = ?`
        )
        .get(reqRow.employee_id) as
        | { sick_leave: number; casual_leave: number; earned_leave: number }
        | undefined;

      if (!balance) {
        throw new Error('NO_BALANCE');
      }

      const columnMap = {
        SICK: { col: 'sick_leave', current: balance.sick_leave },
        CASUAL: { col: 'casual_leave', current: balance.casual_leave },
        EARNED: { col: 'earned_leave', current: balance.earned_leave },
      } as const;

      const target = columnMap[reqRow.leave_type];
      if (target.current < reqRow.days_count) {
        throw new Error('INSUFFICIENT_BALANCE');
      }

      sqlite
        .prepare(
          `UPDATE leave_balances
           SET ${target.col} = ${target.col} - ?, updated_at = CURRENT_TIMESTAMP
           WHERE employee_id = ?`
        )
        .run(reqRow.days_count, reqRow.employee_id);
    }

    sqlite
      .prepare(
        `UPDATE leave_requests
         SET status = ?, reviewed_by = ?, manager_remarks = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(decision.status, decision.reviewedBy ?? null, decision.managerRemarks ?? null, requestId);

    return sqlite.prepare('SELECT * FROM leave_requests WHERE id = ?').get(requestId);
  });

  return tx();
}

export function createApiRouter({ sqlite, db, uploadsDir = './data/uploads' }: ApiDeps): Router {
  const router = Router();

  // Global authentication middleware (allows only login, demo-login, public branding, and payout webhook)
  router.use(createAuthMiddleware(sqlite));

  // Mount Auth, Bulk CSV Import, Company Settings, Indian Policies & Immutable Audit Log routes
  mountGovernanceRoutes(router, sqlite);
  mountExtendedRoutes(router, sqlite, uploadsDir);

  // =========================================================================
  // TAB 1: EMPLOYEE DASHBOARD (SQL AGGREGATIONS & KPIs, ROLE-SCOPED)
  // =========================================================================
  router.get('/dashboard', (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.authUser;
      let scopedIds: number[] | null = null;
      if (user?.role === 'EMPLOYEE') {
        scopedIds = user.employeeId ? [user.employeeId] : [-1];
      } else if (user?.role === 'REPORTING_MANAGER') {
        const reports = user.employeeId ? getDirectReportIds(sqlite, user.employeeId) : [];
        scopedIds = user.employeeId ? Array.from(new Set([user.employeeId, ...reports])) : [-1];
      }

      const idFilterSql = scopedIds ? `WHERE id IN (${scopedIds.map(() => '?').join(',')})` : '';
      const docFilterSql = scopedIds
        ? `WHERE employee_id IN (${scopedIds.map(() => '?').join(',')})`
        : '';
      const scopedParams = scopedIds ?? [];

      // Conditional SQL Aggregation on employees table
      const kpiRow = sqlite
        .prepare(
          `SELECT
             COUNT(*) AS totalRegistered,
             COALESCE(SUM(CASE WHEN employment_status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS totalActive,
             COALESCE(SUM(CASE WHEN employment_status = 'ON_NOTICE' THEN 1 ELSE 0 END), 0) AS totalOnNotice,
             COALESCE(SUM(CASE WHEN employment_status = 'EXITED' THEN 1 ELSE 0 END), 0) AS totalExited
           FROM employees
           ${idFilterSql}`
        )
        .get(...scopedParams) as {
        totalRegistered: number;
        totalActive: number;
        totalOnNotice: number;
        totalExited: number;
      };

      const docRow = sqlite
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN verification_status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pendingDocuments,
             COALESCE(SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END), 0) AS verifiedDocuments
           FROM employee_documents
           ${docFilterSql}`
        )
        .get(...scopedParams) as { pendingDocuments: number; verifiedDocuments: number };

      // Department Headcount Distribution via GROUP BY
      const departmentDistribution = sqlite
        .prepare(
          `SELECT
             d.id AS departmentId,
             d.code AS code,
             d.name AS department,
             COUNT(e.id) AS total,
             COALESCE(SUM(CASE WHEN e.employment_status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active,
             COALESCE(SUM(CASE WHEN e.employment_status = 'ON_NOTICE' THEN 1 ELSE 0 END), 0) AS onNotice,
             COALESCE(SUM(CASE WHEN e.employment_status = 'EXITED' THEN 1 ELSE 0 END), 0) AS exited
           FROM departments d
           LEFT JOIN employees e ON e.department_id = d.id ${scopedIds ? `AND e.id IN (${scopedIds.map(() => '?').join(',')})` : ''}
           GROUP BY d.id, d.code, d.name
           ORDER BY active DESC, d.name ASC`
        )
        .all(...scopedParams);

      // Monthly Hiring vs Attrition Trend across 2026 months using SQL GROUP BY
      const hiredRows = sqlite
        .prepare(
          `SELECT substr(date_of_joining, 1, 7) AS ym, COUNT(*) AS count
           FROM employees
           ${idFilterSql}
           GROUP BY ym`
        )
        .all(...scopedParams) as Array<{ ym: string; count: number }>;

      const exitRows = sqlite
        .prepare(
          `SELECT substr(last_working_day, 1, 7) AS ym, COUNT(*) AS count
           FROM offboarding_records
           WHERE status = 'COMPLETED' ${scopedIds ? `AND employee_id IN (${scopedIds.map(() => '?').join(',')})` : ''}
           GROUP BY ym`
        )
        .all(...scopedParams) as Array<{ ym: string; count: number }>;

      const hiredMap = new Map(hiredRows.map((r) => [r.ym, r.count]));
      const exitMap = new Map(exitRows.map((r) => [r.ym, r.count]));

      const months = [
        { ym: '2026-01', label: 'Jan' },
        { ym: '2026-02', label: 'Feb' },
        { ym: '2026-03', label: 'Mar' },
        { ym: '2026-04', label: 'Apr' },
        { ym: '2026-05', label: 'May' },
        { ym: '2026-06', label: 'Jun' },
        { ym: '2026-07', label: 'Jul' },
        { ym: '2026-08', label: 'Aug' },
        { ym: '2026-09', label: 'Sep' },
        { ym: '2026-10', label: 'Oct' },
        { ym: '2026-11', label: 'Nov' },
        { ym: '2026-12', label: 'Dec' },
      ];

      const monthlyTrends = months.map((m) => ({
        month: m.label,
        ym: m.ym,
        hired: hiredMap.get(m.ym) ?? 0,
        exited: exitMap.get(m.ym) ?? 0,
      }));

      // Actionable Pending Document Verifications queue
      const pendingVerifications = sqlite
        .prepare(
          `SELECT
             doc.id,
             doc.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             doc.doc_type AS docType,
             doc.document_name AS documentName,
             doc.file_url AS fileUrl,
             doc.verification_status AS verificationStatus,
             doc.remarks,
             doc.created_at AS createdAt
           FROM employee_documents doc
           INNER JOIN employees e ON e.id = doc.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           WHERE doc.verification_status = 'PENDING' ${scopedIds ? `AND doc.employee_id IN (${scopedIds.map(() => '?').join(',')})` : ''}
           ORDER BY doc.created_at DESC, doc.id DESC`
        )
        .all(...scopedParams);

      res.json({
        kpis: {
          totalActive: kpiRow.totalActive,
          totalOnNotice: kpiRow.totalOnNotice,
          totalExited: kpiRow.totalExited,
          totalRegistered: kpiRow.totalRegistered,
          pendingDocuments: docRow.pendingDocuments,
          verifiedDocuments: docRow.verifiedDocuments,
        },
        departmentDistribution,
        monthlyTrends,
        pendingVerifications,
      });
    } catch (err) {
      sendSqlError(res, err, 'Failed to load dashboard metrics');
    }
  });

  // =========================================================================
  // DEPARTMENTS LOOKUP
  // =========================================================================
  router.get('/departments', (_req: Request, res: Response) => {
    try {
      const rows = db.select().from(schema.departments).orderBy(asc(schema.departments.name)).all();
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to fetch departments');
    }
  });

  // =========================================================================
  // TAB 2: EMPLOYEE REGISTRATION, DIRECTORY & DOCUMENTS
  // =========================================================================
  router.get('/employees/all', (req: AuthenticatedRequest, res: Response) => {
    try {
      const onlySelf = req.authUser?.role === 'EMPLOYEE';
      const rows = sqlite
        .prepare(
          `SELECT
             e.id,
             e.employee_code AS employeeCode,
             e.first_name AS firstName,
             e.last_name AS lastName,
             e.designation,
             e.department_id AS departmentId,
             d.name AS departmentName,
             e.company_level AS companyLevel,
             e.employment_status AS employmentStatus,
             e.rbac_role AS rbacRole
           FROM employees e
           INNER JOIN departments d ON d.id = e.department_id
           ${onlySelf ? 'WHERE e.id = ?' : ''}
           ORDER BY e.employee_code ASC`
        )
        .all(...(onlySelf ? [req.authUser?.employeeId ?? -1] : []));
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load employee list');
    }
  });

  router.get('/employees', (req: AuthenticatedRequest, res: Response) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 8));
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const departmentId = Number(req.query.departmentId) || 0;
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const level = typeof req.query.level === 'string' ? req.query.level.trim() : '';
      const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : 'employeeCode';
      const sortOrder = req.query.sortOrder === 'desc' ? 'DESC' : 'ASC';

      // Strict allowlist for ORDER BY columns (SQL injection defense)
      const sortColumnMap: Record<string, string> = {
        employeeCode: 'e.employee_code',
        firstName: 'e.first_name',
        department: 'd.name',
        companyLevel: 'e.company_level',
        dateOfJoining: 'e.date_of_joining',
        employmentStatus: 'e.employment_status',
      };
      const orderCol = sortColumnMap[sortBy] ?? 'e.employee_code';

      const whereClauses: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        whereClauses.push('e.id = ?');
        params.push(req.authUser.employeeId ?? -1);
      }
      if (search) {
        const pattern = `%${search}%`;
        whereClauses.push(
          `(e.employee_code LIKE ? OR e.first_name LIKE ? OR e.last_name LIKE ? OR e.email LIKE ? OR e.designation LIKE ?)`
        );
        params.push(pattern, pattern, pattern, pattern, pattern);
      }
      if (departmentId > 0) {
        whereClauses.push('e.department_id = ?');
        params.push(departmentId);
      }
      if (['ACTIVE', 'ON_NOTICE', 'EXITED'].includes(status)) {
        whereClauses.push('e.employment_status = ?');
        params.push(status);
      }
      if (['L1', 'L2', 'L3', 'L4', 'L5', 'L6'].includes(level)) {
        whereClauses.push('e.company_level = ?');
        params.push(level);
      }

      const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

      const countRow = sqlite
        .prepare(`SELECT COUNT(*) AS total FROM employees e ${whereSql}`)
        .get(...params) as { total: number };

      const offset = (page - 1) * pageSize;
      const items = sqlite
        .prepare(
          `SELECT
             e.id,
             e.employee_code AS employeeCode,
             e.first_name AS firstName,
             e.last_name AS lastName,
             e.email,
             e.phone,
             e.dob,
             e.gender,
             e.designation,
             e.department_id AS departmentId,
             d.name AS departmentName,
             d.code AS departmentCode,
             e.company_level AS companyLevel,
             e.reporting_manager_id AS reportingManagerId,
             CASE WHEN m.id IS NOT NULL THEN m.first_name || ' ' || m.last_name ELSE NULL END AS reportingManagerName,
             e.date_of_joining AS dateOfJoining,
             e.employment_status AS employmentStatus,
             e.rbac_role AS rbacRole,
             (SELECT COUNT(*) FROM employee_documents doc WHERE doc.employee_id = e.id AND doc.verification_status = 'PENDING') AS pendingDocsCount,
             (SELECT COUNT(*) FROM employee_documents doc WHERE doc.employee_id = e.id) AS totalDocsCount
           FROM employees e
           INNER JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees m ON m.id = e.reporting_manager_id
           ${whereSql}
           ORDER BY ${orderCol} ${sortOrder}
           LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset);

      res.json({
        items,
        total: countRow.total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(countRow.total / pageSize)),
      });
    } catch (err) {
      sendSqlError(res, err, 'Failed to query employees');
    }
  });

  router.post(
    '/employees',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = employeeCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid employee input' });
      return;
    }

    try {
      const data = parsed.data;

      // Validate and persist uploaded onboarding files BEFORE running the DB transaction
      const persistedFiles: Array<{
        docType: (typeof ALL_DOC_TYPES)[number];
        storedFilename: string;
        mimeType: string;
        fileSize: number;
        safeOriginalName: string;
        buffer: Buffer;
      }> = [];

      if (data.documents && data.documents.length > 0) {
        for (const doc of data.documents) {
          const saved = persistUploadedFile(uploadsDir, {
            fileName: doc.fileName,
            mimeType: doc.mimeType,
            base64Data: doc.base64Data,
          });
          persistedFiles.push({ docType: doc.docType, ...saved });
        }
      }

      const dobPassword = formatDobToVaultPassword(data.dob);
      const vaultHash = hashVaultPassword(dobPassword);
      const policy = getPolicyConfiguration(sqlite);

      const createTx = sqlite.transaction(() => {
        const codes = sqlite
          .prepare('SELECT employee_code FROM employees')
          .all() as Array<{ employee_code: string }>;
        const nextCode = generateNextEmployeeCode(codes.map((c) => c.employee_code));

        const info = sqlite
          .prepare(
            `INSERT INTO employees (
               employee_code, first_name, last_name, email, phone, dob, gender,
               designation, department_id, company_level, reporting_manager_id,
               date_of_joining, employment_status, rbac_role
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            nextCode,
            data.firstName,
            data.lastName,
            data.email,
            data.phone,
            data.dob,
            data.gender,
            data.designation,
            data.departmentId,
            data.companyLevel,
            data.reportingManagerId ?? null,
            data.dateOfJoining,
            data.employmentStatus,
            data.rbacRole
          );

        const newId = Number(info.lastInsertRowid);

        // 1. Initialize leave balance ledger from active Company Policy Configurations atomically
        sqlite
          .prepare(
            `INSERT INTO leave_balances (employee_id, sick_leave, casual_leave, earned_leave)
             VALUES (?, ?, ?, ?)`
          )
          .run(newId, policy.sickLeaveQuota, policy.casualLeaveQuota, policy.earnedLeaveQuota);

        // 2. Initialize leadership_roles mapping atomically
        sqlite
          .prepare(
            `INSERT INTO leadership_roles (
               employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
             ) VALUES (?, 0, 0, 0, ?)`
          )
          .run(newId, data.reportingManagerId ?? null);

        if (data.reportingManagerId) {
          sqlite
            .prepare(
              `INSERT INTO leadership_roles (employee_id, reporting_manager, performance_reviewer)
               VALUES (?, 1, 1)
               ON CONFLICT(employee_id) DO UPDATE SET reporting_manager = 1, updated_at = CURRENT_TIMESTAMP`
            )
            .run(data.reportingManagerId);
        }

        // 3. Provision password-protected Document Vault folder (DOB formatted strictly as DDMMYYYY)
        const folderId = `VLT-${nextCode}`;
        sqlite
          .prepare(
            `INSERT INTO document_vault_folders (folder_id, employee_id, encryption_hash, is_locked)
             VALUES (?, ?, ?, 1)`
          )
          .run(folderId, newId, vaultHash);

        // 4. Insert all uploaded onboarding documents + persist binary payloads in document_blobs SQL table
        if (persistedFiles.length > 0) {
          const insertDoc = sqlite.prepare(
            `INSERT INTO employee_documents (
               employee_id, doc_type, document_name, file_url, stored_filename, mime_type, file_size,
               verification_status, remarks
             ) VALUES (?, ?, ?, '', ?, ?, ?, 'PENDING', 'Uploaded during employee registration')`
          );
          const updateUrl = sqlite.prepare('UPDATE employee_documents SET file_url = ? WHERE id = ?');

          for (const pf of persistedFiles) {
            const docRes = insertDoc.run(
              newId,
              pf.docType,
              pf.safeOriginalName,
              pf.storedFilename,
              pf.mimeType,
              pf.fileSize
            );
            const docId = Number(docRes.lastInsertRowid);
            updateUrl.run(`/api/vault/documents/${docId}/file`, docId);
            saveDocumentBlob(sqlite, {
              documentId: docId,
              storageKey: pf.storedFilename,
              mimeType: pf.mimeType,
              buffer: pf.buffer,
            });
          }
        } else {
          sqlite
            .prepare(
              `INSERT INTO employee_documents (
                 employee_id, doc_type, document_name, file_url, mime_type, verification_status, remarks
               ) VALUES (?, 'OFFER_LETTER', ?, ?, 'application/pdf', 'PENDING', 'Auto-created during onboarding registration')`
            )
            .run(
              newId,
              `Offer Letter — ${data.lastName}.pdf`,
              `https://vault.kestrelhr.io/docs/${nextCode.toLowerCase()}-offer.pdf`
            );
        }

        // 5. If converted from an accepted Offer Letter, mark offer as CONVERTED_TO_EMPLOYEE atomically
        if (data.sourceOfferId) {
          sqlite
            .prepare(
              `UPDATE offer_letters
               SET offer_status = 'CONVERTED_TO_EMPLOYEE',
                   converted_employee_id = ?,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`
            )
            .run(newId, data.sourceOfferId);
        }

        return {
          id: newId,
          employeeCode: nextCode,
          vaultFolderId: folderId,
          uploadedDocumentsCount: persistedFiles.length,
        };
      });

      const created = createTx();
      writeAuditLog(sqlite, {
        req,
        module: 'EMPLOYEES',
        actionType: 'CREATE_EMPLOYEE',
        targetEntity: `${created.employeeCode} (${data.firstName} ${data.lastName})`,
        changeSummary: `Onboarded ${data.firstName} ${data.lastName} as ${data.designation} (${data.companyLevel}) with ${created.uploadedDocumentsCount} uploaded documents and vault folder ${created.vaultFolderId}.`,
      });
      res.status(201).json(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (
        msg.includes('Only PDF') ||
        msg.includes('exceeds') ||
        msg.includes('do not match') ||
        msg.includes('Invalid DOB')
      ) {
        res.status(400).json({ error: msg });
        return;
      }
      sendSqlError(res, err, 'Failed to register employee');
    }
  });

  router.patch(
    '/employees/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid employee ID' });
      return;
    }

    const parsed = employeeUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update payload' });
      return;
    }

    const d = parsed.data;
    if (d.reportingManagerId === id) {
      res.status(400).json({ error: 'An employee cannot report to themselves.' });
      return;
    }

    try {
      const updates: Partial<typeof schema.employees.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (d.firstName !== undefined) updates.firstName = d.firstName;
      if (d.lastName !== undefined) updates.lastName = d.lastName;
      if (d.email !== undefined) updates.email = d.email;
      if (d.phone !== undefined) updates.phone = d.phone;
      if (d.dob !== undefined) updates.dob = d.dob;
      if (d.gender !== undefined) updates.gender = d.gender;
      if (d.designation !== undefined) updates.designation = d.designation;
      if (d.departmentId !== undefined) updates.departmentId = d.departmentId;
      if (d.companyLevel !== undefined) updates.companyLevel = d.companyLevel;
      if (d.reportingManagerId !== undefined) updates.reportingManagerId = d.reportingManagerId;
      if (d.dateOfJoining !== undefined) updates.dateOfJoining = d.dateOfJoining;
      if (d.employmentStatus !== undefined) updates.employmentStatus = d.employmentStatus;
      if (d.rbacRole !== undefined) updates.rbacRole = d.rbacRole;

      const updated = db
        .update(schema.employees)
        .set(updates)
        .where(eq(schema.employees.id, id))
        .returning()
        .all();

      if (updated.length === 0) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }

      if (d.dob !== undefined) {
        const newVaultHash = hashVaultPassword(formatDobToVaultPassword(d.dob));
        sqlite
          .prepare(
            `UPDATE document_vault_folders
             SET encryption_hash = ?, updated_at = CURRENT_TIMESTAMP
             WHERE employee_id = ?`
          )
          .run(newVaultHash, id);
      }

      writeAuditLog(sqlite, {
        req,
        module: 'EMPLOYEES',
        actionType: 'UPDATE_EMPLOYEE',
        targetEntity: `${updated[0].employeeCode} (${updated[0].firstName} ${updated[0].lastName})`,
        changeSummary: `Updated employee profile fields for ${updated[0].employeeCode}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update employee');
    }
  });

  router.get('/employees/:id/documents', (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid employee ID' });
      return;
    }
    if (req.authUser?.role === 'EMPLOYEE' && req.authUser.employeeId !== id) {
      res.status(403).json({ error: 'Access denied to another employee documents.' });
      return;
    }
    if (req.authUser?.role === 'REPORTING_MANAGER') {
      const allowedIds = req.authUser.employeeId
        ? [req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]
        : [];
      if (!allowedIds.includes(id)) {
        res.status(403).json({ error: 'Managers can only view documents for direct reports.' });
        return;
      }
    }
    try {
      const docs = sqlite
        .prepare(
          `SELECT
             doc.id,
             doc.employee_id AS employeeId,
             doc.doc_type AS docType,
             doc.document_name AS documentName,
             doc.file_url AS fileUrl,
             doc.verification_status AS verificationStatus,
             doc.verified_by AS verifiedBy,
             CASE WHEN v.id IS NOT NULL THEN v.first_name || ' ' || v.last_name ELSE NULL END AS verifiedByName,
             doc.remarks,
             doc.created_at AS createdAt,
             doc.updated_at AS updatedAt
           FROM employee_documents doc
           LEFT JOIN employees v ON v.id = doc.verified_by
           WHERE doc.employee_id = ?
           ORDER BY doc.created_at DESC, doc.id DESC`
        )
        .all(id);
      res.json(docs);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load employee documents');
    }
  });

  router.post(
    '/employees/:id/documents',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid employee ID' });
      return;
    }
    const parsed = documentCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid document payload' });
      return;
    }
    try {
      const inserted = db
        .insert(schema.employeeDocuments)
        .values({
          employeeId: id,
          docType: parsed.data.docType,
          documentName: parsed.data.documentName,
          fileUrl: parsed.data.fileUrl,
          verificationStatus: 'PENDING',
          remarks: parsed.data.remarks ?? null,
        })
        .returning()
        .all();
      writeAuditLog(sqlite, {
        req,
        module: 'DOCUMENT_VAULT',
        actionType: 'ADD_DOCUMENT',
        targetEntity: `employee#${id} / ${parsed.data.documentName}`,
        changeSummary: `Added ${parsed.data.docType} document "${parsed.data.documentName}".`,
      });
      res.status(201).json(inserted[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to add employee document');
    }
  });

  router.patch(
    '/documents/:docId/verify',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const docId = parseId(String(req.params.docId));
    if (!docId) {
      res.status(400).json({ error: 'Invalid document ID' });
      return;
    }
    const parsed = documentVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid verification status' });
      return;
    }
    try {
      const updated = db
        .update(schema.employeeDocuments)
        .set({
          verificationStatus: parsed.data.verificationStatus,
          verifiedBy: parsed.data.verifiedBy ?? req.authUser?.employeeId ?? 2,
          remarks: parsed.data.remarks ?? null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.employeeDocuments.id, docId))
        .returning()
        .all();

      if (updated.length === 0) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'DOCUMENT_VAULT',
        actionType: 'VERIFY_DOCUMENT',
        targetEntity: `document#${docId} (${updated[0].documentName})`,
        changeSummary: `Marked document "${updated[0].documentName}" as ${parsed.data.verificationStatus}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update document verification');
    }
  });

  // =========================================================================
  // TAB 3: ATTENDANCE & LEAVE MANAGEMENT
  // =========================================================================
  router.get('/attendance', (req: AuthenticatedRequest, res: Response) => {
    try {
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const workMode = typeof req.query.workMode === 'string' ? req.query.workMode.trim() : '';

      const where: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('a.employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const ids = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`a.employee_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }

      if (date) {
        where.push('a.attendance_date = ?');
        params.push(date);
      }
      if (['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE'].includes(status)) {
        where.push('a.status = ?');
        params.push(status);
      }
      if (['ONSITE', 'REMOTE', 'HYBRID'].includes(workMode)) {
        where.push('a.work_mode = ?');
        params.push(workMode);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = sqlite
        .prepare(
          `SELECT
             a.id,
             a.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             a.attendance_date AS attendanceDate,
             a.check_in AS checkIn,
             a.check_out AS checkOut,
             a.work_mode AS workMode,
             a.total_hours AS totalHours,
             a.status,
             a.notes
           FROM attendance_logs a
           INNER JOIN employees e ON e.id = a.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           ${whereSql}
           ORDER BY a.attendance_date DESC, e.employee_code ASC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to fetch attendance logs');
    }
  });

  router.post('/attendance', (req: AuthenticatedRequest, res: Response) => {
    const parsed = attendanceCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid attendance payload' });
      return;
    }

    try {
      const d = parsed.data;
      let targetEmployeeId = d.employeeId;
      if (req.authUser?.role === 'EMPLOYEE') {
        if (!req.authUser.employeeId) {
          res.status(403).json({ error: 'Employee profile is not linked to this account.' });
          return;
        }
        targetEmployeeId = req.authUser.employeeId;
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const allowed = req.authUser.employeeId
          ? [req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]
          : [];
        if (!allowed.includes(targetEmployeeId)) {
          res.status(403).json({ error: 'Managers can only record attendance for themselves or direct reports.' });
          return;
        }
      }

      const metrics = calculateAttendanceMetrics(d.checkIn, d.checkOut, d.status);

      sqlite
        .prepare(
          `INSERT INTO attendance_logs (
             employee_id, attendance_date, check_in, check_out, work_mode, total_hours, status, notes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(employee_id, attendance_date) DO UPDATE SET
             check_in = excluded.check_in,
             check_out = excluded.check_out,
             work_mode = excluded.work_mode,
             total_hours = excluded.total_hours,
             status = excluded.status,
             notes = excluded.notes,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run(
          targetEmployeeId,
          d.attendanceDate,
          d.checkIn ?? null,
          d.checkOut ?? null,
          d.workMode,
          metrics.totalHours,
          metrics.status,
          d.notes ?? null
        );

      writeAuditLog(sqlite, {
        req,
        module: 'ATTENDANCE',
        actionType: 'LOG_ATTENDANCE',
        targetEntity: `employee#${targetEmployeeId} (${d.attendanceDate})`,
        changeSummary: `Logged ${metrics.status} (${d.workMode}, ${metrics.totalHours}h) on ${d.attendanceDate}.`,
      });

      res.status(201).json({
        employeeId: targetEmployeeId,
        attendanceDate: d.attendanceDate,
        totalHours: metrics.totalHours,
        status: metrics.status,
      });
    } catch (err) {
      sendSqlError(res, err, 'Failed to save attendance log');
    }
  });

  router.get('/leaves/balances', (req: AuthenticatedRequest, res: Response) => {
    try {
      const where: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('lb.employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const ids = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`lb.employee_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = sqlite
        .prepare(
          `SELECT
             lb.id,
             lb.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             e.employment_status AS employmentStatus,
             lb.sick_leave AS sickLeave,
             lb.casual_leave AS casualLeave,
             lb.earned_leave AS earnedLeave
           FROM leave_balances lb
           INNER JOIN employees e ON e.id = lb.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           ${whereSql}
           ORDER BY e.employee_code ASC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load leave balances');
    }
  });

  router.get('/leaves/requests', (req: AuthenticatedRequest, res: Response) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const where: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('lr.employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const ids = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`lr.employee_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }

      if (['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
        where.push('lr.status = ?');
        params.push(status);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const rows = sqlite
        .prepare(
          `SELECT
             lr.id,
             lr.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             lr.leave_type AS leaveType,
             lr.start_date AS startDate,
             lr.end_date AS endDate,
             lr.days_count AS daysCount,
             lr.reason,
             lr.status,
             lr.reviewed_by AS reviewedBy,
             CASE WHEN r.id IS NOT NULL THEN r.first_name || ' ' || r.last_name ELSE NULL END AS reviewerName,
             lr.manager_remarks AS managerRemarks,
             lr.created_at AS createdAt
           FROM leave_requests lr
           INNER JOIN employees e ON e.id = lr.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees r ON r.id = lr.reviewed_by
           ${whereSql}
           ORDER BY CASE WHEN lr.status = 'PENDING' THEN 0 ELSE 1 END, lr.created_at DESC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load leave requests');
    }
  });

  router.post('/leaves/requests', (req: AuthenticatedRequest, res: Response) => {
    const parsed = leaveRequestCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid leave request' });
      return;
    }

    try {
      const d = parsed.data;
      const targetEmployeeId =
        req.authUser?.role === 'EMPLOYEE' && req.authUser.employeeId
          ? req.authUser.employeeId
          : d.employeeId;

      if (req.authUser?.role === 'REPORTING_MANAGER') {
        const allowed = req.authUser.employeeId
          ? [req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]
          : [];
        if (!allowed.includes(targetEmployeeId)) {
          res.status(403).json({ error: 'You can only apply leave for yourself or your direct reports.' });
          return;
        }
      }

      const daysCount = computeInclusiveLeaveDays(d.startDate, d.endDate);

      const balance = sqlite
        .prepare(
          'SELECT sick_leave, casual_leave, earned_leave FROM leave_balances WHERE employee_id = ?'
        )
        .get(targetEmployeeId) as
        | { sick_leave: number; casual_leave: number; earned_leave: number }
        | undefined;

      if (!balance) {
        res.status(404).json({ error: 'Leave balance record not found for employee' });
        return;
      }

      const available =
        d.leaveType === 'SICK'
          ? balance.sick_leave
          : d.leaveType === 'CASUAL'
            ? balance.casual_leave
            : balance.earned_leave;

      if (available < daysCount) {
        res.status(400).json({
          error: `Insufficient ${d.leaveType.toLowerCase()} leave balance (${available} days available, ${daysCount} requested).`,
        });
        return;
      }

      const inserted = db
        .insert(schema.leaveRequests)
        .values({
          employeeId: targetEmployeeId,
          leaveType: d.leaveType,
          startDate: d.startDate,
          endDate: d.endDate,
          daysCount,
          reason: d.reason,
          status: 'PENDING',
        })
        .returning()
        .all();

      writeAuditLog(sqlite, {
        req,
        module: 'ATTENDANCE',
        actionType: 'APPLY_LEAVE',
        targetEntity: `Leave Request #${inserted[0].id} (employee#${targetEmployeeId})`,
        changeSummary: `Submitted ${daysCount} day(s) of ${d.leaveType} leave (${d.startDate} to ${d.endDate}).`,
      });

      res.status(201).json(inserted[0]);
    } catch (err) {
      if (err instanceof Error && err.message.includes('End date')) {
        res.status(400).json({ error: err.message });
        return;
      }
      sendSqlError(res, err, 'Failed to submit leave request');
    }
  });

  router.patch(
    '/leaves/requests/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid leave request ID' });
      return;
    }
    const parsed = leaveDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid leave decision' });
      return;
    }

    try {
      // Strictly enforce that REPORTING_MANAGER can ONLY approve/reject their direct reports
      if (req.authUser?.role === 'REPORTING_MANAGER') {
        const leaveRow = sqlite
          .prepare('SELECT employee_id FROM leave_requests WHERE id = ?')
          .get(id) as { employee_id: number } | undefined;
        if (!leaveRow) {
          res.status(404).json({ error: 'Leave request not found' });
          return;
        }
        const directReports = req.authUser.employeeId
          ? getDirectReportIds(sqlite, req.authUser.employeeId)
          : [];
        if (!directReports.includes(leaveRow.employee_id)) {
          res.status(403).json({
            error: 'Reporting Managers can only approve or reject leave requests from their direct reports.',
          });
          return;
        }
      }

      const result = decideLeaveRequestTransaction(sqlite, id, {
        status: parsed.data.status,
        reviewedBy: parsed.data.reviewedBy ?? req.authUser?.employeeId ?? 2,
        managerRemarks: parsed.data.managerRemarks ?? null,
      });

      writeAuditLog(sqlite, {
        req,
        module: 'ATTENDANCE',
        actionType: parsed.data.status === 'APPROVED' ? 'APPROVE_LEAVE' : 'REJECT_LEAVE',
        targetEntity: `Leave Request #${id}`,
        changeSummary: `${parsed.data.status} leave request #${id}${parsed.data.managerRemarks ? ` — "${parsed.data.managerRemarks}"` : ''}.`,
      });

      res.json(result);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message === 'NOT_FOUND') {
          res.status(404).json({ error: 'Leave request not found' });
          return;
        }
        if (err.message === 'ALREADY_DECIDED') {
          res.status(409).json({ error: 'Leave request has already been processed.' });
          return;
        }
        if (err.message === 'INSUFFICIENT_BALANCE') {
          res.status(400).json({ error: 'Insufficient leave balance to approve this request.' });
          return;
        }
      }
      sendSqlError(res, err, 'Failed to process leave decision');
    }
  });

  // =========================================================================
  // TAB 4: PAYROLL, COMPENSATION, PAYOUT GATEWAY & CORPORATE NEFT CSV
  // =========================================================================
  router.get(
    '/payroll/gateway-status',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
      res.json(getPayoutGatewayStatus());
    }
  );

  router.get(
    '/payroll/my-tax-summary',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
      const employeeId = req.authUser?.employeeId;
      if (!employeeId) {
        res.json({ hasProfile: false, ytdGross: 0, ytdDeductions: 0, ytdNet: 0, payslipsCount: 0, structure: null });
        return;
      }
      try {
        const ytd = sqlite
          .prepare(
            `SELECT COUNT(*) AS payslipsCount,
                    COALESCE(SUM(gross_earnings), 0) AS ytdGross,
                    COALESCE(SUM(total_deductions), 0) AS ytdDeductions,
                    COALESCE(SUM(net_payable), 0) AS ytdNet
             FROM payslips WHERE employee_id = ?`
          )
          .get(employeeId) as { payslipsCount: number; ytdGross: number; ytdDeductions: number; ytdNet: number };

        const structure = sqlite
          .prepare(
            `SELECT s.base_salary AS baseSalary, s.hra, s.special_allowances AS specialAllowances,
                    s.pf_deduction AS pfDeduction, s.tax_deduction AS taxDeduction, s.net_payable AS netPayable,
                    s.bank_name AS bankName, s.account_number_masked AS accountNumberMasked,
                    COALESCE(NULLIF(TRIM(s.ifsc_code), ''), s.ifsc_routing_code) AS ifscCode,
                    COALESCE(NULLIF(TRIM(s.pan_number), ''), s.tax_pan_ssn_masked) AS panNumber,
                    COALESCE(NULLIF(TRIM(s.uan_number_masked), ''), s.uan_number) AS uanNumber,
                    COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus
             FROM salary_structures s WHERE s.employee_id = ?`
          )
          .get(employeeId) ?? null;

        res.json({ hasProfile: true, ...ytd, structure });
      } catch (err) {
        sendSqlError(res, err, 'Failed to load tax summary');
      }
    }
  );

  router.get(
    '/payroll/structures',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
    try {
      // Strictly select masked fields — never return encrypted blobs or raw account/UAN numbers
      const rows = sqlite
        .prepare(
          `SELECT
             s.id,
             s.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             e.company_level AS companyLevel,
             e.employment_status AS employmentStatus,
             s.base_salary AS baseSalary,
             s.hra,
             s.special_allowances AS specialAllowances,
             s.pf_deduction AS pfDeduction,
             s.tax_deduction AS taxDeduction,
             s.net_payable AS netPayable,
             COALESCE(NULLIF(TRIM(s.account_holder_name), ''), e.first_name || ' ' || e.last_name) AS accountHolderName,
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
           ORDER BY e.employee_code ASC`
        )
        .all();
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load salary structures');
    }
  });

  router.post(
    '/payroll/structures',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = salaryStructureSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid salary structure' });
      return;
    }

    try {
      const d = parsed.data;
      const computed = calculateCompensation({
        baseSalary: d.baseSalary,
        hra: d.hra,
        specialAllowances: d.specialAllowances,
        pfDeduction: d.pfDeduction,
        taxDeduction: d.taxDeduction,
      });

      const empRow = sqlite
        .prepare("SELECT employee_code AS employeeCode, first_name || ' ' || last_name AS fullName FROM employees WHERE id = ?")
        .get(d.employeeId) as { employeeCode: string; fullName: string } | undefined;

      if (!empRow) {
        res.status(404).json({ error: 'Selected employee not found.' });
        return;
      }

      const existing = sqlite
        .prepare(
          `SELECT account_holder_name, account_number_encrypted, account_number_masked,
                  COALESCE(NULLIF(TRIM(ifsc_code), ''), ifsc_routing_code) AS ifsc_code,
                  tax_pan_ssn_encrypted, tax_pan_ssn_masked, uan_number, uan_number_encrypted, uan_number_masked,
                  gateway_contact_id, gateway_fund_account_id, bank_verification_status
           FROM salary_structures WHERE employee_id = ?`
        )
        .get(d.employeeId) as
        | {
            account_holder_name: string | null;
            account_number_encrypted: string;
            account_number_masked: string;
            ifsc_code: string;
            tax_pan_ssn_encrypted: string;
            tax_pan_ssn_masked: string;
            uan_number: string | null;
            uan_number_encrypted: string | null;
            uan_number_masked: string | null;
            gateway_contact_id: string | null;
            gateway_fund_account_id: string | null;
            bank_verification_status: string;
          }
        | undefined;

      const accEncrypted = d.accountNumber
        ? encryptSensitiveField(d.accountNumber)
        : existing?.account_number_encrypted;
      const accMasked = d.accountNumber
        ? maskBankAccountNumber(d.accountNumber)
        : existing?.account_number_masked;
      const normalizedIfsc = d.ifscRoutingCode.toUpperCase();
      const panNormalized = d.taxPanSsn ? d.taxPanSsn.toUpperCase() : undefined;
      const taxEncrypted = panNormalized
        ? encryptSensitiveField(panNormalized)
        : existing?.tax_pan_ssn_encrypted;
      const taxDisplay = panNormalized ?? existing?.tax_pan_ssn_masked;
      const holderName = d.accountHolderName?.trim() || existing?.account_holder_name || empRow.fullName;

      // AES-256-GCM encrypt UAN at rest and store masked XXXXXXXX1234 for UI display
      const rawUan = d.uanNumber?.trim() || '';
      const uanEncrypted = rawUan
        ? encryptSensitiveField(rawUan)
        : (existing?.uan_number_encrypted ?? null);
      const uanMasked = rawUan
        ? maskUanNumber(rawUan)
        : (existing?.uan_number_masked ?? existing?.uan_number ?? null);

      if (!accEncrypted || !accMasked || !taxEncrypted || !taxDisplay) {
        res.status(400).json({ error: 'Bank account number and PAN number are required for new structures.' });
        return;
      }

      let bankVerificationStatus = 'UNVERIFIED';
      let gatewayContactId: string | null = null;
      let gatewayFundAccountId: string | null = null;

      if (
        d.verificationProof &&
        verifyPennyDropProof(
          {
            employeeId: d.employeeId,
            ifscCode: normalizedIfsc,
            accountMasked: accMasked,
            contactId: d.verificationProof.contactId,
            fundAccountId: d.verificationProof.fundAccountId,
          },
          d.verificationProof.signature
        )
      ) {
        bankVerificationStatus = 'PENNY_DROP_VERIFIED';
        gatewayContactId = d.verificationProof.contactId;
        gatewayFundAccountId = d.verificationProof.fundAccountId;
      } else if (existing && !d.accountNumber && existing.ifsc_code.toUpperCase() === normalizedIfsc) {
        bankVerificationStatus = existing.bank_verification_status || 'UNVERIFIED';
        gatewayContactId = existing.gateway_contact_id;
        gatewayFundAccountId = existing.gateway_fund_account_id;
      }

      sqlite
        .prepare(
          `INSERT INTO salary_structures (
             employee_id, base_salary, hra, special_allowances, pf_deduction, tax_deduction, net_payable,
             account_holder_name, bank_name, account_number_encrypted, account_number_masked,
             ifsc_routing_code, ifsc_code, tax_pan_ssn_encrypted, tax_pan_ssn_masked, pan_number,
             uan_number, uan_number_encrypted, uan_number_masked,
             gateway_contact_id, gateway_fund_account_id, bank_verification_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(employee_id) DO UPDATE SET
             base_salary = excluded.base_salary,
             hra = excluded.hra,
             special_allowances = excluded.special_allowances,
             pf_deduction = excluded.pf_deduction,
             tax_deduction = excluded.tax_deduction,
             net_payable = excluded.net_payable,
             account_holder_name = excluded.account_holder_name,
             bank_name = excluded.bank_name,
             account_number_encrypted = excluded.account_number_encrypted,
             account_number_masked = excluded.account_number_masked,
             ifsc_routing_code = excluded.ifsc_routing_code,
             ifsc_code = excluded.ifsc_code,
             tax_pan_ssn_encrypted = excluded.tax_pan_ssn_encrypted,
             tax_pan_ssn_masked = excluded.tax_pan_ssn_masked,
             pan_number = excluded.pan_number,
             uan_number = excluded.uan_number,
             uan_number_encrypted = excluded.uan_number_encrypted,
             uan_number_masked = excluded.uan_number_masked,
             gateway_contact_id = excluded.gateway_contact_id,
             gateway_fund_account_id = excluded.gateway_fund_account_id,
             bank_verification_status = excluded.bank_verification_status,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run(
          d.employeeId,
          d.baseSalary,
          d.hra,
          d.specialAllowances,
          d.pfDeduction,
          d.taxDeduction,
          computed.netPayable,
          holderName,
          d.bankName,
          accEncrypted,
          accMasked,
          normalizedIfsc,
          normalizedIfsc,
          taxEncrypted,
          taxDisplay,
          taxDisplay,
          uanMasked,
          uanEncrypted,
          uanMasked,
          gatewayContactId,
          gatewayFundAccountId,
          bankVerificationStatus
        );

      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'UPDATE_SALARY_STRUCTURE',
        targetEntity: `${empRow.employeeCode} (${empRow.fullName})`,
        changeSummary: `Saved compensation (Net ₹${computed.netPayable.toLocaleString('en-IN')}) and AES-256 encrypted bank (${accMasked}, ${normalizedIfsc}) & UAN (${uanMasked ?? 'N/A'}).`,
      });

      res.status(201).json({
        employeeId: d.employeeId,
        netPayable: computed.netPayable,
        accountHolderName: holderName,
        accountNumberMasked: accMasked,
        ifscRoutingCode: normalizedIfsc,
        ifscCode: normalizedIfsc,
        taxPanSsnMasked: taxDisplay,
        panNumber: taxDisplay,
        uanNumber: uanMasked,
        gatewayContactId,
        gatewayFundAccountId,
        bankVerificationStatus,
      });
    } catch (err) {
      sendSqlError(res, err, 'Failed to save salary structure');
    }
  });

  router.post(
    '/payroll/verify-bank',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    async (req: AuthenticatedRequest, res: Response) => {
    const parsed = verifyBankSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid bank verification details' });
      return;
    }

    try {
      const result = await verifyEmployeeBankAccount(sqlite, parsed.data);
      const verificationProof =
        result.bankVerificationStatus === 'PENNY_DROP_VERIFIED'
          ? {
              contactId: result.gatewayContactId,
              fundAccountId: result.gatewayFundAccountId,
              signature: signPennyDropProof({
                employeeId: result.employeeId,
                ifscCode: result.ifscCode,
                accountMasked: result.accountNumberMasked,
                contactId: result.gatewayContactId,
                fundAccountId: result.gatewayFundAccountId,
              }),
            }
          : null;

      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'VERIFY_BANK',
        targetEntity: `employee#${result.employeeId} (${result.accountNumberMasked})`,
        changeSummary: `Ran ₹1 Penny Drop via ${result.provider} — status: ${result.bankVerificationStatus}.`,
      });

      res.json({
        ...result,
        verificationProof,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'EMPLOYEE_NOT_FOUND') {
        res.status(404).json({ error: 'Employee not found.' });
        return;
      }
      if (msg === 'INVALID_IFSC') {
        res.status(400).json({ error: 'Enter a valid 11-character IFSC code before running Penny Drop.' });
        return;
      }
      if (msg === 'INVALID_ACCOUNT_NUMBER') {
        res.status(400).json({ error: 'Enter a valid 6 to 20 digit bank account number before running Penny Drop.' });
        return;
      }
      sendSqlError(res, err, 'Bank account Penny Drop verification failed');
    }
  });

  router.get(
    '/payroll/payslips',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    try {
      const month = Number(req.query.month) || 0;
      const year = Number(req.query.year) || 0;
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

      const where: string[] = [];
      const params: unknown[] = [];
      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('p.employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      }
      if (month >= 1 && month <= 12) {
        where.push('p.month = ?');
        params.push(month);
      }
      if (year >= 2000) {
        where.push('p.year = ?');
        params.push(year);
      }
      if (['DRAFT', 'PROCESSED', 'PAID'].includes(status)) {
        where.push('p.payment_status = ?');
        params.push(status);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = sqlite
        .prepare(
          `SELECT
             p.id,
             p.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             p.month,
             p.year,
             p.gross_earnings AS grossEarnings,
             p.total_deductions AS totalDeductions,
             p.net_payable AS netPayable,
             p.payment_status AS paymentStatus,
             p.paid_at AS paidAt,
             COALESCE(p.account_holder_name, s.account_holder_name, e.first_name || ' ' || e.last_name) AS accountHolderName,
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
           ${whereSql}
           ORDER BY p.year DESC, p.month DESC, e.employee_code ASC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load payslips');
    }
  });

  router.post(
    '/payroll/run',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = payrollRunSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid payroll period' });
      return;
    }

    try {
      const { month, year } = parsed.data;
      const result = runMonthlyPayrollBatchTransaction(sqlite, month, year);
      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'RUN_PAYROLL_BATCH',
        targetEntity: `Payroll ${month}/${year}`,
        changeSummary: `Generated ${result.createdCount} payslips (${result.skippedCount} already existed) for ${month}/${year}.`,
      });
      res.status(201).json(result);
    } catch (err) {
      sendSqlError(res, err, 'Failed to run monthly payroll batch');
    }
  });

  router.post(
    '/payroll/disburse-gateway',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    async (req: AuthenticatedRequest, res: Response) => {
    const parsed = disburseGatewaySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid disbursement request' });
      return;
    }

    try {
      const summary = await disbursePayslipsViaGateway(sqlite, parsed.data);
      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'DISBURSE_PAYOUTS',
        targetEntity: `Payroll ${parsed.data.month}/${parsed.data.year} (${parsed.data.payoutMode})`,
        changeSummary: `Disbursed ${summary.disbursedCount} payouts via ${summary.provider} (${summary.skippedAlreadyDisbursedCount} already disbursed, ${summary.skippedUnverifiedCount} unverified).`,
      });
      res.json(summary);
    } catch (err) {
      sendSqlError(res, err, 'Failed to disburse payroll via Payout Gateway');
    }
  });

  router.get(
    '/payroll/export-neft-csv',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const month = Number(req.query.month);
    const year = Number(req.query.year);
    const modeParam = typeof req.query.mode === 'string' ? req.query.mode.trim().toUpperCase() : 'NEFT';

    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2020 || year > 2040) {
      res.status(400).json({ error: 'Valid month (1-12) and year are required for NEFT CSV export.' });
      return;
    }

    const defaultMode = (['NEFT', 'IMPS', 'RTGS'].includes(modeParam) ? modeParam : 'NEFT') as
      | 'NEFT'
      | 'IMPS'
      | 'RTGS';

    try {
      const { csv, filename, rowCount } = exportCorporateNeftCsvForPeriod(sqlite, {
        month,
        year,
        defaultMode,
      });

      if (rowCount === 0) {
        res.status(404).json({ error: 'No payslips found for the selected month and year. Run the monthly batch first.' });
        return;
      }

      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'EXPORT_NEFT_CSV',
        targetEntity: filename,
        changeSummary: `Downloaded Corporate Bank ${defaultMode} bulk upload CSV (${rowCount} rows) for ${month}/${year}.`,
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(csv);
    } catch (err) {
      sendSqlError(res, err, 'Failed to export Corporate Bank NEFT CSV');
    }
  });

  router.post('/webhooks/payout-status', (req: Request, res: Response) => {
    const rawBody =
      (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
    const sigCheck = verifyPayoutWebhookRequest(rawBody, req.headers);
    if (!sigCheck.valid) {
      res.status(401).json({ error: sigCheck.reason ?? 'Invalid webhook signature' });
      return;
    }

    if (!req.body || typeof req.body !== 'object') {
      res.status(400).json({ error: 'Webhook JSON body is required.' });
      return;
    }

    try {
      const result = applyPayoutWebhookUpdate(sqlite, req.body as Record<string, unknown>);
      writeAuditLog(sqlite, {
        actorName: 'Payout Webhook',
        actorRole: 'SYSTEM',
        module: 'PAYROLL',
        actionType: 'WEBHOOK_SETTLEMENT',
        targetEntity: `payslip#${result.payslipId}`,
        changeSummary: `Payout webhook updated disbursement status to ${result.disbursementStatus}${result.utrNumber ? ` (UTR: ${result.utrNumber})` : ''}.`,
      });
      res.json({ received: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'INVALID_WEBHOOK_PAYLOAD') {
        res.status(400).json({ error: 'Webhook payload missing required payout identifier or status.' });
        return;
      }
      if (msg === 'PAYSLIP_NOT_FOUND') {
        res.status(404).json({ error: 'Matching payslip payout record not found.' });
        return;
      }
      sendSqlError(res, err, 'Failed to process payout settlement webhook');
    }
  });

  router.patch(
    '/payroll/payslips/:id/status',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid payslip ID' });
      return;
    }
    const parsed = payslipStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid payment status' });
      return;
    }

    try {
      const paidAt = parsed.data.paymentStatus === 'PAID' ? new Date().toISOString() : null;
      const updated = db
        .update(schema.payslips)
        .set({
          paymentStatus: parsed.data.paymentStatus,
          paidAt,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.payslips.id, id))
        .returning()
        .all();

      if (updated.length === 0) {
        res.status(404).json({ error: 'Payslip not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'UPDATE_PAYSLIP_STATUS',
        targetEntity: `payslip#${id}`,
        changeSummary: `Marked payslip #${id} as ${parsed.data.paymentStatus}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update payslip status');
    }
  });

  router.get(
    '/payroll/reimbursements',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    try {
      const onlySelf = req.authUser?.role === 'EMPLOYEE';
      const rows = sqlite
        .prepare(
          `SELECT
             r.id,
             r.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             d.name AS departmentName,
             r.category,
             r.amount,
             r.claim_date AS claimDate,
             r.description,
             r.status
           FROM reimbursement_claims r
           INNER JOIN employees e ON e.id = r.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           ${onlySelf ? 'WHERE r.employee_id = ?' : ''}
           ORDER BY CASE WHEN r.status = 'PENDING' THEN 0 ELSE 1 END, r.claim_date DESC`
        )
        .all(...(onlySelf ? [req.authUser?.employeeId ?? -1] : []));
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load reimbursement claims');
    }
  });

  router.post(
    '/payroll/reimbursements',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = reimbursementCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid reimbursement claim' });
      return;
    }
    try {
      const targetEmpId =
        req.authUser?.role === 'EMPLOYEE' && req.authUser.employeeId
          ? req.authUser.employeeId
          : parsed.data.employeeId;
      const inserted = db
        .insert(schema.reimbursementClaims)
        .values({
          employeeId: targetEmpId,
          category: parsed.data.category,
          amount: parsed.data.amount,
          claimDate: parsed.data.claimDate,
          description: parsed.data.description,
          status: 'PENDING',
        })
        .returning()
        .all();
      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'SUBMIT_REIMBURSEMENT',
        targetEntity: `reimbursement#${inserted[0].id}`,
        changeSummary: `Submitted ${parsed.data.category} reimbursement claim of ₹${parsed.data.amount}.`,
      });
      res.status(201).json(inserted[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to submit reimbursement claim');
    }
  });

  router.patch(
    '/payroll/reimbursements/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid reimbursement ID' });
      return;
    }
    const parsed = reimbursementUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid claim status' });
      return;
    }
    try {
      const updated = db
        .update(schema.reimbursementClaims)
        .set({ status: parsed.data.status, updatedAt: new Date().toISOString() })
        .where(eq(schema.reimbursementClaims.id, id))
        .returning()
        .all();
      if (updated.length === 0) {
        res.status(404).json({ error: 'Reimbursement claim not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'PAYROLL',
        actionType: 'UPDATE_REIMBURSEMENT',
        targetEntity: `reimbursement#${id}`,
        changeSummary: `Updated reimbursement claim #${id} status to ${parsed.data.status}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update reimbursement claim');
    }
  });

  // =========================================================================
  // TAB 5: ASSETS, SOFTWARE LICENSES & RBAC ACCESS
  // =========================================================================
  router.get('/assets', (req: AuthenticatedRequest, res: Response) => {
    try {
      const where: string[] = [];
      const params: unknown[] = [];
      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('a.assigned_to_employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const ids = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`a.assigned_to_employee_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const rows = sqlite
        .prepare(
          `SELECT
             a.id,
             a.asset_tag AS assetTag,
             a.category,
             a.model_name AS modelName,
             a.serial_number AS serialNumber,
             a.assigned_to_employee_id AS assignedToEmployeeId,
             CASE WHEN e.id IS NOT NULL THEN e.first_name || ' ' || e.last_name ELSE NULL END AS assignedEmployeeName,
             e.employee_code AS assignedEmployeeCode,
             a.assigned_date AS assignedDate,
             a.condition_status AS conditionStatus,
             a.allocation_status AS allocationStatus
           FROM company_assets a
           LEFT JOIN employees e ON e.id = a.assigned_to_employee_id
           ${whereSql}
           ORDER BY a.asset_tag ASC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to fetch company assets');
    }
  });

  router.post(
    '/assets',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = assetCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid asset payload' });
      return;
    }
    try {
      const d = parsed.data;
      const isAssigned = Boolean(d.assignedToEmployeeId);
      const inserted = db
        .insert(schema.companyAssets)
        .values({
          assetTag: d.assetTag.toUpperCase(),
          category: d.category,
          modelName: d.modelName,
          serialNumber: d.serialNumber.toUpperCase(),
          assignedToEmployeeId: d.assignedToEmployeeId ?? null,
          assignedDate: isAssigned ? new Date().toISOString().slice(0, 10) : null,
          conditionStatus: d.conditionStatus,
          allocationStatus: isAssigned ? 'ASSIGNED' : 'AVAILABLE',
        })
        .returning()
        .all();
      writeAuditLog(sqlite, {
        req,
        module: 'ASSETS',
        actionType: 'CREATE_ASSET',
        targetEntity: inserted[0].assetTag,
        changeSummary: `Registered hardware asset ${inserted[0].assetTag} (${d.modelName}).`,
      });
      res.status(201).json(inserted[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to add hardware asset');
    }
  });

  router.patch(
    '/assets/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid asset ID' });
      return;
    }
    const parsed = assetUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid asset update payload' });
      return;
    }
    try {
      const d = parsed.data;
      const updates: Partial<typeof schema.companyAssets.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (d.assignedToEmployeeId !== undefined) {
        updates.assignedToEmployeeId = d.assignedToEmployeeId;
        updates.assignedDate = d.assignedToEmployeeId ? new Date().toISOString().slice(0, 10) : null;
        updates.allocationStatus = d.assignedToEmployeeId
          ? 'ASSIGNED'
          : (d.allocationStatus ?? 'RETURNED');
      }
      if (d.conditionStatus !== undefined) updates.conditionStatus = d.conditionStatus;
      if (d.allocationStatus !== undefined) updates.allocationStatus = d.allocationStatus;

      const updated = db
        .update(schema.companyAssets)
        .set(updates)
        .where(eq(schema.companyAssets.id, id))
        .returning()
        .all();
      if (updated.length === 0) {
        res.status(404).json({ error: 'Asset not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'ASSETS',
        actionType: 'UPDATE_ASSET',
        targetEntity: updated[0].assetTag,
        changeSummary: `Updated asset ${updated[0].assetTag} allocation status to ${updated[0].allocationStatus}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update asset');
    }
  });

  router.get('/licenses', (req: AuthenticatedRequest, res: Response) => {
    try {
      const where: string[] = [];
      const params: unknown[] = [];
      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('l.assigned_to_employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const ids = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getDirectReportIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`l.assigned_to_employee_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const rows = sqlite
        .prepare(
          `SELECT
             l.id,
             l.software_name AS softwareName,
             l.vendor,
             l.license_key_masked AS licenseKeyMasked,
             l.monthly_cost AS monthlyCost,
             l.assigned_to_employee_id AS assignedToEmployeeId,
             CASE WHEN e.id IS NOT NULL THEN e.first_name || ' ' || e.last_name ELSE NULL END AS assignedEmployeeName,
             e.employee_code AS assignedEmployeeCode,
             l.status,
             l.assigned_date AS assignedDate
           FROM software_licenses l
           LEFT JOIN employees e ON e.id = l.assigned_to_employee_id
           ${whereSql}
           ORDER BY l.software_name ASC, l.id ASC`
        )
        .all(...params);
      res.json(rows);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load software licenses');
    }
  });

  router.post(
    '/licenses',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = licenseCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid license payload' });
      return;
    }
    try {
      const d = parsed.data;
      const isAssigned = Boolean(d.assignedToEmployeeId);
      const inserted = db
        .insert(schema.softwareLicenses)
        .values({
          softwareName: d.softwareName,
          vendor: d.vendor,
          licenseKeyMasked: maskSensitiveIdentifier(d.licenseKey, 4),
          monthlyCost: d.monthlyCost,
          assignedToEmployeeId: d.assignedToEmployeeId ?? null,
          status: isAssigned ? 'ACTIVE' : 'AVAILABLE',
          assignedDate: isAssigned ? new Date().toISOString().slice(0, 10) : null,
        })
        .returning()
        .all();
      writeAuditLog(sqlite, {
        req,
        module: 'ASSETS',
        actionType: 'CREATE_LICENSE',
        targetEntity: `${d.softwareName} (${d.vendor})`,
        changeSummary: `Added ${d.softwareName} license seat.`,
      });
      res.status(201).json(inserted[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to add software license');
    }
  });

  router.patch(
    '/licenses/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid license ID' });
      return;
    }
    const parsed = licenseUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid license update payload' });
      return;
    }
    try {
      const d = parsed.data;
      const updates: Partial<typeof schema.softwareLicenses.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (d.assignedToEmployeeId !== undefined) {
        updates.assignedToEmployeeId = d.assignedToEmployeeId;
        updates.assignedDate = d.assignedToEmployeeId ? new Date().toISOString().slice(0, 10) : null;
        updates.status = d.assignedToEmployeeId ? 'ACTIVE' : (d.status ?? 'REVOKED');
      }
      if (d.status !== undefined) {
        updates.status = d.status;
        if (d.status === 'REVOKED' || d.status === 'AVAILABLE') {
          updates.assignedToEmployeeId = null;
          updates.assignedDate = null;
        }
      }

      const updated = db
        .update(schema.softwareLicenses)
        .set(updates)
        .where(eq(schema.softwareLicenses.id, id))
        .returning()
        .all();
      if (updated.length === 0) {
        res.status(404).json({ error: 'License not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'ASSETS',
        actionType: 'UPDATE_LICENSE',
        targetEntity: `license#${id} (${updated[0].softwareName})`,
        changeSummary: `Updated ${updated[0].softwareName} license seat status to ${updated[0].status}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update software license');
    }
  });

  router.patch(
    '/rbac/:employeeId',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const employeeId = parseId(String(req.params.employeeId));
    if (!employeeId) {
      res.status(400).json({ error: 'Invalid employee ID' });
      return;
    }
    const parsed = rbacUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid RBAC role' });
      return;
    }
    try {
      const updated = db
        .update(schema.employees)
        .set({ rbacRole: parsed.data.rbacRole, updatedAt: new Date().toISOString() })
        .where(eq(schema.employees.id, employeeId))
        .returning()
        .all();
      if (updated.length === 0) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'SECURITY',
        actionType: 'UPDATE_RBAC_ROLE',
        targetEntity: `${updated[0].employeeCode} (${updated[0].firstName} ${updated[0].lastName})`,
        changeSummary: `Changed employee access role to ${parsed.data.rbacRole}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update RBAC role');
    }
  });

  // =========================================================================
  // TAB 6: PERFORMANCE & APPRAISALS
  // =========================================================================
  router.get('/performance/reviews', (req: AuthenticatedRequest, res: Response) => {
    try {
      const where: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        where.push('pr.employee_id = ?');
        params.push(req.authUser.employeeId ?? -1);
      } else if (req.authUser?.role === 'REPORTING_MANAGER') {
        const reviewees = req.authUser.employeeId
          ? Array.from(new Set([req.authUser.employeeId, ...getAssignedRevieweeIds(sqlite, req.authUser.employeeId)]))
          : [-1];
        where.push(`(pr.employee_id IN (${reviewees.map(() => '?').join(',')}) OR pr.reviewer_id = ?)`);
        params.push(...reviewees, req.authUser.employeeId ?? -1);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const reviews = sqlite
        .prepare(
          `SELECT
             pr.id,
             pr.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             e.designation,
             d.name AS departmentName,
             e.company_level AS companyLevel,
             pr.reviewer_id AS reviewerId,
             r.first_name || ' ' || r.last_name AS reviewerName,
             pr.cycle_name AS cycleName,
             pr.cycle_type AS cycleType,
             pr.kpi_score AS kpiScore,
             pr.self_review_notes AS selfReviewNotes,
             pr.manager_feedback AS managerFeedback,
             pr.promotion_recommended AS promotionRecommended,
             pr.status,
             pr.created_at AS createdAt
           FROM performance_reviews pr
           INNER JOIN employees e ON e.id = pr.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           INNER JOIN employees r ON r.id = pr.reviewer_id
           ${whereSql}
           ORDER BY pr.created_at DESC, pr.id DESC`
        )
        .all(...params) as Array<Record<string, unknown>>;

      const allKpis = sqlite
        .prepare(
          `SELECT
             id,
             review_id AS reviewId,
             employee_id AS employeeId,
             title,
             target_metric AS targetMetric,
             achieved_metric AS achievedMetric,
             weight_pct AS weightPct,
             score
           FROM kpis
           ORDER BY weight_pct DESC, id ASC`
        )
        .all() as Array<{ reviewId: number }>;

      const kpiByReview = new Map<number, Array<Record<string, unknown>>>();
      for (const kpi of allKpis) {
        const list = kpiByReview.get(kpi.reviewId) ?? [];
        list.push(kpi);
        kpiByReview.set(kpi.reviewId, list);
      }

      const enriched = reviews.map((rev) => ({
        ...rev,
        promotionRecommended: Boolean(rev.promotionRecommended),
        kpis: kpiByReview.get(Number(rev.id)) ?? [],
      }));

      res.json(enriched);
    } catch (err) {
      sendSqlError(res, err, 'Failed to load performance reviews');
    }
  });

  router.post(
    '/performance/reviews',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = reviewCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid appraisal payload' });
      return;
    }

    const d = parsed.data;
    if (req.authUser?.role === 'REPORTING_MANAGER') {
      const assignedIds = req.authUser.employeeId
        ? getAssignedRevieweeIds(sqlite, req.authUser.employeeId)
        : [];
      if (!assignedIds.includes(d.employeeId)) {
        res.status(403).json({
          error: 'Reporting Managers can only submit reviews for their assigned reviewees or direct reports.',
        });
        return;
      }
    }

    const effectiveReviewerId =
      req.authUser?.role === 'REPORTING_MANAGER' && req.authUser.employeeId
        ? req.authUser.employeeId
        : d.reviewerId;

    if (d.employeeId === effectiveReviewerId) {
      res.status(400).json({ error: 'Employee and reviewer must be different people.' });
      return;
    }

    try {
      const tx = sqlite.transaction(() => {
        const info = sqlite
          .prepare(
            `INSERT INTO performance_reviews (
               employee_id, reviewer_id, cycle_name, cycle_type, kpi_score,
               self_review_notes, manager_feedback, promotion_recommended, status
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            d.employeeId,
            effectiveReviewerId,
            d.cycleName,
            d.cycleType,
            d.kpiScore,
            d.selfReviewNotes,
            d.managerFeedback,
            d.promotionRecommended ? 1 : 0,
            d.status
          );

        const reviewId = Number(info.lastInsertRowid);
        if (d.kpis && d.kpis.length > 0) {
          const insertKpi = sqlite.prepare(
            `INSERT INTO kpis (review_id, employee_id, title, target_metric, achieved_metric, weight_pct, score)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          );
          for (const kpi of d.kpis) {
            insertKpi.run(
              reviewId,
              d.employeeId,
              kpi.title,
              kpi.targetMetric,
              kpi.achievedMetric,
              kpi.weightPct,
              kpi.score
            );
          }
        }
        return { id: reviewId };
      });

      const created = tx();
      writeAuditLog(sqlite, {
        req,
        module: 'PERFORMANCE',
        actionType: 'CREATE_REVIEW',
        targetEntity: `review#${created.id} (employee#${d.employeeId})`,
        changeSummary: `Submitted ${d.cycleName} review (score ${d.kpiScore}/5.0) for employee #${d.employeeId}.`,
      });
      res.status(201).json(created);
    } catch (err) {
      sendSqlError(res, err, 'Failed to create performance review');
    }
  });

  router.patch(
    '/performance/reviews/:id',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid review ID' });
      return;
    }
    const parsed = reviewUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid review update' });
      return;
    }
    try {
      if (req.authUser?.role === 'REPORTING_MANAGER') {
        const existingRev = sqlite
          .prepare('SELECT employee_id, reviewer_id FROM performance_reviews WHERE id = ?')
          .get(id) as { employee_id: number; reviewer_id: number } | undefined;
        if (!existingRev) {
          res.status(404).json({ error: 'Performance review not found' });
          return;
        }
        const assignedIds = req.authUser.employeeId
          ? getAssignedRevieweeIds(sqlite, req.authUser.employeeId)
          : [];
        if (
          existingRev.reviewer_id !== req.authUser.employeeId &&
          !assignedIds.includes(existingRev.employee_id)
        ) {
          res.status(403).json({ error: 'You can only update reviews for your assigned reviewees.' });
          return;
        }
      }

      const d = parsed.data;
      const updates: Partial<typeof schema.performanceReviews.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (d.kpiScore !== undefined) updates.kpiScore = d.kpiScore;
      if (d.selfReviewNotes !== undefined) updates.selfReviewNotes = d.selfReviewNotes;
      if (d.managerFeedback !== undefined) updates.managerFeedback = d.managerFeedback;
      if (d.promotionRecommended !== undefined) {
        updates.promotionRecommended = d.promotionRecommended ? 1 : 0;
      }
      if (d.status !== undefined) updates.status = d.status;

      const updated = db
        .update(schema.performanceReviews)
        .set(updates)
        .where(eq(schema.performanceReviews.id, id))
        .returning()
        .all();
      if (updated.length === 0) {
        res.status(404).json({ error: 'Performance review not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'PERFORMANCE',
        actionType: 'UPDATE_REVIEW',
        targetEntity: `review#${id}`,
        changeSummary: `Updated performance review #${id}${d.status ? ` status to ${d.status}` : ''}.`,
      });
      res.json(updated[0]);
    } catch (err) {
      sendSqlError(res, err, 'Failed to update performance review');
    }
  });

  // =========================================================================
  // TAB 7: OFFBOARDING & EXIT MANAGEMENT (ACID WORKFLOW — HR / ADMIN ONLY)
  // =========================================================================
  router.get(
    '/offboarding',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
    try {
      const rows = sqlite
        .prepare(
          `SELECT
             o.id,
             o.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             e.designation,
             d.name AS departmentName,
             e.employment_status AS employmentStatus,
             o.exit_type AS exitType,
             o.resignation_date AS resignationDate,
             o.last_working_day AS lastWorkingDay,
             o.exit_reason AS exitReason,
             o.it_clearance AS itClearance,
             o.finance_clearance AS financeClearance,
             o.admin_clearance AS adminClearance,
             o.status,
             o.completed_at AS completedAt,
             (SELECT COUNT(*) FROM company_assets a WHERE a.assigned_to_employee_id = o.employee_id) AS assignedAssetsCount,
             (SELECT COUNT(*) FROM software_licenses l WHERE l.assigned_to_employee_id = o.employee_id AND l.status = 'ACTIVE') AS activeLicensesCount
           FROM offboarding_records o
           INNER JOIN employees e ON e.id = o.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           ORDER BY CASE WHEN o.status = 'IN_PROGRESS' THEN 0 ELSE 1 END, o.last_working_day ASC`
        )
        .all() as Array<Record<string, unknown>>;

      res.json(
        rows.map((r) => ({
          ...r,
          itClearance: Boolean(r.itClearance),
          financeClearance: Boolean(r.financeClearance),
          adminClearance: Boolean(r.adminClearance),
        }))
      );
    } catch (err) {
      sendSqlError(res, err, 'Failed to load offboarding records');
    }
  });

  router.post(
    '/offboarding',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const parsed = offboardingCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid offboarding payload' });
      return;
    }

    try {
      const d = parsed.data;
      const tx = sqlite.transaction(() => {
        const emp = sqlite
          .prepare('SELECT id, employment_status FROM employees WHERE id = ?')
          .get(d.employeeId) as { id: number; employment_status: string } | undefined;

        if (!emp) throw new Error('EMPLOYEE_NOT_FOUND');
        if (emp.employment_status === 'EXITED') throw new Error('ALREADY_EXITED');

        const info = sqlite
          .prepare(
            `INSERT INTO offboarding_records (
               employee_id, exit_type, resignation_date, last_working_day, exit_reason,
               it_clearance, finance_clearance, admin_clearance, status
             ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'IN_PROGRESS')`
          )
          .run(d.employeeId, d.exitType, d.resignationDate, d.lastWorkingDay, d.exitReason);

        sqlite
          .prepare(
            `UPDATE employees
             SET employment_status = 'ON_NOTICE', updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`
          )
          .run(d.employeeId);

        return { id: Number(info.lastInsertRowid) };
      });

      const created = tx();
      writeAuditLog(sqlite, {
        req,
        module: 'OFFBOARDING',
        actionType: 'INITIATE_OFFBOARDING',
        targetEntity: `employee#${d.employeeId} (${d.exitType})`,
        changeSummary: `Initiated ${d.exitType} offboarding for employee #${d.employeeId}; last working day ${d.lastWorkingDay}.`,
      });
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message === 'EMPLOYEE_NOT_FOUND') {
          res.status(404).json({ error: 'Employee not found' });
          return;
        }
        if (err.message === 'ALREADY_EXITED') {
          res.status(400).json({ error: 'Employee has already exited the organization.' });
          return;
        }
      }
      sendSqlError(res, err, 'Failed to initiate offboarding');
    }
  });

  router.patch(
    '/offboarding/:id/clearance',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid offboarding ID' });
      return;
    }
    const parsed = offboardingClearanceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid clearance payload' });
      return;
    }

    try {
      const d = parsed.data;
      const updates: Partial<typeof schema.offboardingRecords.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (d.itClearance !== undefined) updates.itClearance = d.itClearance ? 1 : 0;
      if (d.financeClearance !== undefined) updates.financeClearance = d.financeClearance ? 1 : 0;
      if (d.adminClearance !== undefined) updates.adminClearance = d.adminClearance ? 1 : 0;

      const updated = db
        .update(schema.offboardingRecords)
        .set(updates)
        .where(
          and(
            eq(schema.offboardingRecords.id, id),
            eq(schema.offboardingRecords.status, 'IN_PROGRESS')
          )
        )
        .returning()
        .all();

      if (updated.length === 0) {
        res.status(404).json({ error: 'Active offboarding record not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'OFFBOARDING',
        actionType: 'UPDATE_CLEARANCE',
        targetEntity: `offboarding#${id}`,
        changeSummary: `Updated offboarding clearances for record #${id} (IT=${Boolean(updated[0].itClearance)}, Finance=${Boolean(updated[0].financeClearance)}, Admin=${Boolean(updated[0].adminClearance)}).`,
      });
      res.json({
        ...updated[0],
        itClearance: Boolean(updated[0].itClearance),
        financeClearance: Boolean(updated[0].financeClearance),
        adminClearance: Boolean(updated[0].adminClearance),
      });
    } catch (err) {
      sendSqlError(res, err, 'Failed to update department clearance');
    }
  });

  router.post(
    '/offboarding/:id/complete',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid offboarding ID' });
      return;
    }
    try {
      const result = completeOffboardingTransaction(sqlite, id);
      writeAuditLog(sqlite, {
        req,
        module: 'OFFBOARDING',
        actionType: 'COMPLETE_OFFBOARDING',
        targetEntity: `employee#${result.employeeId}`,
        changeSummary: `Completed ACID offboarding for employee #${result.employeeId}: returned ${result.assetsReturned} assets, revoked ${result.licensesRevoked} licenses, marked EXITED.`,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message === 'NOT_FOUND') {
          res.status(404).json({ error: 'Offboarding record not found' });
          return;
        }
        if (err.message === 'ALREADY_COMPLETED') {
          res.status(409).json({ error: 'Offboarding is already completed.' });
          return;
        }
        if (err.message === 'CLEARANCE_INCOMPLETE') {
          res.status(400).json({
            error: 'All three department clearances (IT, Finance, Admin) must be verified before completing offboarding.',
          });
          return;
        }
      }
      sendSqlError(res, err, 'Failed to complete offboarding transaction');
    }
  });

  // Ensure unused drizzle helpers are cleanly referenced or omitted
  void like;
  void or;
  void desc;
  void sql;
  void isHrOrAdmin;

  return router;
}

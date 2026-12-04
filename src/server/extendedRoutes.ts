import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import {
  buildSummaryPdf,
  generateNextOfferId,
  validateUploadedFilePayload,
  verifyVaultPassword,
} from '../utils/hrisLogic.ts';
import {
  isHrOrAdmin,
  readDocumentBlob,
  requireRoles,
  saveDocumentBlob,
  writeAuditLog,
  type AuthenticatedRequest,
} from './enterpriseSecurity.ts';
import { getCompanySettings } from './governanceRoutes.ts';

export const ALL_DOC_TYPES = [
  'BIRTH_CERTIFICATE',
  'GOVERNMENT_ID',
  'TAX_ID',
  'EDUCATIONAL_CERTIFICATE',
  'EXPERIENCE_LETTER',
  'OFFER_LETTER',
] as const;

export type ExtendedDocType = (typeof ALL_DOC_TYPES)[number];

const offerCreateSchema = z.object({
  candidateName: z.string().trim().min(2, 'Candidate name is required').max(120),
  candidateEmail: z.string().trim().email('Valid candidate email is required').max(150),
  phone: z.string().trim().min(5, 'Phone number is required').max(30),
  designation: z.string().trim().min(2, 'Designation is required').max(120),
  departmentId: z.coerce.number().int().positive('Department is required'),
  companyLevel: z.enum(['L1', 'L2', 'L3', 'L4', 'L5', 'L6']),
  reportingManagerId: z.coerce.number().int().positive().nullable().optional(),
  proposedCtcBase: z.coerce.number().min(0, 'Base CTC must be non-negative'),
  hraAllowance: z.coerce.number().min(0).default(0),
  joiningDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Joining date must be YYYY-MM-DD'),
  offerExpiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Offer expiry date must be YYYY-MM-DD'),
  offerStatus: z.enum(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED']).default('DRAFT'),
});

const offerUpdateSchema = z.object({
  candidateName: z.string().trim().min(2).max(120).optional(),
  candidateEmail: z.string().trim().email().max(150).optional(),
  phone: z.string().trim().min(5).max(30).optional(),
  designation: z.string().trim().min(2).max(120).optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  companyLevel: z.enum(['L1', 'L2', 'L3', 'L4', 'L5', 'L6']).optional(),
  reportingManagerId: z.coerce.number().int().positive().nullable().optional(),
  proposedCtcBase: z.coerce.number().min(0).optional(),
  hraAllowance: z.coerce.number().min(0).optional(),
  joiningDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  offerExpiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  offerStatus: z
    .enum(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED_TO_EMPLOYEE'])
    .optional(),
});

const leadershipReassignSchema = z.object({
  reportingManagerId: z.coerce.number().int().positive().nullable().optional(),
  assignedReviewerId: z.coerce.number().int().positive().nullable().optional(),
  departmentHead: z.boolean().optional(),
  reportingManager: z.boolean().optional(),
  performanceReviewer: z.boolean().optional(),
});

const vaultUnlockSchema = z.object({
  password: z.string().trim().min(1, 'Password is required').max(32),
  accessedBy: z.string().trim().min(1).max(120).default('Marcus Vance (HR Director)'),
});

const vaultUploadSchema = z.object({
  docType: z.enum(ALL_DOC_TYPES),
  documentName: z.string().trim().min(1).max(160),
  mimeType: z.string().trim().min(1).max(80),
  base64Data: z.string().min(4),
  remarks: z.string().trim().max(300).optional().nullable(),
});

interface VaultSession {
  folderId: number;
  employeeId: number;
  expiresAt: number;
}

export function persistUploadedFile(
  uploadsDir: string,
  payload: { fileName: string; mimeType: string; base64Data: string }
): {
  storedFilename: string;
  mimeType: string;
  fileSize: number;
  safeOriginalName: string;
  buffer: Buffer;
} {
  const validated = validateUploadedFilePayload(payload);
  const storedFilename = `${crypto.randomUUID()}${validated.ext}`;
  const resolvedBase = path.resolve(uploadsDir);
  const resolvedTarget = path.resolve(resolvedBase, storedFilename);

  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid file storage path');
  }

  fs.mkdirSync(resolvedBase, { recursive: true });
  fs.writeFileSync(resolvedTarget, validated.buffer);

  return {
    storedFilename,
    mimeType: validated.mimeType,
    fileSize: validated.size,
    safeOriginalName: validated.safeOriginalName,
    buffer: validated.buffer,
  };
}

function parseId(param: string): number | null {
  const n = Number(param);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function reassignLeadershipTransaction(
  sqlite: Database.Database,
  employeeId: number,
  input: {
    reportingManagerId?: number | null;
    assignedReviewerId?: number | null;
    departmentHead?: boolean;
    reportingManager?: boolean;
    performanceReviewer?: boolean;
  }
): { updated: true } {
  if (input.reportingManagerId === employeeId) {
    throw new Error('SELF_MANAGER');
  }
  if (input.assignedReviewerId === employeeId) {
    throw new Error('SELF_REVIEWER');
  }

  const tx = sqlite.transaction(() => {
    const emp = sqlite.prepare('SELECT id FROM employees WHERE id = ?').get(employeeId);
    if (!emp) throw new Error('NOT_FOUND');

    if (input.reportingManagerId !== undefined) {
      sqlite
        .prepare(
          'UPDATE employees SET reporting_manager_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        )
        .run(input.reportingManagerId, employeeId);
    }

    // Ensure leadership_roles row exists for employee
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO leadership_roles (
           employee_id, department_head, reporting_manager, performance_reviewer, assigned_reviewer_id
         ) VALUES (?, 0, 0, 0, ?)`
      )
      .run(employeeId, input.assignedReviewerId ?? null);

    if (input.assignedReviewerId !== undefined) {
      sqlite
        .prepare(
          `UPDATE leadership_roles
           SET assigned_reviewer_id = ?, updated_at = CURRENT_TIMESTAMP
           WHERE employee_id = ?`
        )
        .run(input.assignedReviewerId, employeeId);

      // Keep latest non-finalized review in sync if one exists
      if (input.assignedReviewerId !== null) {
        sqlite
          .prepare(
            `UPDATE performance_reviews
             SET reviewer_id = ?, updated_at = CURRENT_TIMESTAMP
             WHERE employee_id = ? AND status != 'FINALIZED'`
          )
          .run(input.assignedReviewerId, employeeId);

        // Ensure the new reviewer has performance_reviewer flag set
        sqlite
          .prepare(
            `INSERT INTO leadership_roles (employee_id, performance_reviewer)
             VALUES (?, 1)
             ON CONFLICT(employee_id) DO UPDATE SET performance_reviewer = 1, updated_at = CURRENT_TIMESTAMP`
          )
          .run(input.assignedReviewerId);
      }
    }

    if (input.reportingManagerId) {
      sqlite
        .prepare(
          `INSERT INTO leadership_roles (employee_id, reporting_manager)
           VALUES (?, 1)
           ON CONFLICT(employee_id) DO UPDATE SET reporting_manager = 1, updated_at = CURRENT_TIMESTAMP`
        )
        .run(input.reportingManagerId);
    }

    if (input.departmentHead !== undefined) {
      sqlite
        .prepare(
          'UPDATE leadership_roles SET department_head = ?, updated_at = CURRENT_TIMESTAMP WHERE employee_id = ?'
        )
        .run(input.departmentHead ? 1 : 0, employeeId);
    }
    if (input.reportingManager !== undefined) {
      sqlite
        .prepare(
          'UPDATE leadership_roles SET reporting_manager = ?, updated_at = CURRENT_TIMESTAMP WHERE employee_id = ?'
        )
        .run(input.reportingManager ? 1 : 0, employeeId);
    }
    if (input.performanceReviewer !== undefined) {
      sqlite
        .prepare(
          'UPDATE leadership_roles SET performance_reviewer = ?, updated_at = CURRENT_TIMESTAMP WHERE employee_id = ?'
        )
        .run(input.performanceReviewer ? 1 : 0, employeeId);
    }

    return { updated: true as const };
  });

  return tx();
}

export function mountExtendedRoutes(
  router: Router,
  sqlite: Database.Database,
  uploadsDir: string
): void {
  const vaultSessions = new Map<string, VaultSession>();

  const getValidVaultSession = (req: Request): VaultSession | null => {
    const token = req.header('x-vault-token')?.trim();
    if (!token) return null;
    const session = vaultSessions.get(token);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      vaultSessions.delete(token);
      return null;
    }
    return session;
  };

  // =========================================================================
  // TAB 2A: OFFER LETTERS & APPLICANTS (HR / ADMIN ONLY)
  // =========================================================================
  router.get('/offers', requireRoles('SUPER_ADMIN', 'HR_MANAGER'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

      const where: string[] = [];
      const params: unknown[] = [];

      if (['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED_TO_EMPLOYEE'].includes(status)) {
        where.push('o.offer_status = ?');
        params.push(status);
      }
      if (search) {
        const p = `%${search}%`;
        where.push('(o.offer_id LIKE ? OR o.candidate_name LIKE ? OR o.candidate_email LIKE ? OR o.designation LIKE ?)');
        params.push(p, p, p, p);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = sqlite
        .prepare(
          `SELECT
             o.id,
             o.offer_id AS offerId,
             o.candidate_name AS candidateName,
             o.candidate_email AS candidateEmail,
             o.phone,
             o.designation,
             o.department_id AS departmentId,
             d.name AS departmentName,
             d.code AS departmentCode,
             o.company_level AS companyLevel,
             o.reporting_manager_id AS reportingManagerId,
             CASE WHEN m.id IS NOT NULL THEN m.first_name || ' ' || m.last_name ELSE NULL END AS reportingManagerName,
             m.designation AS reportingManagerDesignation,
             o.proposed_ctc_base AS proposedCtcBase,
             o.hra_allowance AS hraAllowance,
             o.joining_date AS joiningDate,
             o.offer_expiry_date AS offerExpiryDate,
             o.offer_status AS offerStatus,
             o.converted_employee_id AS convertedEmployeeId,
             ce.employee_code AS convertedEmployeeCode,
             o.generated_at AS generatedAt
           FROM offer_letters o
           INNER JOIN departments d ON d.id = o.department_id
           LEFT JOIN employees m ON m.id = o.reporting_manager_id
           LEFT JOIN employees ce ON ce.id = o.converted_employee_id
           ${whereSql}
           ORDER BY o.generated_at DESC, o.id DESC`
        )
        .all(...params);

      res.json(rows);
    } catch (err) {
      console.error('[Offers GET Error]', err);
      res.status(500).json({ error: 'Failed to load offer letters' });
    }
  });

  router.post('/offers', requireRoles('SUPER_ADMIN', 'HR_MANAGER'), (req: AuthenticatedRequest, res: Response) => {
    const parsed = offerCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid offer letter data' });
      return;
    }

    try {
      const d = parsed.data;
      const created = sqlite.transaction(() => {
        const existing = sqlite
          .prepare('SELECT offer_id FROM offer_letters')
          .all() as Array<{ offer_id: string }>;
        const nextOfferId = generateNextOfferId(existing.map((r) => r.offer_id));

        const info = sqlite
          .prepare(
            `INSERT INTO offer_letters (
               offer_id, candidate_name, candidate_email, phone, designation, department_id,
               company_level, reporting_manager_id, proposed_ctc_base, hra_allowance,
               joining_date, offer_expiry_date, offer_status, generated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
          )
          .run(
            nextOfferId,
            d.candidateName,
            d.candidateEmail,
            d.phone,
            d.designation,
            d.departmentId,
            d.companyLevel,
            d.reportingManagerId ?? null,
            d.proposedCtcBase,
            d.hraAllowance,
            d.joiningDate,
            d.offerExpiryDate,
            d.offerStatus
          );

        return { id: Number(info.lastInsertRowid), offerId: nextOfferId };
      })();

      writeAuditLog(sqlite, {
        req,
        module: 'OFFER_LETTERS',
        actionType: 'CREATE_OFFER',
        targetEntity: `${created.offerId} (${d.candidateName})`,
        changeSummary: `Generated offer letter ${created.offerId} for ${d.candidateName} (${d.designation}, ${d.companyLevel}).`,
      });

      res.status(201).json(created);
    } catch (err) {
      console.error('[Offers POST Error]', err);
      res.status(500).json({ error: 'Failed to create offer letter' });
    }
  });

  router.patch('/offers/:id', requireRoles('SUPER_ADMIN', 'HR_MANAGER'), (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid offer ID' });
      return;
    }
    const parsed = offerUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid offer update' });
      return;
    }

    try {
      const d = parsed.data;
      const fields: string[] = [];
      const values: unknown[] = [];

      const map: Array<[keyof typeof d, string]> = [
        ['candidateName', 'candidate_name'],
        ['candidateEmail', 'candidate_email'],
        ['phone', 'phone'],
        ['designation', 'designation'],
        ['departmentId', 'department_id'],
        ['companyLevel', 'company_level'],
        ['reportingManagerId', 'reporting_manager_id'],
        ['proposedCtcBase', 'proposed_ctc_base'],
        ['hraAllowance', 'hra_allowance'],
        ['joiningDate', 'joining_date'],
        ['offerExpiryDate', 'offer_expiry_date'],
        ['offerStatus', 'offer_status'],
      ];

      for (const [key, col] of map) {
        if (d[key] !== undefined) {
          fields.push(`${col} = ?`);
          values.push(d[key]);
        }
      }

      if (fields.length === 0) {
        res.status(400).json({ error: 'No fields provided for update' });
        return;
      }

      fields.push('updated_at = CURRENT_TIMESTAMP');
      values.push(id);

      const info = sqlite
        .prepare(`UPDATE offer_letters SET ${fields.join(', ')} WHERE id = ?`)
        .run(...values);

      if (info.changes === 0) {
        res.status(404).json({ error: 'Offer letter not found' });
        return;
      }
      writeAuditLog(sqlite, {
        req,
        module: 'OFFER_LETTERS',
        actionType: 'UPDATE_OFFER',
        targetEntity: `offer_letters#${id}`,
        changeSummary: `Updated offer letter #${id}${d.offerStatus ? ` status to ${d.offerStatus}` : ''}.`,
      });
      res.json({ id, updated: true });
    } catch (err) {
      console.error('[Offers PATCH Error]', err);
      res.status(500).json({ error: 'Failed to update offer letter' });
    }
  });

  // =========================================================================
  // TAB 8: LEADERSHIP & REPORTING HIERARCHY
  // =========================================================================
  router.get(
    '/leadership/overview',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'REPORTING_MANAGER'),
    (_req: AuthenticatedRequest, res: Response) => {
    try {
      const rawMatrix = sqlite
        .prepare(
          `SELECT
             e.id,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             e.designation,
             e.department_id AS departmentId,
             d.name AS departmentName,
             d.code AS departmentCode,
             e.company_level AS companyLevel,
             e.employment_status AS employmentStatus,
             e.reporting_manager_id AS reportingManagerId,
             CASE WHEN m.id IS NOT NULL THEN m.first_name || ' ' || m.last_name ELSE NULL END AS reportingManagerName,
             m.employee_code AS reportingManagerCode,
             COALESCE(lr.department_head, 0) AS departmentHead,
             COALESCE(lr.reporting_manager, 0) AS reportingManager,
             COALESCE(lr.performance_reviewer, 0) AS performanceReviewer,
             COALESCE(
               lr.assigned_reviewer_id,
               (SELECT pr.reviewer_id FROM performance_reviews pr WHERE pr.employee_id = e.id ORDER BY pr.id DESC LIMIT 1)
             ) AS assignedReviewerId,
             (SELECT COUNT(*) FROM employees dr WHERE dr.reporting_manager_id = e.id AND dr.employment_status != 'EXITED') AS directReportsCount,
             (SELECT COUNT(*) FROM leadership_roles lr2
                INNER JOIN employees e2 ON e2.id = lr2.employee_id
                WHERE lr2.assigned_reviewer_id = e.id AND e2.employment_status != 'EXITED') AS assignedRevieweesCount
           FROM employees e
           INNER JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees m ON m.id = e.reporting_manager_id
           LEFT JOIN leadership_roles lr ON lr.employee_id = e.id
           ORDER BY e.company_level DESC, e.employee_code ASC`
        )
        .all() as Array<{
        id: number;
        employeeCode: string;
        employeeName: string;
        designation: string;
        departmentId: number;
        departmentName: string;
        departmentCode: string;
        companyLevel: string;
        employmentStatus: string;
        reportingManagerId: number | null;
        reportingManagerName: string | null;
        reportingManagerCode: string | null;
        departmentHead: number;
        reportingManager: number;
        performanceReviewer: number;
        assignedReviewerId: number | null;
        directReportsCount: number;
        assignedRevieweesCount: number;
      }>;

      const byId = new Map(rawMatrix.map((row) => [row.id, row]));

      // Determine Department Head per department
      const deptHeadByDept = new Map<number, { id: number; name: string; code: string }>();
      for (const row of rawMatrix) {
        if (row.departmentHead === 1 && row.employmentStatus !== 'EXITED' && !deptHeadByDept.has(row.departmentId)) {
          deptHeadByDept.set(row.departmentId, {
            id: row.id,
            name: row.employeeName,
            code: row.employeeCode,
          });
        }
      }

      const matrix = rawMatrix.map((row) => {
        const reviewer = row.assignedReviewerId ? byId.get(row.assignedReviewerId) : undefined;
        const deptHead = deptHeadByDept.get(row.departmentId);
        return {
          ...row,
          departmentHead: Boolean(row.departmentHead),
          reportingManager: Boolean(row.reportingManager) || row.directReportsCount > 0,
          performanceReviewer: Boolean(row.performanceReviewer) || row.assignedRevieweesCount > 0,
          assignedReviewerName: reviewer ? reviewer.employeeName : null,
          assignedReviewerCode: reviewer ? reviewer.employeeCode : null,
          departmentHeadId: deptHead?.id ?? null,
          departmentHeadName: deptHead?.name ?? null,
        };
      });

      const keyPeople = matrix.filter(
        (m) =>
          m.employmentStatus !== 'EXITED' &&
          (m.departmentHead || m.reportingManager || m.performanceReviewer)
      );

      res.json({ keyPeople, matrix });
    } catch (err) {
      console.error('[Leadership GET Error]', err);
      res.status(500).json({ error: 'Failed to load leadership hierarchy' });
    }
  });

  router.patch(
    '/leadership/reassign/:employeeId',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER'),
    (req: AuthenticatedRequest, res: Response) => {
    const employeeId = parseId(String(req.params.employeeId));
    if (!employeeId) {
      res.status(400).json({ error: 'Invalid employee ID' });
      return;
    }
    const parsed = leadershipReassignSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid reassignment payload' });
      return;
    }

    try {
      const result = reassignLeadershipTransaction(sqlite, employeeId, parsed.data);
      writeAuditLog(sqlite, {
        req,
        module: 'LEADERSHIP',
        actionType: 'REASSIGN_HIERARCHY',
        targetEntity: `employee#${employeeId}`,
        changeSummary: `Updated leadership/reporting assignment for employee #${employeeId}.`,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message === 'NOT_FOUND') {
          res.status(404).json({ error: 'Employee not found' });
          return;
        }
        if (err.message === 'SELF_MANAGER') {
          res.status(400).json({ error: 'An employee cannot report to themselves.' });
          return;
        }
        if (err.message === 'SELF_REVIEWER') {
          res.status(400).json({ error: 'An employee cannot be their own performance reviewer.' });
          return;
        }
      }
      console.error('[Leadership Reassign Error]', err);
      res.status(500).json({ error: 'Failed to reassign leadership mapping' });
    }
  });

  // =========================================================================
  // TAB 9: ENCRYPTED DOCUMENT VAULT (DOB DDMMYYYY GATE)
  // =========================================================================
  router.get(
    '/vault/folders',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    try {
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const where: string[] = [];
      const params: unknown[] = [];

      if (req.authUser?.role === 'EMPLOYEE') {
        if (!req.authUser.employeeId) {
          res.json([]);
          return;
        }
        where.push('vf.employee_id = ?');
        params.push(req.authUser.employeeId);
      }
      if (search) {
        where.push(`(e.employee_code LIKE ? OR e.first_name LIKE ? OR e.last_name LIKE ? OR d.name LIKE ?)`);
        params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      // Explicitly never select encryption_hash or raw DOB!
      const rows = sqlite
        .prepare(
          `SELECT
             vf.id,
             vf.folder_id AS folderId,
             vf.employee_id AS employeeId,
             e.employee_code AS employeeCode,
             e.first_name || ' ' || e.last_name AS employeeName,
             e.designation,
             d.name AS departmentName,
             e.employment_status AS employmentStatus,
             vf.is_locked AS isLocked,
             vf.last_accessed_by AS lastAccessedBy,
             vf.last_accessed_at AS lastAccessedAt,
             (SELECT COUNT(*) FROM employee_documents doc WHERE doc.employee_id = e.id) AS documentCount,
             (SELECT COUNT(*) FROM employee_documents doc WHERE doc.employee_id = e.id AND doc.verification_status = 'PENDING') AS pendingCount,
             (SELECT COUNT(*) FROM employee_documents doc WHERE doc.employee_id = e.id AND doc.verification_status = 'VERIFIED') AS verifiedCount
           FROM document_vault_folders vf
           INNER JOIN employees e ON e.id = vf.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           ${whereSql}
           ORDER BY e.employee_code ASC`
        )
        .all(...params) as Array<Record<string, unknown>>;

      res.json(
        rows.map((r) => ({
          ...r,
          isLocked: true, // Always render locked by default until unlocked in active session
        }))
      );
    } catch (err) {
      console.error('[Vault Folders GET Error]', err);
      res.status(500).json({ error: 'Failed to load vault folders' });
    }
  });

  router.post(
    '/vault/folders/:id/unlock',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid folder ID' });
      return;
    }
    const parsed = vaultUnlockSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter the employee DOB password in DDMMYYYY format.' });
      return;
    }

    try {
      const folder = sqlite
        .prepare(
          `SELECT vf.id, vf.folder_id AS folderId, vf.employee_id AS employeeId, vf.encryption_hash AS encryptionHash,
                  e.employee_code AS employeeCode, e.first_name || ' ' || e.last_name AS employeeName,
                  d.name AS departmentName, e.designation
           FROM document_vault_folders vf
           INNER JOIN employees e ON e.id = vf.employee_id
           INNER JOIN departments d ON d.id = e.department_id
           WHERE vf.id = ?`
        )
        .get(id) as
        | {
            id: number;
            folderId: string;
            employeeId: number;
            encryptionHash: string;
            employeeCode: string;
            employeeName: string;
            departmentName: string;
            designation: string;
          }
        | undefined;

      if (!folder) {
        res.status(404).json({ error: 'Vault folder not found' });
        return;
      }

      if (!isHrOrAdmin(req.authUser) && folder.employeeId !== req.authUser?.employeeId) {
        res.status(403).json({ error: 'You can only unlock your own encrypted document folder.' });
        return;
      }

      if (!verifyVaultPassword(parsed.data.password, folder.encryptionHash)) {
        res.status(401).json({
          error: 'Incorrect password. Enter the employee Date of Birth strictly in DDMMYYYY format.',
        });
        return;
      }

      const actorLabel = req.authUser
        ? `${req.authUser.displayName} (${req.authUser.role.replace(/_/g, ' ')})`
        : parsed.data.accessedBy;
      const accessedAt = new Date().toISOString();
      sqlite
        .prepare(
          `UPDATE document_vault_folders
           SET is_locked = 0, last_accessed_by = ?, last_accessed_at = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .run(actorLabel, accessedAt, id);

      const unlockToken = crypto.randomBytes(24).toString('hex');
      vaultSessions.set(unlockToken, {
        folderId: folder.id,
        employeeId: folder.employeeId,
        expiresAt: Date.now() + 15 * 60 * 1000,
      });

      writeAuditLog(sqlite, {
        req,
        module: 'DOCUMENT_VAULT',
        actionType: 'UNLOCK_FOLDER',
        targetEntity: `${folder.folderId} (${folder.employeeName})`,
        changeSummary: `Unlocked encrypted DOB-protected vault folder for ${folder.employeeName} (${folder.employeeCode}).`,
      });

      const documents = sqlite
        .prepare(
          `SELECT
             doc.id,
             doc.employee_id AS employeeId,
             doc.doc_type AS docType,
             doc.document_name AS documentName,
             doc.file_url AS fileUrl,
             doc.mime_type AS mimeType,
             doc.file_size AS fileSize,
             doc.verification_status AS verificationStatus,
             doc.verified_by AS verifiedBy,
             CASE WHEN v.id IS NOT NULL THEN v.first_name || ' ' || v.last_name ELSE NULL END AS verifiedByName,
             doc.remarks,
             doc.created_at AS createdAt
           FROM employee_documents doc
           LEFT JOIN employees v ON v.id = doc.verified_by
           WHERE doc.employee_id = ?
           ORDER BY doc.created_at DESC, doc.id DESC`
        )
        .all(folder.employeeId);

      res.json({
        unlockToken,
        folder: {
          id: folder.id,
          folderId: folder.folderId,
          employeeId: folder.employeeId,
          employeeCode: folder.employeeCode,
          employeeName: folder.employeeName,
          departmentName: folder.departmentName,
          designation: folder.designation,
          isLocked: false,
          lastAccessedBy: actorLabel,
          lastAccessedAt: accessedAt,
        },
        documents,
      });
    } catch (err) {
      console.error('[Vault Unlock Error]', err);
      res.status(500).json({ error: 'Failed to unlock vault folder' });
    }
  });

  router.post(
    '/vault/folders/:id/lock',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid folder ID' });
      return;
    }
    const token = req.header('x-vault-token')?.trim();
    if (token) {
      vaultSessions.delete(token);
    }
    try {
      sqlite
        .prepare('UPDATE document_vault_folders SET is_locked = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(id);
      res.json({ locked: true });
    } catch (err) {
      console.error('[Vault Lock Error]', err);
      res.status(500).json({ error: 'Failed to lock vault folder' });
    }
  });

  router.post(
    '/vault/folders/:id/documents',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    const id = parseId(String(req.params.id));
    if (!id) {
      res.status(400).json({ error: 'Invalid folder ID' });
      return;
    }

    const session = getValidVaultSession(req);
    if (!session || session.folderId !== id) {
      res.status(401).json({ error: 'Vault folder is locked. Unlock with employee DOB first.' });
      return;
    }

    if (!isHrOrAdmin(req.authUser) && session.employeeId !== req.authUser?.employeeId) {
      res.status(403).json({ error: 'You can only upload documents into your own vault folder.' });
      return;
    }

    const parsed = vaultUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid document upload' });
      return;
    }

    try {
      const d = parsed.data;
      const saved = persistUploadedFile(uploadsDir, {
        fileName: d.documentName,
        mimeType: d.mimeType,
        base64Data: d.base64Data,
      });

      const docId = sqlite.transaction(() => {
        const info = sqlite
          .prepare(
            `INSERT INTO employee_documents (
               employee_id, doc_type, document_name, file_url, stored_filename, mime_type, file_size,
               verification_status, remarks
             ) VALUES (?, ?, ?, '', ?, ?, ?, 'PENDING', ?)`
          )
          .run(
            session.employeeId,
            d.docType,
            saved.safeOriginalName,
            saved.storedFilename,
            saved.mimeType,
            saved.fileSize,
            d.remarks ?? 'Uploaded via Encrypted Document Vault'
          );

        const insertedId = Number(info.lastInsertRowid);
        const fileUrl = `/api/vault/documents/${insertedId}/file`;
        sqlite
          .prepare('UPDATE employee_documents SET file_url = ? WHERE id = ?')
          .run(fileUrl, insertedId);

        // Persist real binary blob inside SQL document_blobs table (S3/Supabase-ready adapter)
        saveDocumentBlob(sqlite, {
          documentId: insertedId,
          storageKey: saved.storedFilename,
          mimeType: saved.mimeType,
          buffer: saved.buffer,
        });

        return insertedId;
      })();

      writeAuditLog(sqlite, {
        req,
        module: 'DOCUMENT_VAULT',
        actionType: 'UPLOAD_DOCUMENT',
        targetEntity: `employee#${session.employeeId} / ${saved.safeOriginalName}`,
        changeSummary: `Uploaded ${d.docType} (${saved.safeOriginalName}, ${saved.fileSize} bytes) into SQL document_blobs storage.`,
      });

      const created = sqlite
        .prepare(
          `SELECT id, employee_id AS employeeId, doc_type AS docType, document_name AS documentName,
                  file_url AS fileUrl, mime_type AS mimeType, file_size AS fileSize,
                  verification_status AS verificationStatus, remarks, created_at AS createdAt
           FROM employee_documents WHERE id = ?`
        )
        .get(docId);

      res.status(201).json(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to upload document';
      if (
        msg.includes('Only PDF') ||
        msg.includes('exceeds') ||
        msg.includes('do not match') ||
        msg.includes('empty')
      ) {
        res.status(400).json({ error: msg });
        return;
      }
      console.error('[Vault Upload Error]', err);
      res.status(500).json({ error: 'Failed to store document in vault' });
    }
  });

  router.get(
    '/vault/documents/:docId/file',
    requireRoles('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE'),
    (req: AuthenticatedRequest, res: Response) => {
    const docId = parseId(String(req.params.docId));
    if (!docId) {
      res.status(400).json({ error: 'Invalid document ID' });
      return;
    }

    const session = getValidVaultSession(req);
    if (!session) {
      res.status(401).json({ error: 'Vault access denied. Unlock folder first.' });
      return;
    }

    try {
      const doc = sqlite
        .prepare(
          `SELECT doc.id, doc.employee_id AS employeeId, doc.doc_type AS docType,
                  doc.document_name AS documentName, doc.stored_filename AS storedFilename,
                  doc.mime_type AS mimeType, doc.verification_status AS verificationStatus,
                  doc.remarks, doc.created_at AS createdAt,
                  e.employee_code AS employeeCode, e.first_name || ' ' || e.last_name AS employeeName
           FROM employee_documents doc
           INNER JOIN employees e ON e.id = doc.employee_id
           WHERE doc.id = ?`
        )
        .get(docId) as
        | {
            id: number;
            employeeId: number;
            docType: string;
            documentName: string;
            storedFilename: string | null;
            mimeType: string | null;
            verificationStatus: string;
            remarks: string | null;
            createdAt: string;
            employeeCode: string;
            employeeName: string;
          }
        | undefined;

      if (!doc || doc.employeeId !== session.employeeId) {
        res.status(404).json({ error: 'Document not found in this unlocked folder.' });
        return;
      }

      if (!isHrOrAdmin(req.authUser) && doc.employeeId !== req.authUser?.employeeId) {
        res.status(403).json({ error: 'Access denied to another employee document.' });
        return;
      }

      const disposition = req.query.download === '1' ? 'attachment' : 'inline';
      const safeDownloadName = doc.documentName.replace(/[^a-zA-Z0-9._ -]/g, '_');

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');

      // 1. Primary: serve binary payload directly from SQL document_blobs storage
      const blob = readDocumentBlob(sqlite, doc.id);
      if (blob) {
        res.setHeader('Content-Type', blob.mimeType || 'application/octet-stream');
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeDownloadName}"`);
        res.send(blob.buffer);
        return;
      }

      // 2. Fallback: local uploadsDir file if pre-blob upload
      if (doc.storedFilename) {
        const baseDir = path.resolve(uploadsDir);
        const targetPath = path.resolve(baseDir, path.basename(doc.storedFilename));
        if (targetPath.startsWith(baseDir + path.sep) && fs.existsSync(targetPath)) {
          res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
          res.setHeader(
            'Content-Disposition',
            `${disposition}; filename="${safeDownloadName}"`
          );
          fs.createReadStream(targetPath).pipe(res);
          return;
        }
      }

      // 3. Seeded metadata certificate fallback with dynamic company branding
      const company = getCompanySettings(sqlite);
      const pdfBuffer = buildSummaryPdf([
        `${company.companyName.toUpperCase()} — ENCRYPTED DOCUMENT VAULT RECORD`,
        '----------------------------------------------------------------------',
        `Legal Entity: ${company.legalEntityName}`,
        `Employee: ${doc.employeeName} (${doc.employeeCode})`,
        `Document Title: ${doc.documentName}`,
        `Document Category: ${doc.docType.replace(/_/g, ' ')}`,
        `Verification Status: ${doc.verificationStatus}`,
        `Recorded At: ${doc.createdAt}`,
        `Remarks: ${doc.remarks || 'Standard HR compliance filing'}`,
        ' ',
        'This verified vault copy was generated securely from the normalized SQL archive.',
      ]);
      const pdfName = safeDownloadName.toLowerCase().endsWith('.pdf')
        ? safeDownloadName
        : `${safeDownloadName}.pdf`;

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${disposition}; filename="${pdfName}"`);
      res.send(pdfBuffer);
    } catch (err) {
      console.error('[Vault File Serve Error]', err);
      res.status(500).json({ error: 'Failed to retrieve vault file' });
    }
  });
}


import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import type { AuthRole, AuthUser } from '../types/hris.ts';
import { formatDobToVaultPassword } from '../utils/hrisLogic.ts';

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUser;
  rawSessionToken?: string;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export function extractClientIp(req: Request): string {
  const fwd = req.header('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket?.remoteAddress || '127.0.0.1';
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.header('authorization') ?? '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length >= 16 ? token : null;
}

export function loadAuthUserById(sqlite: Database.Database, userId: number): AuthUser | null {
  const row = sqlite
    .prepare(
      `SELECT
         u.user_id AS userId,
         u.employee_id AS employeeId,
         e.employee_code AS employeeCode,
         u.display_name AS displayName,
         u.email,
         u.role,
         u.is_active AS isActive,
         u.last_login AS lastLogin,
         e.designation,
         e.dob,
         d.name AS departmentName
       FROM users u
       LEFT JOIN employees e ON e.id = u.employee_id
       LEFT JOIN departments d ON d.id = e.department_id
       WHERE u.user_id = ?`
    )
    .get(userId) as
    | {
        userId: number;
        employeeId: number | null;
        employeeCode: string | null;
        displayName: string;
        email: string;
        role: AuthRole;
        isActive: number;
        lastLogin: string | null;
        designation: string | null;
        dob: string | null;
        departmentName: string | null;
      }
    | undefined;

  if (!row || !row.isActive) return null;

  let dobHintDdmmyyyy: string | null = null;
  if (row.dob) {
    try {
      dobHintDdmmyyyy = formatDobToVaultPassword(row.dob);
    } catch {
      dobHintDdmmyyyy = null;
    }
  }

  return {
    userId: row.userId,
    employeeId: row.employeeId,
    employeeCode: row.employeeCode,
    displayName: row.displayName,
    email: row.email,
    role: row.role,
    designation: row.designation,
    departmentName: row.departmentName,
    dobHintDdmmyyyy,
    lastLogin: row.lastLogin,
  };
}

export function createUserSession(
  sqlite: Database.Database,
  userId: number,
  meta: { ipAddress: string; userAgent: string }
): { token: string; expiresAt: string } {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  sqlite.transaction(() => {
    // Prune expired sessions opportunistically
    sqlite.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);

    sqlite
      .prepare(
        `INSERT INTO sessions (session_id, user_id, ip_address, user_agent, expires_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(tokenHash, userId, meta.ipAddress, meta.userAgent.slice(0, 200), expiresAt);

    sqlite
      .prepare('UPDATE users SET last_login = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?')
      .run(nowIso, userId);
  })();

  return { token: rawToken, expiresAt };
}

export function authenticateSessionToken(
  sqlite: Database.Database,
  rawToken: string
): AuthUser | null {
  const tokenHash = hashSessionToken(rawToken);
  const sessionRow = sqlite
    .prepare('SELECT session_id, user_id, expires_at FROM sessions WHERE session_id = ?')
    .get(tokenHash) as { session_id: string; user_id: number; expires_at: string } | undefined;

  if (!sessionRow) return null;
  if (new Date(sessionRow.expires_at).getTime() <= Date.now()) {
    sqlite.prepare('DELETE FROM sessions WHERE session_id = ?').run(tokenHash);
    return null;
  }

  return loadAuthUserById(sqlite, sessionRow.user_id);
}

export function revokeSessionToken(sqlite: Database.Database, rawToken: string): void {
  const tokenHash = hashSessionToken(rawToken);
  sqlite.prepare('DELETE FROM sessions WHERE session_id = ?').run(tokenHash);
}

export function isHrOrAdmin(user?: AuthUser | null): boolean {
  return Boolean(user && (user.role === 'SUPER_ADMIN' || user.role === 'HR_MANAGER'));
}

export function getDirectReportIds(sqlite: Database.Database, managerEmployeeId: number): number[] {
  const rows = sqlite
    .prepare('SELECT id FROM employees WHERE reporting_manager_id = ?')
    .all(managerEmployeeId) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

export function getAssignedRevieweeIds(
  sqlite: Database.Database,
  reviewerEmployeeId: number
): number[] {
  const rows = sqlite
    .prepare(
      `SELECT DISTINCT emp_id AS id FROM (
         SELECT id AS emp_id FROM employees WHERE reporting_manager_id = ?
         UNION
         SELECT employee_id AS emp_id FROM leadership_roles WHERE assigned_reviewer_id = ?
         UNION
         SELECT employee_id AS emp_id FROM performance_reviews WHERE reviewer_id = ?
       )`
    )
    .all(reviewerEmployeeId, reviewerEmployeeId, reviewerEmployeeId) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

const PUBLIC_API_PATHS = new Set([
  '/auth/login',
  '/auth/demo-login',
  '/settings/public',
  '/webhooks/payout-status',
]);

export function createAuthMiddleware(sqlite: Database.Database) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (PUBLIC_API_PATHS.has(req.path)) {
      next();
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentication required. Please sign in to continue.' });
      return;
    }

    const user = authenticateSessionToken(sqlite, token);
    if (!user) {
      res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
      return;
    }

    req.authUser = user;
    req.rawSessionToken = token;
    next();
  };
}

export function requireRoles(...allowedRoles: AuthRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!allowedRoles.includes(req.authUser.role)) {
      res.status(403).json({
        error: `Access denied. Role "${req.authUser.role}" does not have permission for this action.`,
      });
      return;
    }
    next();
  };
}

export function writeAuditLog(
  sqlite: Database.Database,
  entry: {
    req?: AuthenticatedRequest;
    actorUserId?: number | null;
    actorName?: string;
    actorRole?: string;
    module: string;
    actionType: string;
    targetEntity: string;
    changeSummary: string;
    ipAddress?: string;
  }
): void {
  try {
    const actorUserId = entry.actorUserId ?? entry.req?.authUser?.userId ?? null;
    const actorName = entry.actorName ?? entry.req?.authUser?.displayName ?? 'System';
    const actorRole = entry.actorRole ?? entry.req?.authUser?.role ?? 'SYSTEM';
    const ipAddress = entry.ipAddress ?? (entry.req ? extractClientIp(entry.req) : '127.0.0.1');

    sqlite
      .prepare(
        `INSERT INTO audit_logs (
           actor_user_id, actor_name, actor_role, module, action_type, target_entity, change_summary, ip_address
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        actorUserId,
        actorName,
        actorRole,
        entry.module,
        entry.actionType,
        entry.targetEntity,
        entry.changeSummary,
        ipAddress
      );
  } catch (err) {
    console.error('[AuditLog Write Error]', err);
  }
}

export interface StoredDocumentBlob {
  documentId: number;
  storageProvider: string;
  storageKey: string;
  mimeType: string;
  fileSize: number;
  buffer: Buffer;
  sha256Checksum: string;
}

/**
 * Storage adapter persisting binary document payloads into `document_blobs` SQL table.
 * Structured with a provider/key abstraction so AWS S3 or Supabase Storage can be swapped in cleanly.
 */
export function saveDocumentBlob(
  sqlite: Database.Database,
  input: {
    documentId: number;
    storageKey: string;
    mimeType: string;
    buffer: Buffer;
    storageProvider?: string;
  }
): { sha256Checksum: string; fileSize: number } {
  const sha256Checksum = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const contentBase64 = input.buffer.toString('base64');
  const provider = input.storageProvider ?? 'SQL_BLOB';

  sqlite
    .prepare(
      `INSERT INTO document_blobs (
         document_id, storage_provider, storage_key, mime_type, file_size, content_base64, sha256_checksum
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(document_id) DO UPDATE SET
         storage_provider = excluded.storage_provider,
         storage_key = excluded.storage_key,
         mime_type = excluded.mime_type,
         file_size = excluded.file_size,
         content_base64 = excluded.content_base64,
         sha256_checksum = excluded.sha256_checksum,
         updated_at = CURRENT_TIMESTAMP`
    )
    .run(
      input.documentId,
      provider,
      input.storageKey,
      input.mimeType,
      input.buffer.length,
      contentBase64,
      sha256Checksum
    );

  return { sha256Checksum, fileSize: input.buffer.length };
}

export function readDocumentBlob(
  sqlite: Database.Database,
  documentId: number
): StoredDocumentBlob | null {
  const row = sqlite
    .prepare(
      `SELECT document_id AS documentId, storage_provider AS storageProvider,
              storage_key AS storageKey, mime_type AS mimeType, file_size AS fileSize,
              content_base64 AS contentBase64, sha256_checksum AS sha256Checksum
       FROM document_blobs
       WHERE document_id = ?`
    )
    .get(documentId) as
    | {
        documentId: number;
        storageProvider: string;
        storageKey: string;
        mimeType: string;
        fileSize: number;
        contentBase64: string;
        sha256Checksum: string;
      }
    | undefined;

  if (!row) return null;

  return {
    documentId: row.documentId,
    storageProvider: row.storageProvider,
    storageKey: row.storageKey,
    mimeType: row.mimeType,
    fileSize: row.fileSize,
    buffer: Buffer.from(row.contentBase64, 'base64'),
    sha256Checksum: row.sha256Checksum,
  };
}

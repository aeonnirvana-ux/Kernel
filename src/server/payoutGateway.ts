import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  buildCorporateNeftCsv,
  decryptSensitiveField,
  encryptSensitiveField,
  generateDeterministicUtr,
  isValidIfscCode,
  maskBankAccountNumber,
  verifyHmacSignature,
  type CorporateNeftCsvRow,
} from '../utils/hrisLogic.ts';

export type PayoutMode = 'IMPS' | 'NEFT' | 'RTGS';
export type BankVerificationStatus = 'UNVERIFIED' | 'PENNY_DROP_VERIFIED' | 'FAILED';
export type DisbursementStatus = 'PENDING' | 'PROCESSING' | 'PROCESSED' | 'REVERSED';
export type PayoutGatewayProvider = 'RAZORPAYX' | 'CASHFREE' | 'SANDBOX';

// Strict allowlisted base URLs (never user-controlled)
const RAZORPAYX_API_BASE = 'https://api.razorpay.com/v1';
const CASHFREE_API_BASE = 'https://payout-api.cashfree.com/payout/v1';

export interface PayoutGatewayStatusInfo {
  provider: PayoutGatewayProvider;
  sandboxMode: boolean;
  configuredLive: boolean;
  supportedModes: PayoutMode[];
}

export function getPayoutGatewayStatus(): PayoutGatewayStatusInfo {
  const requested = (process.env.PAYOUT_GATEWAY_PROVIDER ?? '').trim().toUpperCase();
  const hasRazorpayX = Boolean(
    process.env.RAZORPAYX_KEY_ID?.trim() &&
      process.env.RAZORPAYX_KEY_SECRET?.trim() &&
      process.env.RAZORPAYX_ACCOUNT_NUMBER?.trim()
  );
  const hasCashfree = Boolean(
    process.env.CASHFREE_CLIENT_ID?.trim() && process.env.CASHFREE_CLIENT_SECRET?.trim()
  );

  if (requested === 'RAZORPAYX' && hasRazorpayX) {
    return {
      provider: 'RAZORPAYX',
      sandboxMode: false,
      configuredLive: true,
      supportedModes: ['IMPS', 'NEFT', 'RTGS'],
    };
  }
  if (requested === 'CASHFREE' && hasCashfree) {
    return {
      provider: 'CASHFREE',
      sandboxMode: false,
      configuredLive: true,
      supportedModes: ['IMPS', 'NEFT', 'RTGS'],
    };
  }
  if (!requested && hasRazorpayX) {
    return {
      provider: 'RAZORPAYX',
      sandboxMode: false,
      configuredLive: true,
      supportedModes: ['IMPS', 'NEFT', 'RTGS'],
    };
  }
  if (!requested && hasCashfree) {
    return {
      provider: 'CASHFREE',
      sandboxMode: false,
      configuredLive: true,
      supportedModes: ['IMPS', 'NEFT', 'RTGS'],
    };
  }
  return {
    provider: 'SANDBOX',
    sandboxMode: true,
    configuredLive: false,
    supportedModes: ['IMPS', 'NEFT', 'RTGS'],
  };
}

export interface PennyDropRequest {
  employeeId: number;
  accountHolderName?: string;
  bankName?: string;
  accountNumber?: string;
  ifscCode?: string;
}

export interface PennyDropResult {
  employeeId: number;
  provider: PayoutGatewayProvider;
  sandboxMode: boolean;
  bankVerificationStatus: BankVerificationStatus;
  gatewayContactId: string | null;
  gatewayFundAccountId: string | null;
  registeredName: string;
  accountNumberMasked: string;
  ifscCode: string;
  message: string;
}

async function runRazorpayXPennyDrop(params: {
  employeeCode: string;
  name: string;
  email: string;
  phone: string;
  accountHolderName: string;
  accountNumber: string;
  ifscCode: string;
}): Promise<{
  status: BankVerificationStatus;
  contactId: string | null;
  fundAccountId: string | null;
  registeredName: string;
  message: string;
}> {
  const keyId = process.env.RAZORPAYX_KEY_ID!.trim();
  const keySecret = process.env.RAZORPAYX_KEY_SECRET!.trim();
  const sourceAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER!.trim();
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  const contactRes = await fetch(`${RAZORPAYX_API_BASE}/contacts`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      contact: params.phone,
      type: 'employee',
      reference_id: params.employeeCode,
    }),
  });
  if (!contactRes.ok) {
    const errText = await contactRes.text();
    throw new Error(`RazorpayX Contact creation failed (${contactRes.status}): ${errText.slice(0, 140)}`);
  }
  const contactData = (await contactRes.json()) as { id: string };

  const faRes = await fetch(`${RAZORPAYX_API_BASE}/fund_accounts`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contact_id: contactData.id,
      account_type: 'bank_account',
      bank_account: {
        name: params.accountHolderName,
        ifsc: params.ifscCode,
        account_number: params.accountNumber,
      },
    }),
  });
  if (!faRes.ok) {
    const errText = await faRes.text();
    throw new Error(`RazorpayX Fund Account creation failed (${faRes.status}): ${errText.slice(0, 140)}`);
  }
  const faData = (await faRes.json()) as { id: string };

  const valRes = await fetch(`${RAZORPAYX_API_BASE}/fund_accounts/validations`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      account_number: sourceAccount,
      fund_account: { id: faData.id },
      amount: 100, // ₹1.00 penny drop in paise
      currency: 'INR',
      notes: { purpose: 'Kestrel HR Penny Drop Verification', employeeCode: params.employeeCode },
    }),
  });
  if (!valRes.ok) {
    const errText = await valRes.text();
    throw new Error(`RazorpayX Penny Drop failed (${valRes.status}): ${errText.slice(0, 140)}`);
  }
  const valData = (await valRes.json()) as {
    status?: string;
    results?: { account_status?: string; registered_name?: string };
  };

  const active =
    valData.status === 'completed' ||
    valData.results?.account_status === 'active' ||
    valData.status === 'created';

  return {
    status: active ? 'PENNY_DROP_VERIFIED' : 'FAILED',
    contactId: contactData.id,
    fundAccountId: faData.id,
    registeredName: valData.results?.registered_name || params.accountHolderName,
    message: active
      ? '₹1 Penny Drop verified via RazorpayX Fund Account Validation.'
      : 'Bank account validation failed at RazorpayX.',
  };
}

async function runCashfreePennyDrop(params: {
  employeeCode: string;
  name: string;
  email: string;
  phone: string;
  accountHolderName: string;
  accountNumber: string;
  ifscCode: string;
}): Promise<{
  status: BankVerificationStatus;
  contactId: string | null;
  fundAccountId: string | null;
  registeredName: string;
  message: string;
}> {
  const clientId = process.env.CASHFREE_CLIENT_ID!.trim();
  const clientSecret = process.env.CASHFREE_CLIENT_SECRET!.trim();

  const authRes = await fetch(`${CASHFREE_API_BASE}/authorize`, {
    method: 'POST',
    headers: {
      'X-Client-Id': clientId,
      'X-Client-Secret': clientSecret,
      'Content-Type': 'application/json',
    },
  });
  if (!authRes.ok) {
    throw new Error(`Cashfree authorization failed (${authRes.status})`);
  }
  const authData = (await authRes.json()) as { data?: { token?: string } };
  const token = authData.data?.token;
  if (!token) {
    throw new Error('Cashfree bearer token missing in response');
  }

  const verifyUrl = `${CASHFREE_API_BASE}/validation/bankDetails?name=${encodeURIComponent(
    params.accountHolderName
  )}&phone=${encodeURIComponent(params.phone)}&bankAccount=${encodeURIComponent(
    params.accountNumber
  )}&ifsc=${encodeURIComponent(params.ifscCode)}`;

  const verifyRes = await fetch(verifyUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const verifyData = (await verifyRes.json()) as {
    status?: string;
    subCode?: string;
    data?: { accountExists?: string; nameAtBank?: string; utr?: string };
  };

  const verified = verifyRes.ok && verifyData.data?.accountExists === 'YES';
  const beneId = `cf_bene_${params.employeeCode.replace(/[^A-Za-z0-9]/g, '')}`;
  const faId = `cf_fa_${crypto
    .createHash('sha256')
    .update(`${params.accountNumber}:${params.ifscCode}`)
    .digest('hex')
    .slice(0, 12)}`;

  return {
    status: verified ? 'PENNY_DROP_VERIFIED' : 'FAILED',
    contactId: beneId,
    fundAccountId: verified ? faId : null,
    registeredName: verifyData.data?.nameAtBank || params.accountHolderName,
    message: verified
      ? '₹1 Penny Drop verified via Cashfree Bank Verification.'
      : 'Bank account could not be verified via Cashfree.',
  };
}

function runSandboxPennyDrop(params: {
  employeeId: number;
  employeeCode: string;
  accountHolderName: string;
  accountNumber: string;
  ifscCode: string;
}): {
  status: BankVerificationStatus;
  contactId: string | null;
  fundAccountId: string | null;
  registeredName: string;
  message: string;
} {
  // Deterministic sandbox rule: accounts ending with '0000' simulate a failed penny drop for QA testing
  if (params.accountNumber.endsWith('0000')) {
    return {
      status: 'FAILED',
      contactId: null,
      fundAccountId: null,
      registeredName: params.accountHolderName,
      message: 'Sandbox ₹1 Penny Drop rejected by destination bank (test failure account ending in 0000).',
    };
  }

  const hash = crypto
    .createHash('sha256')
    .update(`sbx-penny:${params.employeeId}:${params.accountNumber}:${params.ifscCode}`)
    .digest('hex');

  return {
    status: 'PENNY_DROP_VERIFIED',
    contactId: `cont_sbx_${hash.slice(0, 12)}`,
    fundAccountId: `fa_sbx_${hash.slice(12, 24)}`,
    registeredName: params.accountHolderName.toUpperCase(),
    message: '₹1.00 Sandbox Penny Drop succeeded — beneficiary bank account active and matched.',
  };
}

/**
 * Verifies an employee's bank account via ₹1 Penny Drop (RazorpayX / Cashfree live or built-in Sandbox)
 * and persists gateway_contact_id, gateway_fund_account_id, and bank_verification_status in SQLite.
 */
export async function verifyEmployeeBankAccount(
  sqlite: Database.Database,
  input: PennyDropRequest
): Promise<PennyDropResult> {
  const emp = sqlite
    .prepare(
      `SELECT id, employee_code, first_name || ' ' || last_name AS fullName, email, phone
       FROM employees WHERE id = ?`
    )
    .get(input.employeeId) as
    | { id: number; employee_code: string; fullName: string; email: string; phone: string }
    | undefined;

  if (!emp) {
    throw new Error('EMPLOYEE_NOT_FOUND');
  }

  const existing = sqlite
    .prepare(
      `SELECT id, account_holder_name, bank_name, account_number_encrypted, account_number_masked,
              COALESCE(NULLIF(TRIM(ifsc_code), ''), ifsc_routing_code) AS ifsc_code
       FROM salary_structures WHERE employee_id = ?`
    )
    .get(input.employeeId) as
    | {
        id: number;
        account_holder_name: string | null;
        bank_name: string;
        account_number_encrypted: string;
        account_number_masked: string;
        ifsc_code: string;
      }
    | undefined;

  const accountHolderName =
    input.accountHolderName?.trim() || existing?.account_holder_name || emp.fullName;
  const ifscCode = (input.ifscCode?.trim() || existing?.ifsc_code || '').toUpperCase();
  const rawAccountNumber =
    input.accountNumber?.trim() ||
    (existing ? decryptSensitiveField(existing.account_number_encrypted) : '');

  if (!isValidIfscCode(ifscCode)) {
    throw new Error('INVALID_IFSC');
  }
  if (!/^\d{6,20}$/.test(rawAccountNumber)) {
    throw new Error('INVALID_ACCOUNT_NUMBER');
  }

  const gatewayStatus = getPayoutGatewayStatus();
  let outcome: {
    status: BankVerificationStatus;
    contactId: string | null;
    fundAccountId: string | null;
    registeredName: string;
    message: string;
  };

  if (gatewayStatus.provider === 'RAZORPAYX') {
    outcome = await runRazorpayXPennyDrop({
      employeeCode: emp.employee_code,
      name: emp.fullName,
      email: emp.email,
      phone: emp.phone,
      accountHolderName,
      accountNumber: rawAccountNumber,
      ifscCode,
    });
  } else if (gatewayStatus.provider === 'CASHFREE') {
    outcome = await runCashfreePennyDrop({
      employeeCode: emp.employee_code,
      name: emp.fullName,
      email: emp.email,
      phone: emp.phone,
      accountHolderName,
      accountNumber: rawAccountNumber,
      ifscCode,
    });
  } else {
    outcome = runSandboxPennyDrop({
      employeeId: emp.id,
      employeeCode: emp.employee_code,
      accountHolderName,
      accountNumber: rawAccountNumber,
      ifscCode,
    });
  }

  const masked = maskBankAccountNumber(rawAccountNumber);

  // Persist verification outcome if the employee already has a salary_structures row
  if (existing) {
    const encryptedAcc = input.accountNumber?.trim()
      ? encryptSensitiveField(rawAccountNumber)
      : existing.account_number_encrypted;
    const bankNameFinal = input.bankName?.trim() || existing.bank_name;

    sqlite
      .prepare(
        `UPDATE salary_structures
         SET account_holder_name = ?,
             bank_name = ?,
             account_number_encrypted = ?,
             account_number_masked = ?,
             ifsc_routing_code = ?,
             ifsc_code = ?,
             gateway_contact_id = ?,
             gateway_fund_account_id = ?,
             bank_verification_status = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE employee_id = ?`
      )
      .run(
        accountHolderName,
        bankNameFinal,
        encryptedAcc,
        masked,
        ifscCode,
        ifscCode,
        outcome.contactId,
        outcome.fundAccountId,
        outcome.status,
        input.employeeId
      );
  }

  return {
    employeeId: input.employeeId,
    provider: gatewayStatus.provider,
    sandboxMode: gatewayStatus.sandboxMode,
    bankVerificationStatus: outcome.status,
    gatewayContactId: outcome.contactId,
    gatewayFundAccountId: outcome.fundAccountId,
    registeredName: outcome.registeredName,
    accountNumberMasked: masked,
    ifscCode,
    message: outcome.message,
  };
}

export interface GatewayBatchDisbursementItem {
  payslipId: number;
  employeeCode: string;
  employeeName: string;
  amount: number;
  payoutMode: PayoutMode;
  gatewayPayoutId: string;
  utrNumber: string;
  disbursementStatus: DisbursementStatus;
}

export interface GatewayBatchDisbursementSummary {
  month: number;
  year: number;
  provider: PayoutGatewayProvider;
  sandboxMode: boolean;
  payoutMode: PayoutMode;
  disbursedCount: number;
  totalDisbursedAmount: number;
  skippedUnverifiedCount: number;
  skippedAlreadyDisbursedCount: number;
  failedCount: number;
  disbursedItems: GatewayBatchDisbursementItem[];
}

async function executeSingleGatewayPayout(params: {
  provider: PayoutGatewayProvider;
  payslipId: number;
  employeeCode: string;
  accountHolderName: string;
  fundAccountId: string;
  ifscCode: string;
  amount: number;
  payoutMode: PayoutMode;
  month: number;
  year: number;
}): Promise<{
  gatewayPayoutId: string;
  utrNumber: string;
  disbursementStatus: DisbursementStatus;
  disbursedAt: string;
}> {
  const idempotencyKey = `payslip_${params.payslipId}`;
  const nowIso = new Date().toISOString();

  if (params.provider === 'RAZORPAYX') {
    const keyId = process.env.RAZORPAYX_KEY_ID!.trim();
    const keySecret = process.env.RAZORPAYX_KEY_SECRET!.trim();
    const sourceAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER!.trim();
    const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

    const res = await fetch(`${RAZORPAYX_API_BASE}/payouts`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        'X-Payout-Idempotency': idempotencyKey,
      },
      body: JSON.stringify({
        account_number: sourceAccount,
        fund_account_id: params.fundAccountId,
        amount: Math.round(params.amount * 100),
        currency: 'INR',
        mode: params.payoutMode,
        purpose: 'salary',
        queue_if_low_balance: true,
        reference_id: idempotencyKey.toUpperCase(),
        narration: `KestrelHR Sal ${params.month}/${params.year}`,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`RazorpayX payout error (${res.status}): ${errText.slice(0, 140)}`);
    }
    const data = (await res.json()) as { id: string; utr?: string | null; status?: string };
    const normalizedStatus: DisbursementStatus =
      data.status === 'processed'
        ? 'PROCESSED'
        : data.status === 'reversed'
          ? 'REVERSED'
          : 'PROCESSING';
    return {
      gatewayPayoutId: data.id,
      utrNumber: data.utr || generateDeterministicUtr(params.ifscCode, params.payslipId, nowIso),
      disbursementStatus: normalizedStatus,
      disbursedAt: nowIso,
    };
  }

  if (params.provider === 'CASHFREE') {
    const clientId = process.env.CASHFREE_CLIENT_ID!.trim();
    const clientSecret = process.env.CASHFREE_CLIENT_SECRET!.trim();
    const authRes = await fetch(`${CASHFREE_API_BASE}/authorize`, {
      method: 'POST',
      headers: { 'X-Client-Id': clientId, 'X-Client-Secret': clientSecret },
    });
    if (!authRes.ok) {
      throw new Error(`Cashfree payout auth failed (${authRes.status})`);
    }
    const authData = (await authRes.json()) as { data?: { token?: string } };
    const token = authData.data?.token;
    if (!token) throw new Error('Cashfree auth token missing');

    const transferRes = await fetch(`${CASHFREE_API_BASE}/requestTransfer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        beneId: params.fundAccountId,
        amount: params.amount.toFixed(2),
        transferId: idempotencyKey.toUpperCase(),
        transferMode: params.payoutMode.toLowerCase(),
        remarks: `KestrelHR Salary ${params.month}/${params.year}`,
      }),
    });
    if (!transferRes.ok) {
      const errText = await transferRes.text();
      throw new Error(`Cashfree transfer failed (${transferRes.status}): ${errText.slice(0, 140)}`);
    }
    const transferData = (await transferRes.json()) as {
      data?: { referenceId?: string; utr?: string };
    };
    return {
      gatewayPayoutId: transferData.data?.referenceId || `cf_pout_${params.payslipId}`,
      utrNumber:
        transferData.data?.utr || generateDeterministicUtr(params.ifscCode, params.payslipId, nowIso),
      disbursementStatus: 'PROCESSED',
      disbursedAt: nowIso,
    };
  }

  // Built-in Sandbox Test Mode (deterministic per payslip_id)
  const hash = crypto
    .createHash('sha256')
    .update(`kestrel-sbx-payout:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 10);

  return {
    gatewayPayoutId: `pout_sbx_${params.payslipId}_${hash}`,
    utrNumber: generateDeterministicUtr(params.ifscCode, params.payslipId, nowIso),
    disbursementStatus: 'PROCESSED',
    disbursedAt: nowIso,
  };
}

/**
 * Idempotent batch salary disbursement engine keyed by payslip_id.
 * Only transfers funds for PENNY_DROP_VERIFIED employees whose payslips are PENDING or REVERSED.
 */
export async function disbursePayslipsViaGateway(
  sqlite: Database.Database,
  options: { month: number; year: number; payoutMode?: PayoutMode; payslipIds?: number[] }
): Promise<GatewayBatchDisbursementSummary> {
  const gatewayStatus = getPayoutGatewayStatus();
  const payoutMode: PayoutMode = options.payoutMode ?? 'IMPS';

  const rows = sqlite
    .prepare(
      `SELECT
         p.id AS payslipId,
         p.employee_id AS employeeId,
         e.employee_code AS employeeCode,
         e.first_name || ' ' || e.last_name AS employeeName,
         p.net_payable AS netPayable,
         p.disbursement_status AS disbursementStatus,
         p.gateway_payout_id AS gatewayPayoutId,
         COALESCE(s.bank_verification_status, 'UNVERIFIED') AS bankVerificationStatus,
         s.gateway_fund_account_id AS gatewayFundAccountId,
         COALESCE(NULLIF(TRIM(s.account_holder_name), ''), e.first_name || ' ' || e.last_name) AS accountHolderName,
         COALESCE(NULLIF(TRIM(s.ifsc_code), ''), s.ifsc_routing_code, p.ifsc_routing_code, 'HDFC0001234') AS ifscCode
       FROM payslips p
       INNER JOIN employees e ON e.id = p.employee_id
       LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
       WHERE p.month = ? AND p.year = ?
       ORDER BY e.employee_code ASC`
    )
    .all(options.month, options.year) as Array<{
    payslipId: number;
    employeeId: number;
    employeeCode: string;
    employeeName: string;
    netPayable: number;
    disbursementStatus: DisbursementStatus;
    gatewayPayoutId: string | null;
    bankVerificationStatus: BankVerificationStatus;
    gatewayFundAccountId: string | null;
    accountHolderName: string;
    ifscCode: string;
  }>;

  const targetSet = options.payslipIds?.length ? new Set(options.payslipIds) : null;
  const scopedRows = targetSet ? rows.filter((r) => targetSet.has(r.payslipId)) : rows;

  let skippedUnverifiedCount = 0;
  let skippedAlreadyDisbursedCount = 0;
  let failedCount = 0;
  let totalDisbursedAmount = 0;
  const disbursedItems: GatewayBatchDisbursementItem[] = [];

  const lockProcessingStmt = sqlite.prepare(
    `UPDATE payslips
     SET disbursement_status = 'PROCESSING',
         payout_mode = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND disbursement_status IN ('PENDING', 'REVERSED')`
  );

  const finalizeStmt = sqlite.prepare(
    `UPDATE payslips
     SET payout_mode = ?,
         gateway_payout_id = ?,
         utr_number = ?,
         disbursement_status = ?,
         disbursed_at = ?,
         payment_status = CASE WHEN ? = 'PROCESSED' THEN 'PAID' ELSE 'PROCESSED' END,
         paid_at = CASE WHEN ? = 'PROCESSED' THEN ? ELSE paid_at END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  );

  const rollbackPendingStmt = sqlite.prepare(
    `UPDATE payslips
     SET disbursement_status = 'PENDING',
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND disbursement_status = 'PROCESSING'`
  );

  for (const row of scopedRows) {
    // Strict idempotency guard: never re-disburse a payslip that is already PROCESSING or PROCESSED
    if (row.disbursementStatus === 'PROCESSED' || row.disbursementStatus === 'PROCESSING') {
      skippedAlreadyDisbursedCount += 1;
      continue;
    }
    if (row.bankVerificationStatus !== 'PENNY_DROP_VERIFIED') {
      skippedUnverifiedCount += 1;
      continue;
    }

    // Atomic optimistic lock per payslip_id prevents concurrent duplicate transfers
    const lockRes = lockProcessingStmt.run(payoutMode, row.payslipId);
    if (lockRes.changes === 0) {
      skippedAlreadyDisbursedCount += 1;
      continue;
    }

    try {
      const effectiveMode: PayoutMode =
        payoutMode === 'RTGS' && row.netPayable < 200000 ? 'NEFT' : payoutMode;

      const gatewayRes = await executeSingleGatewayPayout({
        provider: gatewayStatus.provider,
        payslipId: row.payslipId,
        employeeCode: row.employeeCode,
        accountHolderName: row.accountHolderName,
        fundAccountId: row.gatewayFundAccountId || `fa_sbx_emp_${row.employeeId}`,
        ifscCode: row.ifscCode,
        amount: row.netPayable,
        payoutMode: effectiveMode,
        month: options.month,
        year: options.year,
      });

      finalizeStmt.run(
        effectiveMode,
        gatewayRes.gatewayPayoutId,
        gatewayRes.utrNumber,
        gatewayRes.disbursementStatus,
        gatewayRes.disbursedAt,
        gatewayRes.disbursementStatus,
        gatewayRes.disbursementStatus,
        gatewayRes.disbursedAt,
        row.payslipId
      );

      totalDisbursedAmount += row.netPayable;
      disbursedItems.push({
        payslipId: row.payslipId,
        employeeCode: row.employeeCode,
        employeeName: row.employeeName,
        amount: row.netPayable,
        payoutMode: effectiveMode,
        gatewayPayoutId: gatewayRes.gatewayPayoutId,
        utrNumber: gatewayRes.utrNumber,
        disbursementStatus: gatewayRes.disbursementStatus,
      });
    } catch {
      rollbackPendingStmt.run(row.payslipId);
      failedCount += 1;
    }
  }

  return {
    month: options.month,
    year: options.year,
    provider: gatewayStatus.provider,
    sandboxMode: gatewayStatus.sandboxMode,
    payoutMode,
    disbursedCount: disbursedItems.length,
    totalDisbursedAmount: Math.round(totalDisbursedAmount * 100) / 100,
    skippedUnverifiedCount,
    skippedAlreadyDisbursedCount,
    failedCount,
    disbursedItems,
  };
}

export interface NormalizedWebhookEvent {
  gatewayPayoutId?: string;
  payslipId?: number;
  status: DisbursementStatus;
  utrNumber?: string | null;
}

/**
 * Verifies webhook HMAC signature when a provider webhook secret is configured in process.env.
 */
export function verifyPayoutWebhookRequest(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>
): { valid: boolean; reason?: string } {
  const rzpSecret = process.env.RAZORPAYX_WEBHOOK_SECRET?.trim();
  const cfSecret = process.env.CASHFREE_WEBHOOK_SECRET?.trim();

  if (rzpSecret) {
    const sig = String(headers['x-razorpay-signature'] ?? headers['x-webhook-signature'] ?? '');
    if (!verifyHmacSignature(rawBody, sig, rzpSecret, 'hex')) {
      return { valid: false, reason: 'Invalid RazorpayX webhook signature' };
    }
    return { valid: true };
  }

  if (cfSecret) {
    const sig = String(headers['x-cashfree-signature'] ?? headers['x-webhook-signature'] ?? '');
    if (!verifyHmacSignature(rawBody, sig, cfSecret, 'base64')) {
      return { valid: false, reason: 'Invalid Cashfree webhook signature' };
    }
    return { valid: true };
  }

  // Sandbox mode when no webhook secret env var is set
  return { valid: true };
}

/**
 * Normalizes RazorpayX, Cashfree, or direct webhook payloads and updates payslip settlement status.
 */
export function applyPayoutWebhookUpdate(
  sqlite: Database.Database,
  rawPayload: Record<string, unknown>
): { updated: boolean; payslipId: number; disbursementStatus: DisbursementStatus; utrNumber: string | null } {
  let gatewayPayoutId: string | undefined;
  let payslipId: number | undefined;
  let utrNumber: string | null | undefined;
  let status: DisbursementStatus | undefined;

  // Format 1: RazorpayX webhook { event: 'payout.processed' | 'payout.reversed', payload: { payout: { entity: ... } } }
  const rzpEntity = (
    rawPayload.payload as { payout?: { entity?: Record<string, unknown> } } | undefined
  )?.payout?.entity;
  if (rzpEntity) {
    if (typeof rzpEntity.id === 'string') gatewayPayoutId = rzpEntity.id;
    if (typeof rzpEntity.utr === 'string') utrNumber = rzpEntity.utr;
    if (typeof rzpEntity.reference_id === 'string') {
      const m = /^PAYSLIP[_-](\d+)$/i.exec(rzpEntity.reference_id);
      if (m) payslipId = Number(m[1]);
    }
    const eventStr = String(rawPayload.event ?? rzpEntity.status ?? '').toLowerCase();
    if (eventStr.includes('processed')) status = 'PROCESSED';
    else if (eventStr.includes('reversed') || eventStr.includes('failed') || eventStr.includes('rejected'))
      status = 'REVERSED';
    else if (eventStr.includes('processing') || eventStr.includes('queued') || eventStr.includes('initiated'))
      status = 'PROCESSING';
  }

  // Format 2: Flat normalized / Cashfree webhook
  if (!gatewayPayoutId && typeof rawPayload.gatewayPayoutId === 'string') {
    gatewayPayoutId = rawPayload.gatewayPayoutId.trim();
  }
  if (!gatewayPayoutId && typeof rawPayload.referenceId === 'string') {
    gatewayPayoutId = rawPayload.referenceId.trim();
  }
  if (!payslipId && rawPayload.payslipId !== undefined) {
    const parsedId = Number(rawPayload.payslipId);
    if (Number.isInteger(parsedId) && parsedId > 0) payslipId = parsedId;
  }
  if (utrNumber === undefined && typeof rawPayload.utrNumber === 'string') {
    utrNumber = rawPayload.utrNumber.trim();
  }
  if (utrNumber === undefined && typeof rawPayload.utr === 'string') {
    utrNumber = rawPayload.utr.trim();
  }
  if (!status && typeof rawPayload.status === 'string') {
    const up = rawPayload.status.trim().toUpperCase();
    if (['PENDING', 'PROCESSING', 'PROCESSED', 'REVERSED'].includes(up)) {
      status = up as DisbursementStatus;
    } else if (up === 'SUCCESS') {
      status = 'PROCESSED';
    } else if (up === 'FAILED') {
      status = 'REVERSED';
    }
  }

  if (!status || (!gatewayPayoutId && !payslipId)) {
    throw new Error('INVALID_WEBHOOK_PAYLOAD');
  }

  const target = gatewayPayoutId
    ? (sqlite
        .prepare('SELECT id, utr_number FROM payslips WHERE gateway_payout_id = ?')
        .get(gatewayPayoutId) as { id: number; utr_number: string | null } | undefined)
    : (sqlite
        .prepare('SELECT id, utr_number FROM payslips WHERE id = ?')
        .get(payslipId!) as { id: number; utr_number: string | null } | undefined);

  if (!target) {
    throw new Error('PAYSLIP_NOT_FOUND');
  }

  const finalUtr = utrNumber ?? target.utr_number ?? null;
  const nowIso = new Date().toISOString();

  sqlite
    .prepare(
      `UPDATE payslips
       SET disbursement_status = ?,
           utr_number = ?,
           disbursed_at = CASE WHEN ? = 'PROCESSED' THEN COALESCE(disbursed_at, ?) ELSE disbursed_at END,
           payment_status = CASE
             WHEN ? = 'PROCESSED' THEN 'PAID'
             WHEN ? = 'REVERSED' THEN 'PROCESSED'
             ELSE payment_status
           END,
           paid_at = CASE
             WHEN ? = 'PROCESSED' THEN COALESCE(paid_at, ?)
             WHEN ? = 'REVERSED' THEN NULL
             ELSE paid_at
           END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .run(status, finalUtr, status, nowIso, status, status, status, nowIso, status, target.id);

  return {
    updated: true,
    payslipId: target.id,
    disbursementStatus: status,
    utrNumber: finalUtr,
  };
}

const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/**
 * Exports a Corporate Net-Banking bulk-upload CSV for the selected month & year.
 * Decrypts employee bank account numbers strictly server-side for the downloadable bank upload file.
 */
export function exportCorporateNeftCsvForPeriod(
  sqlite: Database.Database,
  options: { month: number; year: number; defaultMode?: PayoutMode }
): { csv: string; filename: string; rowCount: number } {
  const mode: PayoutMode = options.defaultMode ?? 'NEFT';

  const rows = sqlite
    .prepare(
      `SELECT
         p.id AS payslipId,
         e.employee_code AS employeeCode,
         COALESCE(NULLIF(TRIM(p.account_holder_name), ''), NULLIF(TRIM(s.account_holder_name), ''), e.first_name || ' ' || e.last_name) AS beneficiaryName,
         s.account_number_encrypted AS accountNumberEncrypted,
         COALESCE(p.account_number_masked, s.account_number_masked) AS accountNumberMasked,
         COALESCE(NULLIF(TRIM(s.ifsc_code), ''), NULLIF(TRIM(p.ifsc_routing_code), ''), s.ifsc_routing_code, '') AS ifscCode,
         p.net_payable AS amount,
         p.payout_mode AS payoutMode
       FROM payslips p
       INNER JOIN employees e ON e.id = p.employee_id
       LEFT JOIN salary_structures s ON s.employee_id = p.employee_id
       WHERE p.month = ? AND p.year = ?
       ORDER BY e.employee_code ASC`
    )
    .all(options.month, options.year) as Array<{
    payslipId: number;
    employeeCode: string;
    beneficiaryName: string;
    accountNumberEncrypted: string | null;
    accountNumberMasked: string | null;
    ifscCode: string;
    amount: number;
    payoutMode: string | null;
  }>;

  const monthLabel = MONTH_ABBR[Math.max(0, Math.min(11, options.month - 1))] ?? String(options.month);

  const csvRows: CorporateNeftCsvRow[] = rows.map((row) => {
    const decrypted = row.accountNumberEncrypted
      ? decryptSensitiveField(row.accountNumberEncrypted)
      : '';
    const accountNumber = decrypted || row.accountNumberMasked || 'UNCONFIGURED';
    const rowMode: PayoutMode =
      mode === 'NEFT'
        ? row.amount >= 200000
          ? 'RTGS'
          : 'NEFT'
        : mode;

    return {
      beneficiaryName: row.beneficiaryName,
      accountNumber,
      ifsc: row.ifscCode,
      amount: row.amount,
      paymentMode: rowMode,
      narration: `KestrelHR Salary ${monthLabel} ${options.year} ${row.employeeCode}`,
      employeeCode: row.employeeCode,
    };
  });

  const csv = buildCorporateNeftCsv(csvRows);
  const mm = String(options.month).padStart(2, '0');
  const filename = `KestrelHR-NEFT-Bulk-Upload-${options.year}-${mm}.csv`;
  return { csv, filename, rowCount: csvRows.length };
}

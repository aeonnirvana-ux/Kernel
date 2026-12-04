import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../db/index';
import {
  completeOffboardingTransaction,
  decideLeaveRequestTransaction,
  runMonthlyPayrollBatchTransaction,
} from './apiRouter';
import { reassignLeadershipTransaction } from './extendedRoutes';
import {
  applyPayoutWebhookUpdate,
  disbursePayslipsViaGateway,
  exportCorporateNeftCsvForPeriod,
  verifyEmployeeBankAccount,
} from './payoutGateway';
import {
  authenticateSessionToken,
  createUserSession,
  readDocumentBlob,
  revokeSessionToken,
  saveDocumentBlob,
} from './enterpriseSecurity';
import {
  clearSampleDataTransaction,
  commitBulkImportTransaction,
} from './governanceRoutes';
import { decryptSensitiveField, verifyVaultPassword } from '../utils/hrisLogic';

test('ACID offboarding transaction blocks incomplete clearance and atomically updates status, assets, and licenses when cleared', () => {
  const { sqlite } = createDatabase(':memory:');

  // Seeded record 1 is Kenji Takahashi (employee_id = 6, ON_NOTICE, admin_clearance = 0)
  // Verify Kenji starts with 2 assigned assets and 1 active license
  const beforeAssets = sqlite
    .prepare('SELECT COUNT(*) AS cnt FROM company_assets WHERE assigned_to_employee_id = 6')
    .get() as { cnt: number };
  const beforeLicenses = sqlite
    .prepare(
      "SELECT COUNT(*) AS cnt FROM software_licenses WHERE assigned_to_employee_id = 6 AND status = 'ACTIVE'"
    )
    .get() as { cnt: number };

  assert.equal(beforeAssets.cnt, 2);
  assert.equal(beforeLicenses.cnt, 1);

  // Attempting completion while admin_clearance = 0 must throw CLEARANCE_INCOMPLETE
  assert.throws(() => completeOffboardingTransaction(sqlite, 1), /CLEARANCE_INCOMPLETE/);

  // Complete Admin clearance
  sqlite.prepare('UPDATE offboarding_records SET admin_clearance = 1 WHERE id = 1').run();

  // Execute atomic completion transaction
  const summary = completeOffboardingTransaction(sqlite, 1);
  assert.equal(summary.completed, true);
  assert.equal(summary.employeeId, 6);
  assert.equal(summary.assetsReturned, 2);
  assert.equal(summary.licensesRevoked, 1);

  // Confirm employee status is EXITED, assets unassigned/RETURNED, licenses REVOKED
  const emp = sqlite
    .prepare('SELECT employment_status FROM employees WHERE id = 6')
    .get() as { employment_status: string };
  assert.equal(emp.employment_status, 'EXITED');

  const afterAssets = sqlite
    .prepare('SELECT COUNT(*) AS cnt FROM company_assets WHERE assigned_to_employee_id = 6')
    .get() as { cnt: number };
  const afterLicenses = sqlite
    .prepare(
      "SELECT COUNT(*) AS cnt FROM software_licenses WHERE assigned_to_employee_id = 6 AND status = 'ACTIVE'"
    )
    .get() as { cnt: number };
  assert.equal(afterAssets.cnt, 0);
  assert.equal(afterLicenses.cnt, 0);

  sqlite.close();
});

test('ACID leave approval deducts leave balance atomically', () => {
  const { sqlite } = createDatabase(':memory:');

  // Seeded leave request 1: employee 5 (Hannah Lindqvist), EARNED, 5 days; initial earned_leave = 14
  const before = sqlite
    .prepare('SELECT earned_leave FROM leave_balances WHERE employee_id = 5')
    .get() as { earned_leave: number };
  assert.equal(before.earned_leave, 14);

  decideLeaveRequestTransaction(sqlite, 1, {
    status: 'APPROVED',
    reviewedBy: 4,
    managerRemarks: 'Approved for winter holiday',
  });

  const after = sqlite
    .prepare('SELECT earned_leave FROM leave_balances WHERE employee_id = 5')
    .get() as { earned_leave: number };
  assert.equal(after.earned_leave, 9);

  // Re-deciding the same request must fail
  assert.throws(
    () => decideLeaveRequestTransaction(sqlite, 1, { status: 'REJECTED' }),
    /ALREADY_DECIDED/
  );

  sqlite.close();
});

test('seed provisions DOB-hashed vault folders and leadership reassignment updates SQL foreign keys atomically', () => {
  const { sqlite } = createDatabase(':memory:');

  // Employee 1 Elena Rostova has DOB 1986-04-14 -> vault password 14041986
  const folder = sqlite
    .prepare('SELECT folder_id, encryption_hash, is_locked FROM document_vault_folders WHERE employee_id = 1')
    .get() as { folder_id: string; encryption_hash: string; is_locked: number };

  assert.equal(folder.folder_id, 'VLT-EMP-101');
  assert.equal(folder.is_locked, 1);
  assert.equal(verifyVaultPassword('14041986', folder.encryption_hash), true);
  assert.equal(verifyVaultPassword('01011999', folder.encryption_hash), false);

  // Reassign employee 8 (Liam Gallagher) reporting manager to 1 and reviewer to 4
  reassignLeadershipTransaction(sqlite, 8, {
    reportingManagerId: 1,
    assignedReviewerId: 4,
  });

  const emp8 = sqlite
    .prepare('SELECT reporting_manager_id FROM employees WHERE id = 8')
    .get() as { reporting_manager_id: number };
  const lr8 = sqlite
    .prepare('SELECT assigned_reviewer_id FROM leadership_roles WHERE employee_id = 8')
    .get() as { assigned_reviewer_id: number };

  assert.equal(emp8.reporting_manager_id, 1);
  assert.equal(lr8.assigned_reviewer_id, 4);

  // Self-reporting must be rejected
  assert.throws(
    () => reassignLeadershipTransaction(sqlite, 8, { reportingManagerId: 8 }),
    /SELF_MANAGER/
  );

  sqlite.close();
});

test('runMonthlyPayrollBatchTransaction snapshots bank name, XXXXXX1234 masked account, IFSC, and PAN into generated payslips', () => {
  const { sqlite } = createDatabase(':memory:');

  // Update employee 1 with Indian bank & PAN details
  sqlite
    .prepare(
      `UPDATE salary_structures
       SET account_holder_name = 'Elena Rostova',
           bank_name = 'HDFC Bank',
           account_number_masked = 'XXXXXX7890',
           ifsc_routing_code = 'HDFC0001234',
           tax_pan_ssn_masked = 'ABCDE1234F',
           uan_number = '100987654321'
       WHERE employee_id = 1`
    )
    .run();

  const batch = runMonthlyPayrollBatchTransaction(sqlite, 1, 2027);
  assert.ok(batch.createdCount >= 1);

  const slip = sqlite
    .prepare(
      `SELECT bank_name, account_number_masked, ifsc_routing_code, pan_number, uan_number
       FROM payslips WHERE employee_id = 1 AND month = 1 AND year = 2027`
    )
    .get() as {
    bank_name: string;
    account_number_masked: string;
    ifsc_routing_code: string;
    pan_number: string;
    uan_number: string;
  };

  assert.equal(slip.bank_name, 'HDFC Bank');
  assert.equal(slip.account_number_masked, 'XXXXXX7890');
  assert.equal(slip.ifsc_routing_code, 'HDFC0001234');
  assert.equal(slip.pan_number, 'ABCDE1234F');
  assert.equal(slip.uan_number, '100987654321');

  sqlite.close();
});

test('Penny Drop verifies bank account, gateway payout is idempotent by payslip_id, webhook updates status, and NEFT CSV decrypts account server-side', async () => {
  const { sqlite } = createDatabase(':memory:');

  // Employee 6 starts UNVERIFIED; verify via Sandbox ₹1 Penny Drop
  const beforeStatus = sqlite
    .prepare('SELECT bank_verification_status FROM salary_structures WHERE employee_id = 6')
    .get() as { bank_verification_status: string };
  assert.equal(beforeStatus.bank_verification_status, 'UNVERIFIED');

  // Test failure path (account ending in 0000)
  const failed = await verifyEmployeeBankAccount(sqlite, {
    employeeId: 6,
    accountHolderName: 'Kenji Takahashi',
    bankName: 'ICICI Bank',
    accountNumber: '50100999990000',
    ifscCode: 'ICIC0000456',
  });
  assert.equal(failed.bankVerificationStatus, 'FAILED');

  // Test valid Penny Drop verification
  const verified = await verifyEmployeeBankAccount(sqlite, {
    employeeId: 6,
    accountHolderName: 'Kenji Takahashi',
    bankName: 'ICICI Bank',
    accountNumber: '50100999994321',
    ifscCode: 'ICIC0000456',
  });
  assert.equal(verified.bankVerificationStatus, 'PENNY_DROP_VERIFIED');
  assert.ok(verified.gatewayContactId?.startsWith('cont_sbx_'));
  assert.ok(verified.gatewayFundAccountId?.startsWith('fa_sbx_'));

  // Run batch for Feb 2027
  const batch = runMonthlyPayrollBatchTransaction(sqlite, 2, 2027);
  assert.ok(batch.createdCount >= 6);

  // First gateway disbursement: disburses only PENNY_DROP_VERIFIED employees (6 verified: 1..5 + 6), skips unverified
  const firstRun = await disbursePayslipsViaGateway(sqlite, {
    month: 2,
    year: 2027,
    payoutMode: 'IMPS',
  });
  assert.equal(firstRun.disbursedCount, 6);
  assert.ok(firstRun.skippedUnverifiedCount >= 1);
  assert.equal(firstRun.skippedAlreadyDisbursedCount, 0);
  assert.ok(firstRun.disbursedItems[0].utrNumber.length >= 16);

  // Second gateway disbursement for same month/year MUST be 100% idempotent (0 duplicate transfers)
  const secondRun = await disbursePayslipsViaGateway(sqlite, {
    month: 2,
    year: 2027,
    payoutMode: 'IMPS',
  });
  assert.equal(secondRun.disbursedCount, 0);
  assert.equal(secondRun.skippedAlreadyDisbursedCount, 6);

  // Webhook reversal update (RazorpayX format) transitions payslip to REVERSED
  const firstItem = firstRun.disbursedItems[0];
  const webhookRes = applyPayoutWebhookUpdate(sqlite, {
    event: 'payout.reversed',
    payload: {
      payout: {
        entity: {
          id: firstItem.gatewayPayoutId,
          status: 'reversed',
          utr: firstItem.utrNumber,
        },
      },
    },
  });
  assert.equal(webhookRes.disbursementStatus, 'REVERSED');

  const reversedRow = sqlite
    .prepare('SELECT disbursement_status, payment_status FROM payslips WHERE id = ?')
    .get(firstItem.payslipId) as { disbursement_status: string; payment_status: string };
  assert.equal(reversedRow.disbursement_status, 'REVERSED');
  assert.equal(reversedRow.payment_status, 'PROCESSED');

  // Corporate Bank NEFT CSV export decrypts full account number strictly server-side
  const csvExport = exportCorporateNeftCsvForPeriod(sqlite, { month: 2, year: 2027 });
  assert.equal(csvExport.filename, 'KestrelHR-NEFT-Bulk-Upload-2027-02.csv');
  assert.ok(
    csvExport.csv.startsWith(
      'Beneficiary Name,Account Number,IFSC,Amount,Payment Mode,Narration,Employee Code\r\n'
    )
  );
  assert.ok(csvExport.csv.includes('50100999994321,ICIC0000456'));

  sqlite.close();
});

test('Session lifecycle authenticates via SHA-256 token digest and invalidates on revoke', () => {
  const { sqlite } = createDatabase(':memory:');

  const adminUser = sqlite
    .prepare("SELECT user_id FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1")
    .get() as { user_id: number };
  assert.ok(adminUser?.user_id);

  const session = createUserSession(sqlite, adminUser.user_id, {
    ipAddress: '127.0.0.1',
    userAgent: 'node-test',
  });
  assert.ok(session.token.length >= 32);

  const authUser = authenticateSessionToken(sqlite, session.token);
  assert.equal(authUser?.userId, adminUser.user_id);
  assert.equal(authUser?.role, 'SUPER_ADMIN');

  revokeSessionToken(sqlite, session.token);
  const afterRevoke = authenticateSessionToken(sqlite, session.token);
  assert.equal(afterRevoke, null);

  sqlite.close();
});

test('SQL document_blobs adapter persists and restores binary PDF payloads with SHA-256 checksum', () => {
  const { sqlite } = createDatabase(':memory:');
  const doc = sqlite
    .prepare('SELECT id FROM employee_documents LIMIT 1')
    .get() as { id: number };
  assert.ok(doc?.id);

  const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const saved = saveDocumentBlob(sqlite, {
    documentId: doc.id,
    storageKey: 'vault/test/sample.pdf',
    mimeType: 'application/pdf',
    buffer: samplePdf,
  });
  assert.equal(saved.fileSize, samplePdf.length);
  assert.equal(saved.sha256Checksum.length, 64);

  const restored = readDocumentBlob(sqlite, doc.id);
  assert.ok(restored);
  assert.equal(restored.storageProvider, 'SQL_BLOB');
  assert.equal(restored.buffer.toString('utf8'), samplePdf.toString('utf8'));

  sqlite.close();
});

test('ACID Bulk CSV import creates employees, leave balances, AES-256 encrypted bank/PAN, and DOB-hashed vault folders; Clear Sample Data preserves admin & settings', () => {
  const { sqlite } = createDatabase(':memory:');

  const csv = [
    'employee_code,first_name,last_name,email,phone,dob_ddmmyyyy,designation,department,company_level,manager_email,joining_date,base_salary,bank_name,account_number,ifsc_code,pan_number',
    'EMP-301,Rohan,Kulkarni,rohan.kulkarni@kestrelhr.io,+91-9880554433,22071993,Principal Engineer,Engineering,L5,elena.rostova@kestrelhr.io,2026-12-01,120000,HDFC Bank,50100777889911,HDFC0001234,ABCDE5678K',
    'EMP-101,Invalid,User,not-an-email,+91-1,99999999,Engineer,Engineering,L3,,2026-12-01,50000,SBI,123,BAD,BAD',
  ].join('\n');

  const res = commitBulkImportTransaction(sqlite, csv);
  assert.equal(res.importedCount, 1);
  assert.equal(res.skippedCount, 1);
  assert.equal(res.importedEmployeeCodes.length, 1);

  const emp = sqlite
    .prepare("SELECT id, employee_code FROM employees WHERE email = 'rohan.kulkarni@kestrelhr.io'")
    .get() as { id: number; employee_code: string };
  assert.ok(emp?.id);

  // Verify encrypted account and PAN at rest + masked values
  const sal = sqlite
    .prepare(
      `SELECT account_number_encrypted, account_number_masked, pan_number
       FROM salary_structures WHERE employee_id = ?`
    )
    .get(emp.id) as {
    account_number_encrypted: string;
    account_number_masked: string;
    pan_number: string;
  };
  assert.equal(sal.account_number_masked, 'XXXXXX9911');
  assert.equal(sal.pan_number, 'ABCDE5678K');
  assert.equal(decryptSensitiveField(sal.account_number_encrypted), '50100777889911');

  // Verify DOB-hashed vault folder created
  const vault = sqlite
    .prepare('SELECT encryption_hash FROM document_vault_folders WHERE employee_id = ?')
    .get(emp.id) as { encryption_hash: string };
  assert.equal(verifyVaultPassword('22071993', vault.encryption_hash), true);

  // Verify Clean Handover Clear Sample Data wipes employees while preserving admin, departments, settings, policies, audit_logs
  const admin = sqlite
    .prepare("SELECT user_id FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1")
    .get() as { user_id: number };
  const cleared = clearSampleDataTransaction(sqlite, admin.user_id);
  assert.ok(cleared.removedEmployees >= 1);

  const remainingEmps = (
    sqlite.prepare('SELECT COUNT(*) AS cnt FROM employees').get() as { cnt: number }
  ).cnt;
  const remainingDepts = (
    sqlite.prepare('SELECT COUNT(*) AS cnt FROM departments').get() as { cnt: number }
  ).cnt;
  const remainingUsers = (
    sqlite.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number }
  ).cnt;
  const remainingSettings = (
    sqlite.prepare('SELECT COUNT(*) AS cnt FROM company_settings').get() as { cnt: number }
  ).cnt;
  assert.equal(remainingEmps, 0);
  assert.ok(remainingDepts >= 5);
  assert.equal(remainingUsers, 1);
  assert.equal(remainingSettings, 1);

  sqlite.close();
});



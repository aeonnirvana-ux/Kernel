import {
  sqliteTable,
  integer,
  text,
  real,
  uniqueIndex,
  index,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const departments = sqliteTable('departments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  name: text('name').notNull().unique(),
  costCenter: text('cost_center').notNull(),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const employees = sqliteTable(
  'employees',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeCode: text('employee_code').notNull().unique(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull().unique(),
    phone: text('phone').notNull(),
    dob: text('dob').notNull(),
    gender: text('gender').notNull(),
    designation: text('designation').notNull(),
    departmentId: integer('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'restrict' }),
    companyLevel: text('company_level').notNull(),
    reportingManagerId: integer('reporting_manager_id').references(
      (): AnySQLiteColumn => employees.id,
      { onDelete: 'set null' }
    ),
    dateOfJoining: text('date_of_joining').notNull(),
    employmentStatus: text('employment_status').notNull().default('ACTIVE'),
    rbacRole: text('rbac_role').notNull().default('EMPLOYEE'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_employees_department_id').on(table.departmentId),
    index('idx_employees_status').on(table.employmentStatus),
    index('idx_employees_manager_id').on(table.reportingManagerId),
    index('idx_employees_code').on(table.employeeCode),
  ]
);

export const employeeDocuments = sqliteTable(
  'employee_documents',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    docType: text('doc_type').notNull(),
    documentName: text('document_name').notNull(),
    fileUrl: text('file_url').notNull(),
    storedFilename: text('stored_filename'),
    mimeType: text('mime_type'),
    fileSize: integer('file_size'),
    verificationStatus: text('verification_status').notNull().default('PENDING'),
    verifiedBy: integer('verified_by').references(() => employees.id, { onDelete: 'set null' }),
    remarks: text('remarks'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_employee_documents_employee_id').on(table.employeeId),
    index('idx_employee_documents_status').on(table.verificationStatus),
  ]
);

export const attendanceLogs = sqliteTable(
  'attendance_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    attendanceDate: text('attendance_date').notNull(),
    checkIn: text('check_in'),
    checkOut: text('check_out'),
    workMode: text('work_mode').notNull(),
    totalHours: real('total_hours').notNull().default(0),
    status: text('status').notNull(),
    notes: text('notes'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex('uq_attendance_employee_date').on(table.employeeId, table.attendanceDate),
    index('idx_attendance_employee_id').on(table.employeeId),
    index('idx_attendance_date').on(table.attendanceDate),
    index('idx_attendance_status').on(table.status),
  ]
);

export const leaveBalances = sqliteTable(
  'leave_balances',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .unique()
      .references(() => employees.id, { onDelete: 'cascade' }),
    sickLeave: real('sick_leave').notNull().default(12),
    casualLeave: real('casual_leave').notNull().default(10),
    earnedLeave: real('earned_leave').notNull().default(18),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [index('idx_leave_balances_employee_id').on(table.employeeId)]
);

export const leaveRequests = sqliteTable(
  'leave_requests',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    leaveType: text('leave_type').notNull(),
    startDate: text('start_date').notNull(),
    endDate: text('end_date').notNull(),
    daysCount: real('days_count').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('PENDING'),
    reviewedBy: integer('reviewed_by').references(() => employees.id, { onDelete: 'set null' }),
    managerRemarks: text('manager_remarks'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_leave_requests_employee_id').on(table.employeeId),
    index('idx_leave_requests_status').on(table.status),
  ]
);

export const salaryStructures = sqliteTable(
  'salary_structures',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .unique()
      .references(() => employees.id, { onDelete: 'cascade' }),
    baseSalary: real('base_salary').notNull(),
    hra: real('hra').notNull().default(0),
    specialAllowances: real('special_allowances').notNull().default(0),
    pfDeduction: real('pf_deduction').notNull().default(0),
    taxDeduction: real('tax_deduction').notNull().default(0),
    netPayable: real('net_payable').notNull(),
    accountHolderName: text('account_holder_name'),
    bankName: text('bank_name').notNull(),
    accountNumberEncrypted: text('account_number_encrypted').notNull(),
    accountNumberMasked: text('account_number_masked').notNull(),
    ifscRoutingCode: text('ifsc_routing_code').notNull(),
    ifscCode: text('ifsc_code'),
    taxPanSsnEncrypted: text('tax_pan_ssn_encrypted').notNull(),
    taxPanSsnMasked: text('tax_pan_ssn_masked').notNull(),
    panNumber: text('pan_number'),
    uanNumber: text('uan_number'),
    uanNumberEncrypted: text('uan_number_encrypted'),
    uanNumberMasked: text('uan_number_masked'),
    gatewayContactId: text('gateway_contact_id'),
    gatewayFundAccountId: text('gateway_fund_account_id'),
    bankVerificationStatus: text('bank_verification_status').notNull().default('UNVERIFIED'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_salary_employee_id').on(table.employeeId),
    index('idx_salary_bank_verification').on(table.bankVerificationStatus),
  ]
);

export const payslips = sqliteTable(
  'payslips',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    month: integer('month').notNull(),
    year: integer('year').notNull(),
    grossEarnings: real('gross_earnings').notNull(),
    totalDeductions: real('total_deductions').notNull(),
    netPayable: real('net_payable').notNull(),
    paymentStatus: text('payment_status').notNull().default('DRAFT'),
    paidAt: text('paid_at'),
    accountHolderName: text('account_holder_name'),
    bankName: text('bank_name'),
    accountNumberMasked: text('account_number_masked'),
    ifscRoutingCode: text('ifsc_routing_code'),
    panNumber: text('pan_number'),
    uanNumber: text('uan_number'),
    payoutMode: text('payout_mode').notNull().default('IMPS'),
    gatewayPayoutId: text('gateway_payout_id').unique(),
    utrNumber: text('utr_number'),
    disbursementStatus: text('disbursement_status').notNull().default('PENDING'),
    disbursedAt: text('disbursed_at'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex('uq_payslip_employee_period').on(table.employeeId, table.month, table.year),
    index('idx_payslips_employee_id').on(table.employeeId),
    index('idx_payslips_status').on(table.paymentStatus),
    index('idx_payslips_period').on(table.year, table.month),
    index('idx_payslips_disbursement_status').on(table.disbursementStatus),
    index('idx_payslips_gateway_payout_id').on(table.gatewayPayoutId),
  ]
);

export const reimbursementClaims = sqliteTable(
  'reimbursement_claims',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    category: text('category').notNull(),
    amount: real('amount').notNull(),
    claimDate: text('claim_date').notNull(),
    description: text('description').notNull(),
    status: text('status').notNull().default('PENDING'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_reimbursements_employee_id').on(table.employeeId),
    index('idx_reimbursements_status').on(table.status),
  ]
);

export const companyAssets = sqliteTable(
  'company_assets',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    assetTag: text('asset_tag').notNull().unique(),
    category: text('category').notNull(),
    modelName: text('model_name').notNull(),
    serialNumber: text('serial_number').notNull().unique(),
    assignedToEmployeeId: integer('assigned_to_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    assignedDate: text('assigned_date'),
    conditionStatus: text('condition_status').notNull().default('EXCELLENT'),
    allocationStatus: text('allocation_status').notNull().default('AVAILABLE'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_assets_assigned_employee').on(table.assignedToEmployeeId),
    index('idx_assets_status').on(table.allocationStatus),
  ]
);

export const softwareLicenses = sqliteTable(
  'software_licenses',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    softwareName: text('software_name').notNull(),
    vendor: text('vendor').notNull(),
    licenseKeyMasked: text('license_key_masked').notNull(),
    monthlyCost: real('monthly_cost').notNull().default(0),
    assignedToEmployeeId: integer('assigned_to_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    status: text('status').notNull().default('AVAILABLE'),
    assignedDate: text('assigned_date'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_licenses_employee_id').on(table.assignedToEmployeeId),
    index('idx_licenses_status').on(table.status),
  ]
);

export const performanceReviews = sqliteTable(
  'performance_reviews',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    reviewerId: integer('reviewer_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'restrict' }),
    cycleName: text('cycle_name').notNull(),
    cycleType: text('cycle_type').notNull(),
    kpiScore: real('kpi_score').notNull(),
    selfReviewNotes: text('self_review_notes').notNull(),
    managerFeedback: text('manager_feedback').notNull(),
    promotionRecommended: integer('promotion_recommended').notNull().default(0),
    status: text('status').notNull().default('SUBMITTED'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_reviews_employee_id').on(table.employeeId),
    index('idx_reviews_reviewer_id').on(table.reviewerId),
  ]
);

export const kpis = sqliteTable(
  'kpis',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    reviewId: integer('review_id')
      .notNull()
      .references(() => performanceReviews.id, { onDelete: 'cascade' }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    targetMetric: text('target_metric').notNull(),
    achievedMetric: text('achieved_metric').notNull(),
    weightPct: integer('weight_pct').notNull(),
    score: real('score').notNull(),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_kpis_review_id').on(table.reviewId),
    index('idx_kpis_employee_id').on(table.employeeId),
  ]
);

export const offboardingRecords = sqliteTable(
  'offboarding_records',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .unique()
      .references(() => employees.id, { onDelete: 'cascade' }),
    exitType: text('exit_type').notNull(),
    resignationDate: text('resignation_date').notNull(),
    lastWorkingDay: text('last_working_day').notNull(),
    exitReason: text('exit_reason').notNull(),
    itClearance: integer('it_clearance').notNull().default(0),
    financeClearance: integer('finance_clearance').notNull().default(0),
    adminClearance: integer('admin_clearance').notNull().default(0),
    status: text('status').notNull().default('IN_PROGRESS'),
    completedAt: text('completed_at'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_offboarding_employee_id').on(table.employeeId),
    index('idx_offboarding_status').on(table.status),
  ]
);

export const offerLetters = sqliteTable(
  'offer_letters',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    offerId: text('offer_id').notNull().unique(),
    candidateName: text('candidate_name').notNull(),
    candidateEmail: text('candidate_email').notNull(),
    phone: text('phone').notNull(),
    designation: text('designation').notNull(),
    departmentId: integer('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'restrict' }),
    companyLevel: text('company_level').notNull(),
    reportingManagerId: integer('reporting_manager_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    proposedCtcBase: real('proposed_ctc_base').notNull(),
    hraAllowance: real('hra_allowance').notNull().default(0),
    joiningDate: text('joining_date').notNull(),
    offerExpiryDate: text('offer_expiry_date').notNull(),
    offerStatus: text('offer_status').notNull().default('DRAFT'),
    convertedEmployeeId: integer('converted_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    generatedAt: text('generated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_offer_letters_status').on(table.offerStatus),
    index('idx_offer_letters_department_id').on(table.departmentId),
    index('idx_offer_letters_manager_id').on(table.reportingManagerId),
  ]
);

export const leadershipRoles = sqliteTable(
  'leadership_roles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id')
      .notNull()
      .unique()
      .references(() => employees.id, { onDelete: 'cascade' }),
    departmentHead: integer('department_head').notNull().default(0),
    reportingManager: integer('reporting_manager').notNull().default(0),
    performanceReviewer: integer('performance_reviewer').notNull().default(0),
    assignedReviewerId: integer('assigned_reviewer_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_leadership_employee_id').on(table.employeeId),
    index('idx_leadership_reviewer_id').on(table.assignedReviewerId),
  ]
);

export const documentVaultFolders = sqliteTable(
  'document_vault_folders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    folderId: text('folder_id').notNull().unique(),
    employeeId: integer('employee_id')
      .notNull()
      .unique()
      .references(() => employees.id, { onDelete: 'cascade' }),
    encryptionHash: text('encryption_hash').notNull(),
    isLocked: integer('is_locked').notNull().default(1),
    lastAccessedBy: text('last_accessed_by'),
    lastAccessedAt: text('last_accessed_at'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [index('idx_vault_folders_employee_id').on(table.employeeId)]
);

export const users = sqliteTable(
  'users',
  {
    userId: integer('user_id').primaryKey({ autoIncrement: true }),
    employeeId: integer('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    displayName: text('display_name').notNull(),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull(),
    isActive: integer('is_active').notNull().default(1),
    lastLogin: text('last_login'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_users_employee_id').on(table.employeeId),
    index('idx_users_role').on(table.role),
    index('idx_users_email').on(table.email),
  ]
);

export const sessions = sqliteTable(
  'sessions',
  {
    sessionId: text('session_id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_sessions_user_id').on(table.userId),
    index('idx_sessions_expires_at').on(table.expiresAt),
  ]
);

export const documentBlobs = sqliteTable(
  'document_blobs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    documentId: integer('document_id')
      .notNull()
      .unique()
      .references(() => employeeDocuments.id, { onDelete: 'cascade' }),
    storageProvider: text('storage_provider').notNull().default('SQL_BLOB'),
    storageKey: text('storage_key').notNull(),
    mimeType: text('mime_type').notNull(),
    fileSize: integer('file_size').notNull(),
    contentBase64: text('content_base64').notNull(),
    sha256Checksum: text('sha256_checksum').notNull(),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [index('idx_document_blobs_document_id').on(table.documentId)]
);

export const companySettings = sqliteTable('company_settings', {
  id: integer('id').primaryKey(),
  companyName: text('company_name').notNull(),
  legalEntityName: text('legal_entity_name').notNull(),
  registeredAddress: text('registered_address').notNull(),
  gstin: text('gstin').notNull(),
  tanNumber: text('tan_number').notNull(),
  pfEstablishmentCode: text('pf_establishment_code').notNull(),
  brandAccentColor: text('brand_accent_color').notNull().default('#1d4ed8'),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const policyConfigurations = sqliteTable('policy_configurations', {
  id: integer('id').primaryKey(),
  casualLeaveQuota: integer('casual_leave_quota').notNull().default(12),
  sickLeaveQuota: integer('sick_leave_quota').notNull().default(12),
  earnedLeaveQuota: integer('earned_leave_quota').notNull().default(18),
  epfEmployeePct: real('epf_employee_pct').notNull().default(12),
  epfEmployerPct: real('epf_employer_pct').notNull().default(12),
  esiEnabled: integer('esi_enabled').notNull().default(1),
  esiWageThreshold: real('esi_wage_threshold').notNull().default(21000),
  esiEmployeePct: real('esi_employee_pct').notNull().default(0.75),
  esiEmployerPct: real('esi_employer_pct').notNull().default(3.25),
  professionalTaxEnabled: integer('professional_tax_enabled').notNull().default(1),
  professionalTaxMonthly: real('professional_tax_monthly').notNull().default(200),
  holidaysJson: text('holidays_json').notNull().default('[]'),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    actorUserId: integer('actor_user_id'),
    actorName: text('actor_name').notNull(),
    actorRole: text('actor_role').notNull(),
    module: text('module').notNull(),
    actionType: text('action_type').notNull(),
    targetEntity: text('target_entity').notNull(),
    changeSummary: text('change_summary').notNull(),
    ipAddress: text('ip_address').notNull().default('127.0.0.1'),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('idx_audit_logs_module').on(table.module),
    index('idx_audit_logs_action').on(table.actionType),
    index('idx_audit_logs_created_at').on(table.createdAt),
  ]
);


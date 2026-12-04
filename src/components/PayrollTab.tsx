import React, { useCallback, useEffect, useState } from 'react';
import {
  Play,
  Plus,
  Lock,
  Pencil,
  Landmark,
  Send,
  Download,
  ShieldCheck,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Printer,
  X,
} from 'lucide-react';
import {
  apiFetchRaw,
  apiRequest,
  formatEnumLabel,
  formatInr,
  formatInrPrecise,
  MONTH_NAMES,
} from '../lib/api';
import type {
  AuthUser,
  CompanySettings,
  EmployeeSummary,
  PaymentStatus,
  PayoutGatewayStatus,
  PayoutMode,
  Payslip,
  ReimbursementCategory,
  ReimbursementClaim,
  SalaryStructure,
} from '../types/hris';
import { EmptyState, SlideDrawer, StatusBadge, TableSkeleton } from './ui';
import { CompensationSetupModal } from './CompensationSetupModal';

interface PayrollTabProps {
  currentUser: AuthUser;
  companySettings: CompanySettings;
  allEmployees: EmployeeSummary[];
  openActionSignal: number;
  onNotify: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

interface MyTaxSummaryResponse {
  hasProfile: boolean;
  payslipsCount: number;
  ytdGross: number;
  ytdDeductions: number;
  ytdNet: number;
  structure: {
    baseSalary: number;
    hra: number;
    specialAllowances: number;
    pfDeduction: number;
    taxDeduction: number;
    netPayable: number;
    bankName: string;
    accountNumberMasked: string;
    ifscCode: string;
    panNumber: string;
    uanNumber: string | null;
    bankVerificationStatus: string;
  } | null;
}

type SubTab = 'structures' | 'payslips' | 'reimbursements';

interface DisbursementSummaryResponse {
  month: number;
  year: number;
  provider: string;
  sandboxMode: boolean;
  payoutMode: PayoutMode;
  disbursedCount: number;
  totalDisbursedAmount: number;
  skippedUnverifiedCount: number;
  skippedAlreadyDisbursedCount: number;
  failedCount: number;
}

export function PayrollTab({
  currentUser,
  companySettings,
  allEmployees,
  openActionSignal,
  onNotify,
}: PayrollTabProps) {
  const isEmployeeSelfService = currentUser.role === 'EMPLOYEE';
  const [subTab, setSubTab] = useState<SubTab>(isEmployeeSelfService ? 'payslips' : 'structures');
  const [structures, setStructures] = useState<SalaryStructure[]>([]);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [claims, setClaims] = useState<ReimbursementClaim[]>([]);
  const [gatewayStatus, setGatewayStatus] = useState<PayoutGatewayStatus | null>(null);
  const [taxSummary, setTaxSummary] = useState<MyTaxSummaryResponse | null>(null);
  const [previewPayslip, setPreviewPayslip] = useState<Payslip | null>(null);
  const [loading, setLoading] = useState(true);

  const [runMonth, setRunMonth] = useState(12);
  const [runYear, setRunYear] = useState(2026);
  const [runningBatch, setRunningBatch] = useState(false);

  // Dual Disbursement Engine controls
  const [payoutMode, setPayoutMode] = useState<PayoutMode>('IMPS');
  const [disbursingGateway, setDisbursingGateway] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [periodFilterOnly, setPeriodFilterOnly] = useState(false);
  const [lastDisbursement, setLastDisbursement] = useState<DisbursementSummaryResponse | null>(null);

  // Employee Compensation & Bank Account Setup Modal state
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [editingStructure, setEditingStructure] = useState<SalaryStructure | null>(null);

  // Reimbursement Drawer
  const [claimDrawerOpen, setClaimDrawerOpen] = useState(false);
  const [cEmployeeId, setCEmployeeId] = useState('');
  const [cCategory, setCCategory] = useState<ReimbursementCategory>('EQUIPMENT');
  const [cAmount, setCAmount] = useState('');
  const [cDate, setCDate] = useState(new Date().toISOString().slice(0, 10));
  const [cDescription, setCDescription] = useState('');

  const activeEmployees = allEmployees.filter((e) => e.employmentStatus !== 'EXITED');

  const loadPayroll = useCallback(async () => {
    setLoading(true);
    try {
      if (isEmployeeSelfService) {
        const [p, summary, r] = await Promise.all([
          apiRequest<Payslip[]>('/api/payroll/payslips'),
          apiRequest<MyTaxSummaryResponse>('/api/payroll/my-tax-summary'),
          apiRequest<ReimbursementClaim[]>('/api/payroll/reimbursements'),
        ]);
        setPayslips(p);
        setTaxSummary(summary);
        setClaims(r);
        setStructures([]);
        setGatewayStatus(null);
      } else {
        const [s, p, r, gw] = await Promise.all([
          apiRequest<SalaryStructure[]>('/api/payroll/structures'),
          apiRequest<Payslip[]>('/api/payroll/payslips'),
          apiRequest<ReimbursementClaim[]>('/api/payroll/reimbursements'),
          apiRequest<PayoutGatewayStatus>('/api/payroll/gateway-status'),
        ]);
        setStructures(s);
        setPayslips(p);
        setClaims(r);
        setGatewayStatus(gw);
      }
    } catch (err) {
      onNotify('error', 'Failed to load payroll data', err instanceof Error ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [isEmployeeSelfService, onNotify]);

  useEffect(() => {
    void loadPayroll();
  }, [loadPayroll]);

  useEffect(() => {
    if (openActionSignal > 0 && !isEmployeeSelfService) {
      setEditingStructure(null);
      setSetupModalOpen(true);
    }
  }, [openActionSignal, isEmployeeSelfService]);

  const openEditStructure = (item?: SalaryStructure) => {
    setEditingStructure(item ?? null);
    setSetupModalOpen(true);
  };

  const handleRunBatch = async () => {
    setRunningBatch(true);
    try {
      const res = await apiRequest<{ createdCount: number; skippedCount: number }>('/api/payroll/run', {
        method: 'POST',
        body: JSON.stringify({ month: runMonth, year: runYear }),
      });
      onNotify(
        'success',
        `Payroll batch executed (${MONTH_NAMES[runMonth - 1]} ${runYear})`,
        `${res.createdCount} draft payslip(s) generated with bank & PAN details, ${res.skippedCount} already existed.`
      );
      setSubTab('payslips');
      setPeriodFilterOnly(true);
      await loadPayroll();
    } catch (err) {
      onNotify('error', 'Payroll batch failed', err instanceof Error ? err.message : undefined);
    } finally {
      setRunningBatch(false);
    }
  };

  const handleDisburseViaGateway = async () => {
    setDisbursingGateway(true);
    try {
      const summary = await apiRequest<DisbursementSummaryResponse>('/api/payroll/disburse-gateway', {
        method: 'POST',
        body: JSON.stringify({ month: runMonth, year: runYear, payoutMode }),
      });
      setLastDisbursement(summary);

      const periodLabel = `${MONTH_NAMES[runMonth - 1]} ${runYear}`;
      if (summary.disbursedCount > 0) {
        onNotify(
          'success',
          `${summary.disbursedCount} payout(s) disbursed via ${
            summary.sandboxMode ? 'Sandbox Gateway' : summary.provider
          }`,
          `${formatInr(summary.totalDisbursedAmount)} transferred (${summary.payoutMode}) for ${periodLabel}.${
            summary.skippedUnverifiedCount > 0
              ? ` ${summary.skippedUnverifiedCount} unverified employee(s) skipped.`
              : ''
          }`
        );
      } else if (summary.skippedAlreadyDisbursedCount > 0) {
        onNotify(
          'info',
          `No duplicate transfers executed (${periodLabel})`,
          `${summary.skippedAlreadyDisbursedCount} verified payslip(s) already disbursed (idempotency guard).${
            summary.skippedUnverifiedCount > 0
              ? ` ${summary.skippedUnverifiedCount} unverified bank account(s) skipped.`
              : ''
          }`
        );
      } else if (summary.skippedUnverifiedCount > 0) {
        onNotify(
          'info',
          'No verified bank accounts ready for disbursement',
          `${summary.skippedUnverifiedCount} payslip(s) skipped because bank accounts are not Penny Drop Verified.`
        );
      } else {
        onNotify(
          'info',
          `No payslips found for ${periodLabel}`,
          'Click "Run Monthly Batch" first to generate payslips for this period.'
        );
      }
      await loadPayroll();
    } catch (err) {
      onNotify('error', 'Gateway disbursement failed', err instanceof Error ? err.message : undefined);
    } finally {
      setDisbursingGateway(false);
    }
  };

  const handleDownloadNeftCsv = async () => {
    setExportingCsv(true);
    try {
      const url = `/api/payroll/export-neft-csv?month=${runMonth}&year=${runYear}&mode=NEFT`;
      const response = await apiFetchRaw(url);
      if (!response.ok) {
        let errText = `Export failed (${response.status})`;
        try {
          const data = (await response.json()) as { error?: string };
          if (data.error) errText = data.error;
        } catch {
          // ignore
        }
        throw new Error(errText);
      }
      const csvText = await response.text();
      const mm = String(runMonth).padStart(2, '0');
      const safePrefix = (companySettings.companyName || 'KestrelHR').replace(/[^a-zA-Z0-9]+/g, '');
      const filename = `${safePrefix}-NEFT-Bulk-Upload-${runYear}-${mm}.csv`;
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(blobUrl);

      onNotify(
        'success',
        'Corporate Bank NEFT CSV downloaded',
        `${filename} ready for corporate net-banking bulk upload.`
      );
    } catch (err) {
      onNotify('error', 'CSV export failed', err instanceof Error ? err.message : undefined);
    } finally {
      setExportingCsv(false);
    }
  };

  const handleTransitionPayslip = async (id: number, paymentStatus: PaymentStatus) => {
    try {
      await apiRequest(`/api/payroll/payslips/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ paymentStatus }),
      });
      onNotify('success', `Payslip marked ${formatEnumLabel(paymentStatus)}`);
      await loadPayroll();
    } catch (err) {
      onNotify('error', 'Update failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleCreateClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cEmployeeId || !cAmount || Number(cAmount) <= 0 || !cDescription.trim()) {
      onNotify('error', 'Invalid claim', 'Enter employee, positive amount, and description.');
      return;
    }
    try {
      await apiRequest('/api/payroll/reimbursements', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: Number(cEmployeeId),
          category: cCategory,
          amount: Number(cAmount),
          claimDate: cDate,
          description: cDescription.trim(),
        }),
      });
      setClaimDrawerOpen(false);
      setCAmount('');
      setCDescription('');
      setSubTab('reimbursements');
      onNotify('success', 'Reimbursement claim logged');
      await loadPayroll();
    } catch (err) {
      onNotify('error', 'Claim submission failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleUpdateClaim = async (id: number, status: 'APPROVED' | 'PAID' | 'REJECTED') => {
    try {
      await apiRequest(`/api/payroll/reimbursements/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      onNotify('success', `Claim ${formatEnumLabel(status).toLowerCase()}`);
      await loadPayroll();
    } catch (err) {
      onNotify('error', 'Failed to update claim', err instanceof Error ? err.message : undefined);
    }
  };

  const monthlyNetTotal = structures.reduce((acc, s) => acc + s.netPayable, 0);
  const verifiedBankCount = structures.filter(
    (s) => s.bankVerificationStatus === 'PENNY_DROP_VERIFIED'
  ).length;
  const periodPayslips = payslips.filter((p) => p.month === runMonth && p.year === runYear);
  const eligibleVerifiedPendingCount = periodPayslips.filter(
    (p) =>
      p.bankVerificationStatus === 'PENNY_DROP_VERIFIED' &&
      (p.disbursementStatus === 'PENDING' || p.disbursementStatus === 'REVERSED')
  ).length;
  const displayedPayslips = periodFilterOnly ? periodPayslips : payslips;

  // Branded Printable Payslip Modal (shared by Employee Self-Service & HR)
  const renderPayslipModal = () =>
    previewPayslip && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[1px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="payslip-modal-title"
        onClick={() => setPreviewPayslip(null)}
      >
        <div
          className="w-full max-w-2xl overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-blue-700" />
              <h2 id="payslip-modal-title" className="text-sm font-semibold text-slate-900">
                Salary Statement — {MONTH_NAMES[previewPayslip.month - 1]} {previewPayslip.year}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setPreviewPayslip(null)}
              aria-label="Close payslip preview"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="p-6 space-y-5 max-h-[75vh] overflow-y-auto">
            <div className="flex items-start justify-between border-b-2 border-slate-900 pb-4">
              <div>
                <p className="font-display text-lg font-bold text-slate-950">
                  {companySettings.companyName}
                </p>
                <p className="text-xs text-slate-500">{companySettings.legalEntityName}</p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  GSTIN: {companySettings.gstin} · PF Code: {companySettings.pfEstablishmentCode}
                </p>
              </div>
              <div className="text-right font-mono text-xs text-slate-600">
                <p className="font-semibold text-slate-900">
                  {MONTH_NAMES[previewPayslip.month - 1]} {previewPayslip.year}
                </p>
                <p className="mt-0.5">Payslip #{previewPayslip.id}</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs">
              <div>
                <p className="text-slate-500">Employee</p>
                <p className="mt-0.5 font-semibold text-slate-900">{previewPayslip.employeeName}</p>
                <p className="font-mono text-[11px] text-slate-500">
                  {previewPayslip.employeeCode} · {previewPayslip.departmentName}
                </p>
              </div>
              <div>
                <p className="text-slate-500">Bank & Statutory</p>
                <p className="mt-0.5 font-medium text-slate-900">
                  {previewPayslip.bankName ?? 'Registered Bank'} ·{' '}
                  <span className="font-mono">{previewPayslip.accountNumberMasked ?? '—'}</span>
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  IFSC {previewPayslip.ifscRoutingCode ?? '—'} · PAN {previewPayslip.panNumber ?? '—'}
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-slate-200 overflow-hidden">
              <table className="w-full text-sm">
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="px-4 py-2.5 text-slate-600">Gross Monthly Earnings</td>
                    <td className="px-4 py-2.5 text-right font-mono font-medium text-slate-900 tabular-nums">
                      {formatInr(previewPayslip.grossEarnings)}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 text-slate-600">
                      Total Statutory & Tax Deductions (EPF / PT / TDS)
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono font-medium text-red-700 tabular-nums">
                      -{formatInr(previewPayslip.totalDeductions)}
                    </td>
                  </tr>
                  <tr className="bg-slate-50">
                    <td className="px-4 py-3 font-semibold text-slate-900">Net Credited Pay</td>
                    <td className="px-4 py-3 text-right font-mono text-base font-bold text-emerald-700 tabular-nums">
                      {formatInr(previewPayslip.netPayable)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span>
                Mode: <strong className="font-mono text-slate-800">{previewPayslip.payoutMode}</strong>
                {previewPayslip.utrNumber ? ` · UTR ${previewPayslip.utrNumber}` : ''}
              </span>
              <StatusBadge status={previewPayslip.disbursementStatus} />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-6 py-3.5">
            <button
              type="button"
              onClick={() => setPreviewPayslip(null)}
              className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800"
            >
              <Printer className="h-3.5 w-3.5" />
              Print / Save PDF
            </button>
          </div>
        </div>
      </div>
    );

  // Employee Self-Service Portal View (My Payslips & Tax Summary)
  if (isEmployeeSelfService) {
    return (
      <div className="space-y-6" data-testid="employee-self-service-payroll">
        {/* YTD Tax & Earnings KPIs */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">YTD Gross Earnings</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {loading ? '—' : formatInr(taxSummary?.ytdGross ?? 0)}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Across {taxSummary?.payslipsCount ?? 0} issued payslip(s)
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">YTD Tax & Statutory Deductions</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-amber-700 tabular-nums">
              {loading ? '—' : formatInr(taxSummary?.ytdDeductions ?? 0)}
            </p>
            <p className="mt-1 text-xs text-slate-500">EPF, Professional Tax & TDS</p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">YTD Net Credited</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-emerald-700 tabular-nums">
              {loading ? '—' : formatInr(taxSummary?.ytdNet ?? 0)}
            </p>
            <p className="mt-1 text-xs text-slate-500">Disbursed to verified bank account</p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Monthly Take-Home Package</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {loading ? '—' : formatInr(taxSummary?.structure?.netPayable ?? 0)}
            </p>
            <p className="mt-1 text-xs text-slate-500">Current active compensation structure</p>
          </div>
        </div>

        {/* Masked Bank & Tax Profile Summary */}
        {taxSummary?.structure && (
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Registered Payout Account & Tax Identifiers
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Encrypted at rest via AES-256-GCM. Contact HR to update bank or PAN records.
                </p>
              </div>
              <StatusBadge status={taxSummary.structure.bankVerificationStatus} />
            </div>
            <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4 text-xs">
              <div>
                <span className="text-slate-500">Bank & Account</span>
                <p className="mt-0.5 font-medium text-slate-900">
                  {taxSummary.structure.bankName}
                </p>
                <p className="font-mono text-slate-600">{taxSummary.structure.accountNumberMasked}</p>
              </div>
              <div>
                <span className="text-slate-500">IFSC Code</span>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {taxSummary.structure.ifscCode}
                </p>
              </div>
              <div>
                <span className="text-slate-500">PAN</span>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {taxSummary.structure.panNumber}
                </p>
              </div>
              <div>
                <span className="text-slate-500">UAN / EPF</span>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {taxSummary.structure.uanNumber ?? 'Not Linked'}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* My Payslips Table */}
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                My Monthly Payslips ({payslips.length})
              </h3>
              <p className="text-xs text-slate-500">
                View or print official {companySettings.companyName} salary statements
              </p>
            </div>
          </div>
          {loading ? (
            <TableSkeleton rows={4} cols={5} />
          ) : payslips.length === 0 ? (
            <EmptyState
              title="No payslips issued yet"
              description="Your monthly salary statements will appear here once payroll is processed."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <tr>
                    <th className="px-5 py-3">Pay Period</th>
                    <th className="px-5 py-3 text-right">Gross</th>
                    <th className="px-5 py-3 text-right">Deductions</th>
                    <th className="px-5 py-3 text-right">Net Payable</th>
                    <th className="px-5 py-3">Disbursement & UTR</th>
                    <th className="px-5 py-3 text-right">Statement</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {payslips.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3.5 font-medium text-slate-900 whitespace-nowrap">
                        {MONTH_NAMES[p.month - 1]} {p.year}
                      </td>
                      <td className="px-5 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums">
                        {formatInr(p.grossEarnings)}
                      </td>
                      <td className="px-5 py-3.5 text-right font-mono text-xs text-slate-600 tabular-nums">
                        -{formatInr(p.totalDeductions)}
                      </td>
                      <td className="px-5 py-3.5 text-right font-mono font-semibold text-slate-900 tabular-nums">
                        {formatInr(p.netPayable)}
                      </td>
                      <td className="px-5 py-3.5">
                        <StatusBadge status={p.disbursementStatus} />
                        {p.utrNumber && (
                          <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                            UTR {p.utrNumber}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => setPreviewPayslip(p)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                        >
                          <Printer className="h-3.5 w-3.5 text-slate-500" />
                          View / Print
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {renderPayslipModal()}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Payroll Summary & Batch Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-6">
          <div>
            <p className="text-xs text-slate-500">Monthly Net Payroll Commitment</p>
            <p
              data-testid="monthly-net-commitment"
              className="font-mono text-xl font-semibold text-slate-900 tabular-nums"
            >
              {formatInr(monthlyNetTotal)}
            </p>
          </div>
          <div className="h-8 w-px bg-slate-200 hidden sm:block" />
          <div>
            <p className="text-xs text-slate-500">Configured Structures</p>
            <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums">
              {structures.length}
            </p>
          </div>
          <div className="h-8 w-px bg-slate-200 hidden sm:block" />
          <div>
            <p className="text-xs text-slate-500">Penny Drop Verified Banks</p>
            <p className="font-mono text-xl font-semibold text-emerald-700 tabular-nums">
              {verifiedBankCount}
              <span className="text-xs font-normal text-slate-400"> / {structures.length}</span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Payroll run month"
            value={runMonth}
            onChange={(e) => setRunMonth(Number(e.target.value))}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-700"
          >
            {MONTH_NAMES.map((name, idx) => (
              <option key={name} value={idx + 1}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="Payroll run year"
            value={runYear}
            onChange={(e) => setRunYear(Number(e.target.value))}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-700 font-mono"
          >
            <option value={2026}>2026</option>
            <option value={2027}>2027</option>
          </select>
          <button
            type="button"
            disabled={runningBatch}
            onClick={() => void handleRunBatch()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
          >
            <Play className="h-3.5 w-3.5" />
            {runningBatch ? 'Generating...' : 'Run Monthly Batch'}
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'structures'}
            onClick={() => setSubTab('structures')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              subTab === 'structures' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Salary Structures ({structures.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'payslips'}
            onClick={() => setSubTab('payslips')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              subTab === 'payslips' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Payslips ({payslips.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'reimbursements'}
            onClick={() => setSubTab('reimbursements')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              subTab === 'reimbursements' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Reimbursements ({claims.length})
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setCEmployeeId(activeEmployees[0] ? String(activeEmployees[0].id) : '');
              setClaimDrawerOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            Submit Claim
          </button>
        </div>
      </div>

      {/* Sub-tab 1: Salary Structures */}
      {subTab === 'structures' && (
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          {loading ? (
            <TableSkeleton rows={6} cols={7} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <tr>
                    <th className="px-4 py-3">Employee</th>
                    <th className="px-4 py-3 text-right">Basic + Allowances</th>
                    <th className="px-4 py-3 text-right">PF & Tax</th>
                    <th className="px-4 py-3 text-right">Net Payable</th>
                    <th className="px-4 py-3">Masked Bank, IFSC & PAN</th>
                    <th className="px-4 py-3">Bank Verification</th>
                    <th className="px-4 py-3 text-right">Edit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {structures.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3.5">
                        <div className="font-medium text-slate-900">{s.employeeName}</div>
                        <div className="text-xs text-slate-500">
                          <span className="font-mono">{s.employeeCode}</span> · {s.departmentName} · {s.companyLevel}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums">
                        <div className="font-medium text-slate-800">
                          {formatInr(s.baseSalary + s.hra + s.specialAllowances)}
                        </div>
                        <div className="text-slate-500">
                          Basic {formatInr(s.baseSalary)} · HRA {formatInr(s.hra)}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-600 tabular-nums">
                        <div>-{formatInr(s.pfDeduction + s.taxDeduction)}</div>
                        <div className="text-slate-400">
                          PF {formatInr(s.pfDeduction)} · Tax {formatInr(s.taxDeduction)}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-sm font-semibold text-slate-900 tabular-nums">
                        {formatInr(s.netPayable)}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-800">
                          <Lock className="h-3 w-3 text-slate-400 shrink-0" />
                          <span>{s.bankName}</span>
                          <span className="font-mono text-slate-600">· {s.accountNumberMasked}</span>
                        </div>
                        <div className="mt-0.5 font-mono text-xs text-slate-500">
                          IFSC {s.ifscCode || s.ifscRoutingCode} · PAN {s.panNumber || s.taxPanSsnMasked}
                          {s.uanNumber ? ` · UAN ${s.uanNumber}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <StatusBadge status={s.bankVerificationStatus} />
                        {s.gatewayFundAccountId && (
                          <div className="mt-1 font-mono text-[11px] text-slate-400">
                            {s.gatewayFundAccountId}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => openEditStructure(s)}
                          aria-label={`Edit salary structure for ${s.employeeName}`}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Pencil className="h-3.5 w-3.5 text-slate-500" />
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Sub-tab 2: Payslips & Dual Disbursement Engine */}
      {subTab === 'payslips' && (
        <div className="space-y-4">
          {/* Dual Disbursement Engine Toolbar */}
          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    Salary Disbursement — {MONTH_NAMES[runMonth - 1]} {runYear}
                  </h3>
                  <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
                    {gatewayStatus?.sandboxMode
                      ? 'Gateway: Sandbox Test Mode'
                      : `Gateway: ${gatewayStatus?.provider ?? 'Live'}`}
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  {periodPayslips.length > 0 ? (
                    <>
                      <span className="font-mono font-medium text-slate-700">
                        {eligibleVerifiedPendingCount}
                      </span>{' '}
                      Penny Drop Verified payslip(s) ready for instant API payout out of{' '}
                      <span className="font-mono font-medium text-slate-700">
                        {periodPayslips.length}
                      </span>{' '}
                      in {MONTH_NAMES[runMonth - 1]} {runYear}.
                    </>
                  ) : (
                    <>
                      No payslips generated for {MONTH_NAMES[runMonth - 1]} {runYear} yet. Run Monthly Batch above first.
                    </>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Direct payout transfer mode"
                  value={payoutMode}
                  onChange={(e) => setPayoutMode(e.target.value as PayoutMode)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs font-medium text-slate-700"
                >
                  <option value="IMPS">IMPS</option>
                  <option value="NEFT">NEFT</option>
                  <option value="RTGS">RTGS</option>
                </select>

                <button
                  type="button"
                  disabled={disbursingGateway || periodPayslips.length === 0}
                  onClick={() => void handleDisburseViaGateway()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap transition-colors"
                >
                  {disbursingGateway ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Disbursing...
                    </>
                  ) : (
                    <>
                      <Send className="h-3.5 w-3.5" />
                      Disburse via Payout Gateway
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={exportingCsv || periodPayslips.length === 0}
                  onClick={() => void handleDownloadNeftCsv()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap transition-colors"
                >
                  {exportingCsv ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Exporting...
                    </>
                  ) : (
                    <>
                      <Download className="h-3.5 w-3.5" />
                      Download Bank NEFT CSV
                    </>
                  )}
                </button>
              </div>
            </div>

            {lastDisbursement && (
              <div
                data-testid="disbursement-result-banner"
                className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50/70 px-3.5 py-2 text-xs text-emerald-900"
              >
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  <span>
                    <strong>
                      {MONTH_NAMES[lastDisbursement.month - 1]} {lastDisbursement.year}
                    </strong>
                    : {lastDisbursement.disbursedCount} disbursed ({formatInr(lastDisbursement.totalDisbursedAmount)} via{' '}
                    {lastDisbursement.payoutMode}), {lastDisbursement.skippedUnverifiedCount} unverified skipped,{' '}
                    {lastDisbursement.skippedAlreadyDisbursedCount} already disbursed (idempotent).
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setLastDisbursement(null)}
                  className="text-emerald-700 hover:underline font-medium"
                >
                  Dismiss
                </button>
              </div>
            )}

            <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-xs">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPeriodFilterOnly(false)}
                  className={`rounded px-2.5 py-1 font-medium transition-colors ${
                    !periodFilterOnly
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  All Periods ({payslips.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPeriodFilterOnly(true)}
                  className={`rounded px-2.5 py-1 font-medium transition-colors ${
                    periodFilterOnly
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {MONTH_NAMES[runMonth - 1]} {runYear} Only ({periodPayslips.length})
                </button>
              </div>
              <span className="hidden sm:inline text-[11px] text-slate-400">
                Idempotency keyed by Payslip ID · Webhook: <span className="font-mono">/api/webhooks/payout-status</span>
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            {loading ? (
              <TableSkeleton rows={6} cols={6} />
            ) : displayedPayslips.length === 0 ? (
              <EmptyState
                title={
                  periodFilterOnly
                    ? `No payslips for ${MONTH_NAMES[runMonth - 1]} ${runYear}`
                    : 'No payslips generated yet'
                }
                description="Run a monthly batch above to generate draft payslips with employee bank and PAN details."
                actionLabel="Run Monthly Batch"
                onAction={() => void handleRunBatch()}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <tr>
                      <th className="px-4 py-3">Employee</th>
                      <th className="px-4 py-3 whitespace-nowrap">Pay Period</th>
                      <th className="px-4 py-3">Bank Account, IFSC & PAN</th>
                      <th className="px-4 py-3 text-right">Net Payable</th>
                      <th className="px-4 py-3">Disbursement & UTR</th>
                      <th className="px-4 py-3 text-right">Workflow</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {displayedPayslips.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3.5">
                          <div className="font-medium text-slate-900">{p.employeeName}</div>
                          <div className="text-xs text-slate-500">
                            <span className="font-mono">{p.employeeCode}</span> · {p.departmentName}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-slate-700 whitespace-nowrap">
                          {MONTH_NAMES[p.month - 1]} {p.year}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-800">
                            <Landmark className="h-3 w-3 text-slate-400 shrink-0" />
                            <span>{p.bankName ?? 'Unconfigured'}</span>
                            {p.accountNumberMasked && (
                              <span className="font-mono text-slate-600">· {p.accountNumberMasked}</span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-500">
                            <span>
                              IFSC {p.ifscRoutingCode ?? '—'} · PAN {p.panNumber ?? '—'}
                            </span>
                            {p.bankVerificationStatus === 'PENNY_DROP_VERIFIED' ? (
                              <span className="inline-flex items-center gap-0.5 font-sans text-[11px] font-medium text-emerald-700">
                                <CheckCircle2 className="h-3 w-3" />
                                Verified
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-0.5 font-sans text-[11px] font-medium text-amber-700">
                                <AlertTriangle className="h-3 w-3" />
                                Unverified
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-right font-mono tabular-nums">
                          <div className="text-sm font-semibold text-slate-900">
                            {formatInr(p.netPayable)}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Gross {formatInr(p.grossEarnings)} · -{formatInr(p.totalDeductions)}
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusBadge status={p.disbursementStatus} />
                            <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                              {p.payoutMode}
                            </span>
                          </div>
                          {p.utrNumber ? (
                            <div className="mt-1 font-mono text-[11px] text-slate-600">
                              UTR {p.utrNumber}
                            </div>
                          ) : (
                            <div className="mt-1 text-[11px] text-slate-400">
                              {p.disbursementStatus === 'REVERSED'
                                ? 'Transfer reversed — retry eligible'
                                : 'Awaiting gateway or NEFT settlement'}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3.5 text-right">
                          {p.disbursementStatus === 'PROCESSED' || p.paymentStatus === 'PAID' ? (
                            <div className="text-right">
                              <span className="inline-block font-mono text-xs font-medium text-emerald-700">
                                Settled
                              </span>
                              <div className="font-mono text-[11px] text-slate-400">
                                {(p.disbursedAt ?? p.paidAt)?.slice(0, 10) ?? 'Recorded'}
                              </div>
                            </div>
                          ) : p.paymentStatus === 'DRAFT' ? (
                            <button
                              type="button"
                              onClick={() => void handleTransitionPayslip(p.id, 'PROCESSED')}
                              className="rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 whitespace-nowrap"
                            >
                              Mark Processed
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleTransitionPayslip(p.id, 'PAID')}
                              className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 whitespace-nowrap"
                            >
                              Mark Paid
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sub-tab 3: Reimbursements */}
      {subTab === 'reimbursements' && (
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          {loading ? (
            <TableSkeleton rows={4} cols={6} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <tr>
                    <th className="px-5 py-3">Employee</th>
                    <th className="px-5 py-3">Category & Date</th>
                    <th className="px-5 py-3">Description</th>
                    <th className="px-5 py-3 text-right">Amount</th>
                    <th className="px-5 py-3">Status</th>
                    <th className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {claims.map((c) => (
                    <tr key={c.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3.5">
                        <div className="font-medium text-slate-900">{c.employeeName}</div>
                        <div className="text-xs text-slate-500">
                          <span className="font-mono">{c.employeeCode}</span> · {c.departmentName}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 whitespace-nowrap">
                        <div className="text-slate-800">{formatEnumLabel(c.category)}</div>
                        <div className="font-mono text-xs text-slate-500">{c.claimDate}</div>
                      </td>
                      <td className="px-5 py-3.5 text-slate-700">{c.description}</td>
                      <td className="px-5 py-3.5 text-right font-mono font-semibold tabular-nums text-slate-900">
                        {formatInrPrecise(c.amount)}
                      </td>
                      <td className="px-5 py-3.5">
                        <StatusBadge status={c.status} />
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        {c.status === 'PENDING' && (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleUpdateClaim(c.id, 'APPROVED')}
                              className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleUpdateClaim(c.id, 'REJECTED')}
                              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-red-50 hover:text-red-700"
                            >
                              Reject
                            </button>
                          </div>
                        )}
                        {c.status === 'APPROVED' && (
                          <button
                            type="button"
                            onClick={() => void handleUpdateClaim(c.id, 'PAID')}
                            className="rounded-md bg-blue-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800"
                          >
                            Mark Paid
                          </button>
                        )}
                        {(c.status === 'PAID' || c.status === 'REJECTED') && (
                          <span className="text-xs text-slate-400">Closed</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Employee Compensation & Bank Account Setup Modal */}
      <CompensationSetupModal
        open={setupModalOpen}
        onClose={() => {
          setSetupModalOpen(false);
          setEditingStructure(null);
        }}
        activeEmployees={activeEmployees}
        existingStructures={structures}
        initialStructure={editingStructure}
        onSaved={({ employeeName, netPayable }) => {
          onNotify(
            'success',
            'Compensation & bank setup saved',
            `${employeeName} updated · Net Payable ${formatInr(netPayable)}/mo.`
          );
          void loadPayroll();
        }}
        onVerified={() => {
          void loadPayroll();
        }}
        onNotify={onNotify}
      />

      {/* Submit Reimbursement Claim Drawer */}
      <SlideDrawer
        open={claimDrawerOpen}
        onClose={() => setClaimDrawerOpen(false)}
        title="Submit Reimbursement Claim"
        widthClass="max-w-md"
      >
        <form onSubmit={(e) => void handleCreateClaim(e)} className="space-y-4">
          <div>
            <label htmlFor="rc-emp" className="block text-xs font-medium text-slate-700">
              Employee *
            </label>
            <select
              id="rc-emp"
              value={cEmployeeId}
              onChange={(e) => setCEmployeeId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              {activeEmployees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.firstName} {emp.lastName} ({emp.employeeCode})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="rc-cat" className="block text-xs font-medium text-slate-700">
                Category
              </label>
              <select
                id="rc-cat"
                value={cCategory}
                onChange={(e) => setCCategory(e.target.value as ReimbursementCategory)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                <option value="TRAVEL">Travel</option>
                <option value="EQUIPMENT">Equipment</option>
                <option value="MEALS">Meals</option>
                <option value="LEARNING">Learning</option>
                <option value="INTERNET">Internet</option>
                <option value="OTHER">Other</option>
              </select>
            </div>
            <div>
              <label htmlFor="rc-amt" className="block text-xs font-medium text-slate-700">
                Amount (INR ₹) *
              </label>
              <input
                id="rc-amt"
                type="number"
                step="0.01"
                min="0.01"
                value={cAmount}
                onChange={(e) => setCAmount(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
              />
            </div>
          </div>
          <div>
            <label htmlFor="rc-date" className="block text-xs font-medium text-slate-700">
              Expense Date *
            </label>
            <input
              id="rc-date"
              type="date"
              value={cDate}
              onChange={(e) => setCDate(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="rc-desc" className="block text-xs font-medium text-slate-700">
              Description *
            </label>
            <textarea
              id="rc-desc"
              rows={3}
              value={cDescription}
              onChange={(e) => setCDescription(e.target.value)}
              placeholder="Flight receipt, equipment invoice..."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
          <div className="flex justify-end gap-3 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={() => setClaimDrawerOpen(false)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800"
            >
              Submit Claim
            </button>
          </div>
        </form>
      </SlideDrawer>

      {renderPayslipModal()}
    </div>
  );
}

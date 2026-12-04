import React, { useEffect, useState } from 'react';
import {
  X,
  Eye,
  EyeOff,
  ShieldCheck,
  Landmark,
  IndianRupee,
  CheckCircle2,
  AlertCircle,
  Loader2,
  BadgeCheck,
} from 'lucide-react';
import { apiRequest, formatInr } from '../lib/api';
import type {
  BankVerificationStatus,
  EmployeeSummary,
  PayoutGatewayProvider,
  SalaryStructure,
} from '../types/hris';
import { StatusBadge } from './ui';

interface VerificationProof {
  contactId: string | null;
  fundAccountId: string | null;
  signature: string;
}

interface PennyDropApiResponse {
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
  verificationProof: VerificationProof | null;
}

interface CompensationSetupModalProps {
  open: boolean;
  onClose: () => void;
  activeEmployees: EmployeeSummary[];
  existingStructures: SalaryStructure[];
  initialStructure?: SalaryStructure | null;
  onSaved: (summary: { employeeName: string; netPayable: number }) => void;
  onVerified?: () => void;
  onNotify: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const MAJOR_BANKS = [
  'HDFC Bank',
  'ICICI Bank',
  'SBI',
  'Axis Bank',
  'Kotak Mahindra Bank',
  'Punjab National Bank',
  'Yes Bank',
];

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const UAN_REGEX = /^\d{12}$/;

export function CompensationSetupModal({
  open,
  onClose,
  activeEmployees,
  existingStructures,
  initialStructure,
  onSaved,
  onVerified,
  onNotify,
}: CompensationSetupModalProps) {
  const [employeeId, setEmployeeId] = useState('');
  const [existingForSelected, setExistingForSelected] = useState<SalaryStructure | null>(null);

  // Section A — Monthly Salary Structure (INR ₹)
  const [baseSalary, setBaseSalary] = useState('80000');
  const [hra, setHra] = useState('32000');
  const [specialAllowances, setSpecialAllowances] = useState('15000');
  const [pfDeduction, setPfDeduction] = useState('9600');
  const [pfManuallyEdited, setPfManuallyEdited] = useState(false);
  const [taxDeduction, setTaxDeduction] = useState('8000');

  // Section B — Statutory & Bank Account Details
  const [accountHolderName, setAccountHolderName] = useState('');
  const [bankName, setBankName] = useState('HDFC Bank');
  const [accountNumber, setAccountNumber] = useState('');
  const [confirmAccountNumber, setConfirmAccountNumber] = useState('');
  const [showAccountNumber, setShowAccountNumber] = useState(false);
  const [ifscCode, setIfscCode] = useState('');
  const [panNumber, setPanNumber] = useState('');
  const [uanNumber, setUanNumber] = useState('');

  // Penny Drop Bank Verification state
  const [bankVerificationStatus, setBankVerificationStatus] =
    useState<BankVerificationStatus>('UNVERIFIED');
  const [gatewayContactId, setGatewayContactId] = useState<string | null>(null);
  const [gatewayFundAccountId, setGatewayFundAccountId] = useState<string | null>(null);
  const [verificationProof, setVerificationProof] = useState<VerificationProof | null>(null);
  const [verificationMessage, setVerificationMessage] = useState<string | null>(null);
  const [registeredBankName, setRegisteredBankName] = useState<string | null>(null);
  const [verifyingBank, setVerifyingBank] = useState(false);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const populateForEmployee = (empIdStr: string, explicitStruct?: SalaryStructure | null) => {
    setEmployeeId(empIdStr);
    const emp = activeEmployees.find((e) => String(e.id) === empIdStr);
    const matched =
      explicitStruct ??
      existingStructures.find((s) => String(s.employeeId) === empIdStr) ??
      null;

    setExistingForSelected(matched);
    setAccountNumber('');
    setConfirmAccountNumber('');
    setShowAccountNumber(false);
    setErrors({});
    setVerificationProof(null);
    setVerificationMessage(null);
    setRegisteredBankName(null);

    if (matched) {
      setBaseSalary(String(matched.baseSalary));
      setHra(String(matched.hra));
      setSpecialAllowances(String(matched.specialAllowances));
      setPfDeduction(String(matched.pfDeduction));
      setPfManuallyEdited(true);
      setTaxDeduction(String(matched.taxDeduction));
      setAccountHolderName(
        matched.accountHolderName || (emp ? `${emp.firstName} ${emp.lastName}` : matched.employeeName)
      );
      setBankName(matched.bankName);
      setIfscCode((matched.ifscCode || matched.ifscRoutingCode).toUpperCase());
      setPanNumber(PAN_REGEX.test(matched.taxPanSsnMasked) ? matched.taxPanSsnMasked : '');
      setUanNumber(matched.uanNumber ?? '');
      setBankVerificationStatus(matched.bankVerificationStatus ?? 'UNVERIFIED');
      setGatewayContactId(matched.gatewayContactId ?? null);
      setGatewayFundAccountId(matched.gatewayFundAccountId ?? null);
    } else {
      const defaultBasic = 80000;
      setBaseSalary(String(defaultBasic));
      setHra(String(Math.round(defaultBasic * 0.4)));
      setSpecialAllowances('15000');
      setPfDeduction(String(Math.round(defaultBasic * 0.12)));
      setPfManuallyEdited(false);
      setTaxDeduction('8000');
      setAccountHolderName(emp ? `${emp.firstName} ${emp.lastName}` : '');
      setBankName('HDFC Bank');
      setIfscCode('');
      setPanNumber('');
      setUanNumber('');
      setBankVerificationStatus('UNVERIFIED');
      setGatewayContactId(null);
      setGatewayFundAccountId(null);
    }
  };

  useEffect(() => {
    if (!open) return;
    if (initialStructure) {
      populateForEmployee(String(initialStructure.employeeId), initialStructure);
    } else {
      // Prefer first active employee without a structure, else first active employee
      const unconfigured = activeEmployees.find(
        (e) => !existingStructures.some((s) => s.employeeId === e.id)
      );
      const targetEmp = unconfigured ?? activeEmployees[0];
      populateForEmployee(targetEmp ? String(targetEmp.id) : '', null);
    }
  }, [open, initialStructure]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const basicNum = Math.max(0, Number(baseSalary) || 0);
  const hraNum = Math.max(0, Number(hra) || 0);
  const allowancesNum = Math.max(0, Number(specialAllowances) || 0);
  const pfNum = Math.max(0, Number(pfDeduction) || 0);
  const taxNum = Math.max(0, Number(taxDeduction) || 0);

  const grossEarnings = basicNum + hraNum + allowancesNum;
  const totalDeductions = pfNum + taxNum;
  const netPayable = Math.max(0, grossEarnings - totalDeductions);

  const clearFieldError = (field: string) => {
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const handleBasicChange = (val: string) => {
    setBaseSalary(val);
    clearFieldError('baseSalary');
    if (!pfManuallyEdited) {
      const parsedBasic = Math.max(0, Number(val) || 0);
      setPfDeduction(String(Math.round(parsedBasic * 0.12)));
    }
  };

  const applyHra40Percent = () => {
    setHra(String(Math.round(basicNum * 0.4)));
  };

  const applyPf12Percent = () => {
    setPfDeduction(String(Math.round(basicNum * 0.12)));
    setPfManuallyEdited(false);
  };

  const validateForm = (): boolean => {
    const errs: Record<string, string> = {};

    if (!employeeId) errs.employeeId = 'Select an employee';
    if (Number.isNaN(Number(baseSalary)) || Number(baseSalary) <= 0) {
      errs.baseSalary = 'Enter a valid Basic Salary greater than 0';
    }
    if (Number.isNaN(Number(hra)) || Number(hra) < 0) errs.hra = 'HRA must be 0 or greater';
    if (Number.isNaN(Number(specialAllowances)) || Number(specialAllowances) < 0) {
      errs.specialAllowances = 'Allowances must be 0 or greater';
    }
    if (Number.isNaN(Number(pfDeduction)) || Number(pfDeduction) < 0) {
      errs.pfDeduction = 'PF deduction must be 0 or greater';
    }
    if (Number.isNaN(Number(taxDeduction)) || Number(taxDeduction) < 0) {
      errs.taxDeduction = 'Tax deduction must be 0 or greater';
    }

    if (accountHolderName.trim().length < 2) {
      errs.accountHolderName = 'Account Holder Name is required';
    }
    if (bankName.trim().length < 2) {
      errs.bankName = 'Bank Name is required';
    }

    const acctTrimmed = accountNumber.trim();
    const confirmTrimmed = confirmAccountNumber.trim();
    const isUpdatingExisting = Boolean(existingForSelected);

    if (!isUpdatingExisting || acctTrimmed.length > 0 || confirmTrimmed.length > 0) {
      if (!/^\d{6,20}$/.test(acctTrimmed)) {
        errs.accountNumber = 'Account number must be 6 to 20 digits';
      }
      if (acctTrimmed !== confirmTrimmed) {
        errs.confirmAccountNumber = 'Account numbers do not match';
      }
    }

    const normalizedIfsc = ifscCode.trim().toUpperCase();
    if (!IFSC_REGEX.test(normalizedIfsc)) {
      errs.ifscCode = 'Enter a valid 11-character IFSC code (e.g., HDFC0001234)';
    }

    const normalizedPan = panNumber.trim().toUpperCase();
    if (!isUpdatingExisting || normalizedPan.length > 0) {
      if (!PAN_REGEX.test(normalizedPan)) {
        errs.panNumber = 'Enter a valid 10-character PAN (e.g., ABCDE1234F)';
      }
    }

    const uanTrimmed = uanNumber.trim();
    if (uanTrimmed.length > 0 && !UAN_REGEX.test(uanTrimmed)) {
      errs.uanNumber = 'UAN / PF number must be exactly 12 digits';
    }

    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handlePennyDropVerify = async () => {
    const verifyErrs: Record<string, string> = {};
    if (!employeeId) verifyErrs.employeeId = 'Select an employee first';
    if (accountHolderName.trim().length < 2) {
      verifyErrs.accountHolderName = 'Account Holder Name is required';
    }
    const normalizedIfsc = ifscCode.trim().toUpperCase();
    if (!IFSC_REGEX.test(normalizedIfsc)) {
      verifyErrs.ifscCode = 'Enter a valid 11-character IFSC code (e.g., HDFC0001234)';
    }

    const acctTrimmed = accountNumber.trim();
    const confirmTrimmed = confirmAccountNumber.trim();
    const isUpdatingExisting = Boolean(existingForSelected);

    if (!isUpdatingExisting || acctTrimmed.length > 0 || confirmTrimmed.length > 0) {
      if (!/^\d{6,20}$/.test(acctTrimmed)) {
        verifyErrs.accountNumber = 'Enter a valid 6 to 20 digit account number';
      }
      if (acctTrimmed !== confirmTrimmed) {
        verifyErrs.confirmAccountNumber = 'Account numbers do not match';
      }
    }

    if (Object.keys(verifyErrs).length > 0) {
      setErrors((prev) => ({ ...prev, ...verifyErrs }));
      return;
    }

    setVerifyingBank(true);
    setVerificationMessage(null);
    try {
      const payload: Record<string, unknown> = {
        employeeId: Number(employeeId),
        accountHolderName: accountHolderName.trim(),
        bankName: bankName.trim() || 'HDFC Bank',
        ifscCode: normalizedIfsc,
      };
      if (acctTrimmed) {
        payload.accountNumber = acctTrimmed;
      }

      const res = await apiRequest<PennyDropApiResponse>('/api/payroll/verify-bank', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setBankVerificationStatus(res.bankVerificationStatus);
      setGatewayContactId(res.gatewayContactId);
      setGatewayFundAccountId(res.gatewayFundAccountId);
      setVerificationProof(res.verificationProof);
      setVerificationMessage(res.message);
      setRegisteredBankName(res.registeredName);

      if (res.bankVerificationStatus === 'PENNY_DROP_VERIFIED') {
        onNotify(
          'success',
          'Bank Account Verified (₹1 Penny Drop)',
          `${res.registeredName} · ${res.accountNumberMasked} (${res.ifscCode}) via ${
            res.sandboxMode ? 'Sandbox Test Mode' : res.provider
          }.`
        );
      } else {
        onNotify('error', 'Penny Drop Verification Failed', res.message);
      }

      if (existingForSelected && onVerified) {
        onVerified();
      }
    } catch (err) {
      onNotify(
        'error',
        'Bank verification failed',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setVerifyingBank(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;

    setSaving(true);
    try {
      const emp = activeEmployees.find((em) => String(em.id) === employeeId);
      const displayName = emp
        ? `${emp.firstName} ${emp.lastName}`
        : existingForSelected?.employeeName ?? 'Employee';

      const payload: Record<string, unknown> = {
        employeeId: Number(employeeId),
        baseSalary: Number(baseSalary),
        hra: Number(hra),
        specialAllowances: Number(specialAllowances),
        pfDeduction: Number(pfDeduction),
        taxDeduction: Number(taxDeduction),
        accountHolderName: accountHolderName.trim(),
        bankName: bankName.trim(),
        ifscRoutingCode: ifscCode.trim().toUpperCase(),
        uanNumber: uanNumber.trim() || null,
      };

      if (accountNumber.trim()) {
        payload.accountNumber = accountNumber.trim();
      }
      if (panNumber.trim()) {
        payload.taxPanSsn = panNumber.trim().toUpperCase();
      }
      if (verificationProof) {
        payload.verificationProof = verificationProof;
      }

      const res = await apiRequest<{ netPayable: number; accountNumberMasked: string }>(
        '/api/payroll/structures',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );

      onSaved({ employeeName: displayName, netPayable: res.netPayable });
      onClose();
    } catch (err) {
      onNotify(
        'error',
        'Failed to save compensation structure',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setSaving(false);
    }
  };

  const acctEntered = accountNumber.trim().length > 0;
  const acctMatches = acctEntered && accountNumber.trim() === confirmAccountNumber.trim();

  // Include edited employee in dropdown even if ON_NOTICE or EXITED
  const dropdownEmployees: Array<{ id: number; label: string }> = activeEmployees.map((e) => ({
    id: e.id,
    label: `${e.firstName} ${e.lastName} (${e.employeeCode} · ${e.departmentName})`,
  }));
  if (
    initialStructure &&
    !dropdownEmployees.some((e) => e.id === initialStructure.employeeId)
  ) {
    dropdownEmployees.unshift({
      id: initialStructure.employeeId,
      label: `${initialStructure.employeeName} (${initialStructure.employeeCode} · ${initialStructure.departmentName})`,
    });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-3 sm:p-5 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="comp-setup-modal-title"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="comp-setup-modal-title" className="text-base font-semibold text-slate-900">
              {initialStructure
                ? `Edit Compensation & Bank Setup — ${initialStructure.employeeName}`
                : 'Employee Compensation & Bank Account Setup'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Configure monthly INR salary components and AES-256-GCM encrypted statutory banking details.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close compensation setup modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
            {/* Employee Selector */}
            <div>
              <label htmlFor="comp-employee" className="block text-xs font-semibold text-slate-700">
                Select Employee *
              </label>
              <select
                id="comp-employee"
                value={employeeId}
                disabled={Boolean(initialStructure)}
                onChange={(e) => populateForEmployee(e.target.value, null)}
                className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100 disabled:text-slate-600"
              >
                <option value="">Choose an active employee...</option>
                {dropdownEmployees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.label}
                  </option>
                ))}
              </select>
              {existingForSelected && !initialStructure && (
                <p className="mt-1 text-xs text-blue-700">
                  Existing salary structure loaded — saving will update this employee&apos;s record.
                </p>
              )}
              {errors.employeeId && <p className="mt-1 text-xs text-red-600">{errors.employeeId}</p>}
            </div>

            {/* Section A — Monthly Salary Structure (INR ₹) */}
            <section className="space-y-4 rounded-lg border border-slate-200 bg-slate-50/60 p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div className="flex items-center gap-2">
                  <IndianRupee className="h-4 w-4 text-blue-700" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
                    Section A — Monthly Salary Structure (INR ₹)
                  </h3>
                </div>
                <span className="font-mono text-[11px] text-slate-500">All figures per month</span>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="comp-basic" className="block text-xs font-medium text-slate-700">
                    Basic Salary (₹) *
                  </label>
                  <input
                    id="comp-basic"
                    type="number"
                    min="0"
                    step="500"
                    value={baseSalary}
                    onChange={(e) => handleBasicChange(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.baseSalary && (
                    <p className="mt-1 text-xs text-red-600">{errors.baseSalary}</p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between gap-1">
                    <label htmlFor="comp-hra" className="block text-xs font-medium text-slate-700">
                      HRA (₹)
                    </label>
                    <button
                      type="button"
                      onClick={applyHra40Percent}
                      className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 hover:bg-blue-100 whitespace-nowrap"
                    >
                      40% of Basic
                    </button>
                  </div>
                  <input
                    id="comp-hra"
                    type="number"
                    min="0"
                    step="500"
                    value={hra}
                    onChange={(e) => setHra(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.hra && <p className="mt-1 text-xs text-red-600">{errors.hra}</p>}
                </div>

                <div>
                  <label htmlFor="comp-allowances" className="block text-xs font-medium text-slate-700">
                    Special & Medical Allowances (₹)
                  </label>
                  <input
                    id="comp-allowances"
                    type="number"
                    min="0"
                    step="500"
                    value={specialAllowances}
                    onChange={(e) => setSpecialAllowances(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.specialAllowances && (
                    <p className="mt-1 text-xs text-red-600">{errors.specialAllowances}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <div className="flex items-center justify-between gap-1">
                    <label htmlFor="comp-pf" className="block text-xs font-medium text-slate-700">
                      PF Deduction — Provident Fund (₹)
                    </label>
                    <button
                      type="button"
                      onClick={applyPf12Percent}
                      className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                    >
                      12% of Basic
                    </button>
                  </div>
                  <input
                    id="comp-pf"
                    type="number"
                    min="0"
                    step="100"
                    value={pfDeduction}
                    onChange={(e) => {
                      setPfDeduction(e.target.value);
                      setPfManuallyEdited(true);
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.pfDeduction && (
                    <p className="mt-1 text-xs text-red-600">{errors.pfDeduction}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="comp-tax" className="block text-xs font-medium text-slate-700">
                    Professional Tax & TDS Deduction (₹)
                  </label>
                  <input
                    id="comp-tax"
                    type="number"
                    min="0"
                    step="100"
                    value={taxDeduction}
                    onChange={(e) => setTaxDeduction(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.taxDeduction && (
                    <p className="mt-1 text-xs text-red-600">{errors.taxDeduction}</p>
                  )}
                </div>
              </div>

              {/* Live Net Payable Preview Box */}
              <div className="rounded-lg border border-blue-200 bg-white p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-center">
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">
                      Gross Monthly Earnings
                    </p>
                    <p className="mt-0.5 font-mono text-sm font-semibold text-slate-800 tabular-nums">
                      {formatInr(grossEarnings)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">
                      Total Statutory Deductions
                    </p>
                    <p className="mt-0.5 font-mono text-sm font-semibold text-red-700 tabular-nums">
                      -{formatInr(totalDeductions)}
                    </p>
                  </div>
                  <div className="sm:text-right">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-blue-700">
                      Live Monthly Net Payable
                    </p>
                    <p
                      data-testid="live-net-payable"
                      className="mt-0.5 font-mono text-xl font-bold text-slate-950 tabular-nums"
                    >
                      {formatInr(netPayable)}
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* Section B — Statutory & Bank Account Details */}
            <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div className="flex items-center gap-2">
                  <Landmark className="h-4 w-4 text-slate-700" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-800">
                    Section B — Statutory & Bank Account Details
                  </h3>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  AES-256-GCM Encrypted
                </span>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="comp-holder" className="block text-xs font-medium text-slate-700">
                    Account Holder Name *
                  </label>
                  <input
                    id="comp-holder"
                    type="text"
                    value={accountHolderName}
                    onChange={(e) => {
                      setAccountHolderName(e.target.value);
                      clearFieldError('accountHolderName');
                    }}
                    placeholder="Employee Full Name"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  {errors.accountHolderName && (
                    <p className="mt-1 text-xs text-red-600">{errors.accountHolderName}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="comp-bank" className="block text-xs font-medium text-slate-700">
                    Bank Name *
                  </label>
                  <input
                    id="comp-bank"
                    type="text"
                    list="indian-banks-list"
                    value={bankName}
                    onChange={(e) => {
                      setBankName(e.target.value);
                      clearFieldError('bankName');
                    }}
                    placeholder="e.g., HDFC Bank, ICICI Bank, SBI"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <datalist id="indian-banks-list">
                    {MAJOR_BANKS.map((b) => (
                      <option key={b} value={b} />
                    ))}
                  </datalist>
                  {errors.bankName && (
                    <p className="mt-1 text-xs text-red-600">{errors.bankName}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="comp-acct" className="block text-xs font-medium text-slate-700">
                    Account Number{' '}
                    {existingForSelected ? (
                      <span className="font-mono font-normal text-slate-400">
                        (Current: {existingForSelected.accountNumberMasked})
                      </span>
                    ) : (
                      '*'
                    )}
                  </label>
                  <div className="relative mt-1">
                    <input
                      id="comp-acct"
                      type={showAccountNumber ? 'text' : 'password'}
                      inputMode="numeric"
                      autoComplete="off"
                      value={accountNumber}
                      onChange={(e) => {
                        setAccountNumber(e.target.value.replace(/\D/g, ''));
                        setVerificationProof(null);
                        setBankVerificationStatus('UNVERIFIED');
                        clearFieldError('accountNumber');
                        clearFieldError('confirmAccountNumber');
                      }}
                      placeholder={
                        existingForSelected
                          ? 'Leave blank to keep existing'
                          : 'Enter 6–20 digit account number'
                      }
                      className="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-10 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowAccountNumber((v) => !v)}
                      aria-label={showAccountNumber ? 'Hide account number' : 'Show account number'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      {showAccountNumber ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                  {errors.accountNumber && (
                    <p className="mt-1 text-xs text-red-600">{errors.accountNumber}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="comp-acct-confirm" className="block text-xs font-medium text-slate-700">
                    Confirm Account Number {existingForSelected && !acctEntered ? '' : '*'}
                  </label>
                  <div className="relative mt-1">
                    <input
                      id="comp-acct-confirm"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      value={confirmAccountNumber}
                      onChange={(e) => {
                        setConfirmAccountNumber(e.target.value.replace(/\D/g, ''));
                        clearFieldError('confirmAccountNumber');
                      }}
                      placeholder="Re-enter account number"
                      className="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-9 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    {acctEntered && confirmAccountNumber.length > 0 && (
                      <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2">
                        {acctMatches ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                        ) : (
                          <AlertCircle className="h-4 w-4 text-red-600" />
                        )}
                      </span>
                    )}
                  </div>
                  {errors.confirmAccountNumber && (
                    <p className="mt-1 text-xs text-red-600">{errors.confirmAccountNumber}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="comp-ifsc" className="block text-xs font-medium text-slate-700">
                    IFSC Code *
                  </label>
                  <input
                    id="comp-ifsc"
                    type="text"
                    maxLength={11}
                    value={ifscCode}
                    onChange={(e) => {
                      const nextIfsc = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
                      setIfscCode(nextIfsc);
                      if (
                        existingForSelected &&
                        nextIfsc !==
                          (existingForSelected.ifscCode || existingForSelected.ifscRoutingCode).toUpperCase()
                      ) {
                        setVerificationProof(null);
                        setBankVerificationStatus('UNVERIFIED');
                      }
                      clearFieldError('ifscCode');
                    }}
                    placeholder="HDFC0001234"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm uppercase tracking-wide text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">11 chars (e.g., HDFC0001234)</p>
                  {errors.ifscCode && (
                    <p className="mt-1 text-xs text-red-600">{errors.ifscCode}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="comp-pan" className="block text-xs font-medium text-slate-700">
                    PAN Number {existingForSelected ? '' : '*'}
                  </label>
                  <input
                    id="comp-pan"
                    type="text"
                    maxLength={10}
                    value={panNumber}
                    onChange={(e) => {
                      setPanNumber(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
                      clearFieldError('panNumber');
                    }}
                    placeholder="ABCDE1234F"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm uppercase tracking-wide text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">
                    {existingForSelected && !panNumber
                      ? `Current: ${existingForSelected.taxPanSsnMasked}`
                      : '10 chars (e.g., ABCDE1234F)'}
                  </p>
                  {errors.panNumber && (
                    <p className="mt-1 text-xs text-red-600">{errors.panNumber}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="comp-uan" className="block text-xs font-medium text-slate-700">
                    UAN / PF Number <span className="font-normal text-slate-400">(Optional)</span>
                  </label>
                  <input
                    id="comp-uan"
                    type="text"
                    inputMode="numeric"
                    maxLength={12}
                    value={uanNumber}
                    onChange={(e) => {
                      setUanNumber(e.target.value.replace(/\D/g, ''));
                      clearFieldError('uanNumber');
                    }}
                    placeholder="100987654321"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">12-digit EPFO UAN</p>
                  {errors.uanNumber && (
                    <p className="mt-1 text-xs text-red-600">{errors.uanNumber}</p>
                  )}
                </div>
              </div>

              {/* ₹1 Penny Drop Bank Verification Panel */}
              <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-slate-800">
                        Bank Account Verification
                      </span>
                      <StatusBadge status={bankVerificationStatus} />
                    </div>
                    {gatewayFundAccountId ? (
                      <p className="font-mono text-[11px] text-slate-500">
                        Fund Account {gatewayFundAccountId}
                        {gatewayContactId ? ` · Contact ${gatewayContactId}` : ''}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-500">
                        Run a ₹1 Penny Drop check to validate the account before direct gateway payouts.
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={verifyingBank}
                    onClick={() => void handlePennyDropVerify()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50 whitespace-nowrap transition-colors"
                  >
                    {verifyingBank ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Verifying ₹1 Penny Drop...
                      </>
                    ) : (
                      <>
                        <BadgeCheck className="h-3.5 w-3.5" />
                        Verify Bank Account (₹1 Penny Drop)
                      </>
                    )}
                  </button>
                </div>

                {verificationMessage && (
                  <div
                    className={`mt-2.5 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                      bankVerificationStatus === 'PENNY_DROP_VERIFIED'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-red-200 bg-red-50 text-red-700'
                    }`}
                  >
                    {bankVerificationStatus === 'PENNY_DROP_VERIFIED' ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                    )}
                    <div>
                      <p className="font-medium">{verificationMessage}</p>
                      {registeredBankName && bankVerificationStatus === 'PENNY_DROP_VERIFIED' && (
                        <p className="mt-0.5 text-[11px] opacity-85">
                          Name at Bank: <span className="font-mono font-semibold">{registeredBankName}</span>
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Modal Footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
            <p className="text-xs text-slate-500">
              Account numbers are stored encrypted and displayed masked (<span className="font-mono">XXXXXX1234</span>).
            </p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
              >
                {saving ? 'Saving...' : 'Save Compensation & Bank Setup'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

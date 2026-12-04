import React, { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  Scale,
  ShieldAlert,
  Save,
  Plus,
  Trash2,
  Download,
  Search,
  RefreshCw,
  AlertTriangle,
  Calendar,
  CheckCircle2,
} from 'lucide-react';
import { apiFetchRaw, apiRequest, formatEnumLabel, formatInr } from '../lib/api';
import type {
  AuditLogRecord,
  CompanySettings,
  HolidayItem,
  PolicyConfiguration,
  ToastMessage,
} from '../types/hris';
import { SectionCard } from './ui';

type SettingsSubTab = 'company' | 'policies' | 'audit';

interface SettingsGovernanceTabProps {
  companySettings: CompanySettings;
  onCompanySettingsUpdated: (updated: CompanySettings) => void;
  onDataCleared: () => void;
  onNotify: (type: ToastMessage['type'], title: string, description?: string) => void;
}

const ACCENT_SWATCHES = [
  { label: 'Corporate Blue', hex: '#1d4ed8' },
  { label: 'Indigo Slate', hex: '#4338ca' },
  { label: 'Emerald Trust', hex: '#047857' },
  { label: 'Teal Ledger', hex: '#0f766e' },
  { label: 'Charcoal Ink', hex: '#1e293b' },
];

const AUDIT_MODULES = [
  'ALL',
  'AUTH',
  'EMPLOYEES',
  'ATTENDANCE',
  'PAYROLL',
  'DOCUMENT_VAULT',
  'OFFER_LETTERS',
  'ASSETS',
  'PERFORMANCE',
  'OFFBOARDING',
  'LEADERSHIP',
  'SECURITY',
  'SETTINGS',
];

export const SettingsGovernanceTab: React.FC<SettingsGovernanceTabProps> = ({
  companySettings,
  onCompanySettingsUpdated,
  onDataCleared,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<SettingsSubTab>('company');

  // Sub-Tab A: Company Branding & Profile
  const [companyForm, setCompanyForm] = useState<CompanySettings>(companySettings);
  const [savingCompany, setSavingCompany] = useState(false);

  // Clear Sample Data Handover Modal
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [clearingData, setClearingData] = useState(false);

  // Sub-Tab B: Leave & Indian Statutory Policies
  const [policy, setPolicy] = useState<PolicyConfiguration | null>(null);
  const [loadingPolicy, setLoadingPolicy] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [newHolidayDate, setNewHolidayDate] = useState('2027-01-26');
  const [newHolidayName, setNewHolidayName] = useState('');
  const [newHolidayType, setNewHolidayType] = useState<HolidayItem['type']>('NATIONAL');

  // Sub-Tab C: Audit Logs
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditModule, setAuditModule] = useState('ALL');
  const [exportingCsv, setExportingCsv] = useState(false);

  useEffect(() => {
    setCompanyForm(companySettings);
  }, [companySettings]);

  const loadPolicies = useCallback(async () => {
    setLoadingPolicy(true);
    try {
      const data = await apiRequest<PolicyConfiguration>('/api/settings/policies');
      setPolicy(data);
    } catch (err) {
      onNotify('error', 'Failed to load policy rules', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingPolicy(false);
    }
  }, [onNotify]);

  const loadAuditLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const params = new URLSearchParams();
      if (auditSearch.trim()) params.set('search', auditSearch.trim());
      if (auditModule !== 'ALL') params.set('module', auditModule);
      const data = await apiRequest<AuditLogRecord[]>(`/api/audit-logs?${params.toString()}`);
      setAuditLogs(data);
    } catch (err) {
      onNotify('error', 'Failed to load audit logs', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingLogs(false);
    }
  }, [auditModule, auditSearch, onNotify]);

  useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  useEffect(() => {
    if (subTab === 'audit') {
      void loadAuditLogs();
    }
  }, [subTab, loadAuditLogs]);

  const handleSaveCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCompany(true);
    try {
      const updated = await apiRequest<CompanySettings>('/api/settings/company', {
        method: 'PUT',
        body: JSON.stringify({
          companyName: companyForm.companyName,
          legalEntityName: companyForm.legalEntityName,
          registeredAddress: companyForm.registeredAddress,
          gstin: companyForm.gstin,
          tanNumber: companyForm.tanNumber,
          pfEstablishmentCode: companyForm.pfEstablishmentCode,
          brandAccentColor: companyForm.brandAccentColor,
        }),
      });
      onCompanySettingsUpdated(updated);
      onNotify(
        'success',
        'Company branding & statutory profile saved',
        `Sidebar, Login portal, Offer Letters, and Payslips now display "${updated.companyName}".`
      );
    } catch (err) {
      onNotify('error', 'Failed to update company settings', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingCompany(false);
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policy) return;
    setSavingPolicy(true);
    try {
      const updated = await apiRequest<PolicyConfiguration>('/api/settings/policies', {
        method: 'PUT',
        body: JSON.stringify({
          casualLeaveQuota: policy.casualLeaveQuota,
          sickLeaveQuota: policy.sickLeaveQuota,
          earnedLeaveQuota: policy.earnedLeaveQuota,
          epfEmployeePct: policy.epfEmployeePct,
          epfEmployerPct: policy.epfEmployerPct,
          esiEnabled: policy.esiEnabled,
          esiWageThreshold: policy.esiWageThreshold,
          esiEmployeePct: policy.esiEmployeePct,
          esiEmployerPct: policy.esiEmployerPct,
          professionalTaxEnabled: policy.professionalTaxEnabled,
          professionalTaxMonthly: policy.professionalTaxMonthly,
          holidays: policy.holidays,
        }),
      });
      setPolicy(updated);
      onNotify(
        'success',
        'Leave & Indian statutory rules saved',
        `EPF ${updated.epfEmployeePct}%/${updated.epfEmployerPct}%, ESI threshold ${formatInr(updated.esiWageThreshold)}, ${updated.holidays.length} holidays active.`
      );
    } catch (err) {
      onNotify('error', 'Failed to update policy rules', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleAddHoliday = () => {
    if (!policy) return;
    if (!newHolidayName.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(newHolidayDate)) {
      onNotify('error', 'Enter both a valid YYYY-MM-DD date and holiday name.');
      return;
    }
    const nextItem: HolidayItem = {
      id: `hol-${Date.now()}`,
      date: newHolidayDate,
      name: newHolidayName.trim(),
      type: newHolidayType,
    };
    const nextHolidays = [...policy.holidays, nextItem].sort((a, b) => a.date.localeCompare(b.date));
    setPolicy({ ...policy, holidays: nextHolidays });
    setNewHolidayName('');
  };

  const handleRemoveHoliday = (id: string) => {
    if (!policy) return;
    setPolicy({ ...policy, holidays: policy.holidays.filter((h) => h.id !== id) });
  };

  const handleExportAuditCsv = async () => {
    setExportingCsv(true);
    try {
      const qs = auditModule !== 'ALL' ? `?module=${encodeURIComponent(auditModule)}` : '';
      const res = await apiFetchRaw(`/api/audit-logs/export-csv${qs}`);
      if (!res.ok) throw new Error('Failed to export audit trail CSV');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit_logs_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onNotify('success', 'Audit trail exported', 'Security & compliance CSV downloaded.');
    } catch (err) {
      onNotify('error', 'Audit export failed', err instanceof Error ? err.message : undefined);
    } finally {
      setExportingCsv(false);
    }
  };

  const handleClearSampleData = async () => {
    if (confirmPhrase.trim() !== 'CLEAR SAMPLE DATA') return;
    setClearingData(true);
    try {
      const res = await apiRequest<{ cleared: boolean; removedEmployees: number }>(
        '/api/settings/clear-sample-data',
        {
          method: 'POST',
          body: JSON.stringify({ confirmationPhrase: confirmPhrase.trim() }),
        }
      );
      onNotify(
        'success',
        'Sample data cleared cleanly',
        `Removed ${res.removedEmployees} sample profiles. Your admin session, departments, and statutory policies remain intact for live CSV import.`
      );
      setClearModalOpen(false);
      setConfirmPhrase('');
      onDataCleared();
    } catch (err) {
      onNotify('error', 'Clear sample data failed', err instanceof Error ? err.message : undefined);
    } finally {
      setClearingData(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Sub-Tab Switcher */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        {[
          { id: 'company' as const, label: 'Company Branding & Profile', icon: Building2 },
          { id: 'policies' as const, label: 'Leave & Indian Statutory Rules', icon: Scale },
          { id: 'audit' as const, label: 'Immutable Audit Logs', icon: ShieldAlert },
        ].map((item) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubTab(item.id)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* SUB-TAB A: COMPANY BRANDING & LEGAL ENTITY */}
      {subTab === 'company' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <SectionCard
              title="Organization Branding & Indian Statutory Registration"
              subtitle="Updates sidebar branding, Login screen, Offer Letter templates, and Payslip headers globally."
            >
              <form onSubmit={handleSaveCompany} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Company Display Name
                    </label>
                    <input
                      type="text"
                      value={companyForm.companyName}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({ ...prev, companyName: e.target.value }))
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Registered Legal Entity Name
                    </label>
                    <input
                      type="text"
                      value={companyForm.legalEntityName}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({ ...prev, legalEntityName: e.target.value }))
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700">
                    Registered Office Address
                  </label>
                  <textarea
                    rows={2}
                    value={companyForm.registeredAddress}
                    onChange={(e) =>
                      setCompanyForm((prev) => ({ ...prev, registeredAddress: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                    required
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      GSTIN (15-Char)
                    </label>
                    <input
                      type="text"
                      value={companyForm.gstin}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({ ...prev, gstin: e.target.value.toUpperCase() }))
                      }
                      maxLength={15}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs uppercase text-slate-900 focus:border-blue-600 focus:outline-none"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      TAN Number (10-Char)
                    </label>
                    <input
                      type="text"
                      value={companyForm.tanNumber}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({
                          ...prev,
                          tanNumber: e.target.value.toUpperCase(),
                        }))
                      }
                      maxLength={10}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs uppercase text-slate-900 focus:border-blue-600 focus:outline-none"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      PF Establishment Code
                    </label>
                    <input
                      type="text"
                      value={companyForm.pfEstablishmentCode}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({
                          ...prev,
                          pfEstablishmentCode: e.target.value.toUpperCase(),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs uppercase text-slate-900 focus:border-blue-600 focus:outline-none"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700">
                    Brand Accent Color
                  </label>
                  <div className="mt-2 flex flex-wrap items-center gap-2.5">
                    {ACCENT_SWATCHES.map((swatch) => {
                      const selected =
                        companyForm.brandAccentColor.toLowerCase() === swatch.hex.toLowerCase();
                      return (
                        <button
                          key={swatch.hex}
                          type="button"
                          onClick={() =>
                            setCompanyForm((prev) => ({ ...prev, brandAccentColor: swatch.hex }))
                          }
                          className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                            selected
                              ? 'border-slate-900 bg-slate-100 text-slate-900'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          <span
                            className="h-3.5 w-3.5 rounded-full border border-black/10"
                            style={{ backgroundColor: swatch.hex }}
                          />
                          {swatch.label}
                        </button>
                      );
                    })}
                    <input
                      type="text"
                      value={companyForm.brandAccentColor}
                      onChange={(e) =>
                        setCompanyForm((prev) => ({ ...prev, brandAccentColor: e.target.value }))
                      }
                      maxLength={7}
                      aria-label="Custom brand hex color"
                      className="w-24 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-800"
                    />
                  </div>
                </div>

                <div className="pt-2 flex justify-end">
                  <button
                    type="submit"
                    disabled={savingCompany}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {savingCompany ? 'Saving Profile...' : 'Save Company Branding'}
                  </button>
                </div>
              </form>
            </SectionCard>
          </div>

          {/* Client Handover Utility */}
          <div className="space-y-4">
            <SectionCard
              title="Live Brand Preview"
              subtitle="Instant preview across sidebar & documents"
            >
              <div className="rounded-xl bg-slate-950 p-4 text-white">
                <div className="flex items-center gap-2.5">
                  <span
                    className="h-8 w-8 rounded-lg flex items-center justify-center font-display font-bold text-sm text-white"
                    style={{ backgroundColor: companyForm.brandAccentColor }}
                  >
                    {companyForm.companyName.slice(0, 1).toUpperCase() || 'K'}
                  </span>
                  <div className="min-w-0">
                    <p className="font-display text-sm font-bold truncate">
                      {companyForm.companyName}
                    </p>
                    <p className="text-[11px] text-slate-400 truncate">
                      {companyForm.legalEntityName}
                    </p>
                  </div>
                </div>
                <div className="mt-4 pt-3 border-t border-slate-800 text-[11px] text-slate-400 space-y-1 font-mono">
                  <p>GSTIN: {companyForm.gstin}</p>
                  <p>TAN: {companyForm.tanNumber}</p>
                  <p>EPFO: {companyForm.pfEstablishmentCode}</p>
                </div>
              </div>
            </SectionCard>

            <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-5">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="h-5 w-5 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-bold text-rose-950">Client Handover Utility</h3>
                  <p className="mt-1 text-xs text-rose-800 leading-relaxed">
                    Ready to onboard your real company? Wipe all sample employee profiles, dummy
                    payslips, assets, and test vaults while keeping your Admin account, departments,
                    statutory rules, and audit trail intact.
                  </p>
                  <button
                    type="button"
                    onClick={() => setClearModalOpen(true)}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-rose-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-800"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear Sample Data (Prepare for Live Company)
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SUB-TAB B: LEAVE POLICIES & INDIAN STATUTORY RULES */}
      {subTab === 'policies' && (
        <div className="space-y-6">
          {loadingPolicy || !policy ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
              Loading Indian statutory payroll rules and leave policies...
            </div>
          ) : (
            <form onSubmit={handleSavePolicy} className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Leave Quotas */}
                <SectionCard
                  title="Annual Leave Quotas"
                  subtitle="Applied automatically to newly onboarded and bulk-imported employees."
                >
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700">
                        Casual Leave (Days)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={60}
                        value={policy.casualLeaveQuota}
                        onChange={(e) =>
                          setPolicy({ ...policy, casualLeaveQuota: Number(e.target.value) || 0 })
                        }
                        className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700">
                        Sick Leave (Days)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={60}
                        value={policy.sickLeaveQuota}
                        onChange={(e) =>
                          setPolicy({ ...policy, sickLeaveQuota: Number(e.target.value) || 0 })
                        }
                        className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700">
                        Earned Leave (Days)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={90}
                        value={policy.earnedLeaveQuota}
                        onChange={(e) =>
                          setPolicy({ ...policy, earnedLeaveQuota: Number(e.target.value) || 0 })
                        }
                        className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900"
                      />
                    </div>
                  </div>
                </SectionCard>

                {/* Indian Statutory Payroll Rules */}
                <SectionCard
                  title="Indian Statutory Payroll Rules (EPF, ESI & Professional Tax)"
                  subtitle="Standard Indian statutory compliance defaults for payroll calculations."
                >
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-slate-700">
                          EPF Employee Contribution (%)
                        </label>
                        <input
                          type="number"
                          step="0.5"
                          min={0}
                          max={25}
                          value={policy.epfEmployeePct}
                          onChange={(e) =>
                            setPolicy({ ...policy, epfEmployeePct: Number(e.target.value) || 0 })
                          }
                          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-700">
                          EPF Employer Contribution (%)
                        </label>
                        <input
                          type="number"
                          step="0.5"
                          min={0}
                          max={25}
                          value={policy.epfEmployerPct}
                          onChange={(e) =>
                            setPolicy({ ...policy, epfEmployerPct: Number(e.target.value) || 0 })
                          }
                          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3">
                      <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-800 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={policy.esiEnabled}
                          onChange={(e) => setPolicy({ ...policy, esiEnabled: e.target.checked })}
                          className="h-4 w-4 rounded border-slate-300 text-blue-700"
                        />
                        ESI Applicability Enabled (0.75% Emp / 3.25% Empr)
                      </label>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-500">Wage Ceiling (₹):</span>
                        <input
                          type="number"
                          min={0}
                          value={policy.esiWageThreshold}
                          onChange={(e) =>
                            setPolicy({ ...policy, esiWageThreshold: Number(e.target.value) || 0 })
                          }
                          disabled={!policy.esiEnabled}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono disabled:opacity-50"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3">
                      <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-800 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={policy.professionalTaxEnabled}
                          onChange={(e) =>
                            setPolicy({ ...policy, professionalTaxEnabled: e.target.checked })
                          }
                          className="h-4 w-4 rounded border-slate-300 text-blue-700"
                        />
                        Professional Tax (PT) Monthly Deduction
                      </label>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-500">Monthly (₹):</span>
                        <input
                          type="number"
                          min={0}
                          value={policy.professionalTaxMonthly}
                          onChange={(e) =>
                            setPolicy({
                              ...policy,
                              professionalTaxMonthly: Number(e.target.value) || 0,
                            })
                          }
                          disabled={!policy.professionalTaxEnabled}
                          className="w-28 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono disabled:opacity-50"
                        />
                      </div>
                    </div>
                  </div>
                </SectionCard>
              </div>

              {/* Company Holiday Calendar Manager */}
              <SectionCard
                title="Company Holiday Calendar"
                subtitle="Manage Gazetted National, Festival, and Regional holidays for the active financial year."
              >
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700">Date</label>
                      <input
                        type="date"
                        value={newHolidayDate}
                        onChange={(e) => setNewHolidayDate(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-700">
                        Holiday Name
                      </label>
                      <input
                        type="text"
                        placeholder="e.g., Makar Sankranti / Republic Day"
                        value={newHolidayName}
                        onChange={(e) => setNewHolidayName(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div className="flex gap-2">
                      <select
                        value={newHolidayType}
                        onChange={(e) =>
                          setNewHolidayType(e.target.value as HolidayItem['type'])
                        }
                        className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-800"
                      >
                        <option value="NATIONAL">National</option>
                        <option value="FESTIVAL">Festival</option>
                        <option value="REGIONAL">Regional</option>
                        <option value="COMPANY">Company</option>
                      </select>
                      <button
                        type="button"
                        onClick={handleAddHoliday}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 shrink-0"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {policy.holidays.map((hol) => (
                      <div
                        key={hol.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Calendar className="h-4 w-4 text-blue-700 shrink-0" />
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-slate-900 truncate">
                              {hol.name}
                            </p>
                            <p className="text-[11px] font-mono text-slate-500">
                              {hol.date} · {formatEnumLabel(hol.type)}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveHoliday(hol.id)}
                          aria-label={`Remove ${hol.name}`}
                          className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </SectionCard>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingPolicy}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-5 py-2.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  {savingPolicy ? 'Saving Policy Rules...' : 'Save Leave & Statutory Policies'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* SUB-TAB C: IMMUTABLE AUDIT LOGS */}
      {subTab === 'audit' && (
        <SectionCard
          title="Immutable Security & Compliance Audit Trail"
          subtitle="Append-only ledger recording every authentication event, payroll disbursement, vault unlock, and policy change."
          action={
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadAuditLogs()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </button>
              <button
                type="button"
                disabled={exportingCsv}
                onClick={handleExportAuditCsv}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
              >
                <Download className="h-3.5 w-3.5" />
                {exportingCsv ? 'Exporting...' : 'Export Audit CSV'}
              </button>
            </div>
          }
        >
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              <input
                type="text"
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                placeholder="Search actor, action, target entity, summary, or IP..."
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <select
              value={auditModule}
              onChange={(e) => setAuditModule(e.target.value)}
              aria-label="Filter audit logs by module"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700"
            >
              {AUDIT_MODULES.map((mod) => (
                <option key={mod} value={mod}>
                  {mod === 'ALL' ? 'All Modules' : formatEnumLabel(mod)}
                </option>
              ))}
            </select>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="min-w-full divide-y divide-slate-200 text-xs">
              <thead className="bg-slate-50">
                <tr className="text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="px-3.5 py-2.5">Timestamp (UTC)</th>
                  <th className="px-3.5 py-2.5">Actor</th>
                  <th className="px-3.5 py-2.5">Module / Action</th>
                  <th className="px-3.5 py-2.5">Target Entity</th>
                  <th className="px-3.5 py-2.5">Change Summary</th>
                  <th className="px-3.5 py-2.5">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {loadingLogs ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      Loading immutable audit records...
                    </td>
                  </tr>
                ) : auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      No audit events match the selected filter.
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="px-3.5 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {log.createdAt.replace('T', ' ').slice(0, 19)}
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <p className="font-semibold text-slate-900">{log.actorName}</p>
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {formatEnumLabel(log.actorRole)}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <span className="inline-block rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                          {log.module}
                        </span>
                        <p className="mt-1 font-mono text-[11px] text-blue-700 font-medium">
                          {log.actionType}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-slate-800 whitespace-nowrap">
                        {log.targetEntity}
                      </td>
                      <td className="px-3.5 py-2.5 text-slate-600 max-w-md">
                        {log.changeSummary}
                      </td>
                      <td className="px-3.5 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {log.ipAddress}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      {/* Clear Sample Data Confirmation Modal */}
      {clearModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm clear sample data"
          onClick={() => setClearModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-white border border-rose-200 shadow-2xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="h-10 w-10 rounded-full bg-rose-100 text-rose-700 flex items-center justify-center shrink-0">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Clear All Sample Data?
                </h3>
                <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                  This permanently removes all sample employee records, payslips, leave requests,
                  assets, offers, and documents so you can import your live company workforce. Your
                  admin account, departments, statutory rules, and audit logs will be preserved.
                </p>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700">
                Type <span className="font-mono text-rose-700">CLEAR SAMPLE DATA</span> to confirm:
              </label>
              <input
                type="text"
                value={confirmPhrase}
                onChange={(e) => setConfirmPhrase(e.target.value)}
                placeholder="CLEAR SAMPLE DATA"
                className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-rose-500 focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setClearModalOpen(false);
                  setConfirmPhrase('');
                }}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={clearingData || confirmPhrase.trim() !== 'CLEAR SAMPLE DATA'}
                onClick={handleClearSampleData}
                className="rounded-lg bg-rose-700 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
              >
                {clearingData ? 'Clearing...' : 'Confirm Wipe Sample Data'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

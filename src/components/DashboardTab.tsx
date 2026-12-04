import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  AreaChart,
  Area,
  Legend,
} from 'recharts';
import { Check, XCircle, FileText, ArrowUpRight } from 'lucide-react';
import { apiRequest, formatEnumLabel } from '../lib/api';
import type { AuthUser, DashboardData, NavTabId } from '../types/hris';
import { EmptyState, StatusBadge, TableSkeleton } from './ui';

interface DashboardTabProps {
  currentUser: AuthUser;
  refreshSignal: number;
  onNotify: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
  onNavigate: (tab: NavTabId) => void;
}

export function DashboardTab({
  currentUser,
  refreshSignal,
  onNotify,
  onNavigate,
}: DashboardTabProps) {
  const isHrAdmin = currentUser.role === 'SUPER_ADMIN' || currentUser.role === 'HR_MANAGER';
  const canViewDirectory = isHrAdmin || currentUser.role === 'REPORTING_MANAGER';
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyDocId, setBusyDocId] = useState<number | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await apiRequest<DashboardData>('/api/dashboard');
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load analytics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard, refreshSignal]);

  const handleQuickVerify = async (docId: number, status: 'VERIFIED' | 'REJECTED', docName: string) => {
    setBusyDocId(docId);
    try {
      await apiRequest(`/api/documents/${docId}/verify`, {
        method: 'PATCH',
        body: JSON.stringify({
          verificationStatus: status,
          remarks: status === 'VERIFIED' ? 'Verified from HR Dashboard' : 'Rejected — re-upload required',
        }),
      });
      onNotify(
        'success',
        status === 'VERIFIED' ? 'Document verified' : 'Document rejected',
        `${docName} marked as ${formatEnumLabel(status)}.`
      );
      await loadDashboard();
    } catch (err) {
      onNotify('error', 'Verification failed', err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setBusyDocId(null);
    }
  };

  if (error) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-6 text-sm text-red-700">
        <p className="font-semibold">Failed to load dashboard metrics</p>
        <p className="mt-1">{error}</p>
        <button
          type="button"
          onClick={() => void loadDashboard()}
          className="mt-3 rounded-lg bg-red-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-red-800"
        >
          Retry
        </button>
      </div>
    );
  }

  const kpis = data?.kpis;

  return (
    <div className="space-y-6">
      {/* KPI Summary Strip */}
      <section aria-label="Workforce key performance indicators">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Total Active Employees</p>
            <div className="mt-2 flex items-baseline justify-between">
              <p
                data-testid="kpi-active-count"
                className="font-mono text-3xl font-semibold tracking-tight text-slate-900 tabular-nums"
              >
                {loading || !kpis ? '—' : kpis.totalActive}
              </p>
              {kpis && kpis.totalOnNotice > 0 && (
                <span className="text-xs text-amber-700 font-medium tabular-nums">
                  {kpis.totalOnNotice} on notice
                </span>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-500">Status active across all departments</p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Separated / Exited Employees</p>
            <div className="mt-2 flex items-baseline justify-between">
              <p
                data-testid="kpi-exited-count"
                className="font-mono text-3xl font-semibold tracking-tight text-slate-900 tabular-nums"
              >
                {loading || !kpis ? '—' : kpis.totalExited}
              </p>
              {isHrAdmin && (
                <button
                  type="button"
                  onClick={() => onNavigate('offboarding')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                >
                  Exits
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-500">Completed offboarding & asset revocation</p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Total Registered Profiles</p>
            <div className="mt-2 flex items-baseline justify-between">
              <p
                data-testid="kpi-total-count"
                className="font-mono text-3xl font-semibold tracking-tight text-slate-900 tabular-nums"
              >
                {loading || !kpis ? '—' : kpis.totalRegistered}
              </p>
              {canViewDirectory && (
                <button
                  type="button"
                  onClick={() => onNavigate('employees')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                >
                  Directory
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-500">Cumulative employee records in HRIS</p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Pending Document Verifications</p>
            <div className="mt-2 flex items-baseline justify-between">
              <p
                data-testid="kpi-pending-docs-count"
                className={`font-mono text-3xl font-semibold tracking-tight tabular-nums ${
                  kpis && kpis.pendingDocuments > 0 ? 'text-amber-700' : 'text-emerald-700'
                }`}
              >
                {loading || !kpis ? '—' : kpis.pendingDocuments}
              </p>
              {kpis && (
                <span className="text-xs text-slate-500 tabular-nums">
                  {kpis.verifiedDocuments} verified
                </span>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-500">Onboarding compliance items awaiting review</p>
          </div>
        </div>
      </section>

      {/* Analytical Visualizations */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2" aria-label="Workforce analytics charts">
        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Department Headcount Distribution</h2>
              <p className="text-xs text-slate-500">Active, on-notice, and exited headcount grouped by department</p>
            </div>
          </div>
          <div className="h-64 w-full">
            {loading || !data ? (
              <div className="h-full w-full animate-pulse rounded bg-slate-100" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data.departmentDistribution}
                  margin={{ top: 8, right: 12, left: -16, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis
                    dataKey="code"
                    tick={{ fontSize: 12, fill: '#475569' }}
                    axisLine={{ stroke: '#cbd5e1' }}
                    tickLine={false}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fontSize: 12, fill: '#475569' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#ffffff',
                      borderColor: '#e2e8f0',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '8px' }} />
                  <Bar dataKey="active" name="Active" stackId="a" fill="#1d4ed8" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="onNotice" name="On Notice" stackId="a" fill="#d97706" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="exited" name="Exited" stackId="a" fill="#94a3b8" radius={[0, 0, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Monthly Hiring & Attrition Trend</h2>
              <p className="text-xs text-slate-500">2026 monthly onboarding additions versus finalized separations</p>
            </div>
          </div>
          <div className="h-64 w-full">
            {loading || !data ? (
              <div className="h-full w-full animate-pulse rounded bg-slate-100" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={data.monthlyTrends}
                  margin={{ top: 8, right: 12, left: -16, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis
                    dataKey="month"
                    tick={{ fontSize: 12, fill: '#475569' }}
                    axisLine={{ stroke: '#cbd5e1' }}
                    tickLine={false}
                  />
                  <YAxis
                    allowDecimals={false}
                    domain={[0, (dataMax: number) => Math.max(2, dataMax + 1)]}
                    tick={{ fontSize: 12, fill: '#475569' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#ffffff',
                      borderColor: '#e2e8f0',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '8px' }} />
                  <Area
                    type="monotone"
                    dataKey="hired"
                    name="Hires"
                    stroke="#1d4ed8"
                    fill="#dbeafe"
                    strokeWidth={2}
                  />
                  <Area
                    type="monotone"
                    dataKey="exited"
                    name="Attritions"
                    stroke="#dc2626"
                    fill="#fee2e2"
                    strokeWidth={2}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </section>

      {/* Actionable Pending Document Verifications Quick-Action Table */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Pending Document Verifications</h2>
            <p className="text-xs text-slate-500">
              Review and approve employee onboarding documents directly from the queue
            </p>
          </div>
          <span className="font-mono text-xs font-medium text-slate-600 tabular-nums">
            {data?.pendingVerifications.length ?? 0} pending
          </span>
        </div>

        {loading || !data ? (
          <TableSkeleton rows={4} cols={5} />
        ) : data.pendingVerifications.length === 0 ? (
          <EmptyState
            title="All compliance documents are verified"
            description="No employee documents are currently waiting for HR verification."
            actionLabel="Manage Employee Directory"
            onAction={() => onNavigate('employees')}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <tr>
                  <th className="px-5 py-3">Employee</th>
                  <th className="px-5 py-3">Document Type</th>
                  <th className="px-5 py-3">Document Name</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3 text-right">Quick Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.pendingVerifications.map((doc) => (
                  <tr key={doc.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="px-5 py-3.5">
                      <div className="font-medium text-slate-900">{doc.employeeName}</div>
                      <div className="text-xs text-slate-500">
                        <span className="font-mono">{doc.employeeCode}</span> · {doc.departmentName}
                      </div>
                    </td>
                    <td className="px-5 py-3.5 text-slate-700 whitespace-nowrap">
                      {formatEnumLabel(doc.docType)}
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="inline-flex items-center gap-1.5 text-slate-800">
                        <FileText className="h-4 w-4 text-slate-400 shrink-0" />
                        <span className="truncate max-w-xs">{doc.documentName}</span>
                      </div>
                      {doc.remarks && (
                        <p className="mt-0.5 text-xs text-slate-500 truncate max-w-xs">{doc.remarks}</p>
                      )}
                    </td>
                    <td className="px-5 py-3.5">
                      <StatusBadge status={doc.verificationStatus} />
                    </td>
                    <td className="px-5 py-3.5 text-right">
                      {isHrAdmin ? (
                        <div className="inline-flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={busyDocId === doc.id}
                            onClick={() => void handleQuickVerify(doc.id, 'VERIFIED', doc.documentName)}
                            aria-label={`Verify ${doc.documentName} for ${doc.employeeName}`}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                          >
                            <Check className="h-3.5 w-3.5" />
                            Verify
                          </button>
                          <button
                            type="button"
                            disabled={busyDocId === doc.id}
                            onClick={() => void handleQuickVerify(doc.id, 'REJECTED', doc.documentName)}
                            aria-label={`Reject ${doc.documentName} for ${doc.employeeName}`}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-red-50 hover:text-red-700 hover:border-red-200 disabled:opacity-50 transition-colors whitespace-nowrap"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Reject
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">Awaiting HR</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

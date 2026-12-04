import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  LayoutDashboard,
  Users,
  CalendarClock,
  Wallet,
  Laptop,
  TrendingUp,
  UserMinus,
  Network,
  FolderLock,
  Settings,
  LogOut,
  Menu,
  X,
  Plus,
  ShieldCheck,
} from 'lucide-react';
import { apiRequest, formatEnumLabel, setAuthToken, setUnauthorizedHandler } from './lib/api';
import type {
  AuthRole,
  AuthUser,
  CompanySettings,
  Department,
  EmployeeSummary,
  NavTabId,
  ToastMessage,
} from './types/hris';
import { ToastContainer } from './components/ui';
import { LoginScreen } from './components/LoginScreen';
import { DashboardTab } from './components/DashboardTab';
import { EmployeesTab } from './components/EmployeesTab';
import { AttendanceLeaveTab } from './components/AttendanceLeaveTab';
import { PayrollTab } from './components/PayrollTab';
import { AssetsRbacTab } from './components/AssetsRbacTab';
import { PerformanceTab } from './components/PerformanceTab';
import { OffboardingTab } from './components/OffboardingTab';
import { LeadershipTab } from './components/LeadershipTab';
import { DocumentVaultTab } from './components/DocumentVaultTab';
import { SettingsGovernanceTab } from './components/SettingsGovernanceTab';

interface NavItem {
  id: NavTabId;
  label: string;
  breadcrumb: string;
  primaryCtaLabel?: string;
  icon: React.ComponentType<{ className?: string }>;
}

const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  id: 1,
  companyName: 'Kestrel HR',
  legalEntityName: 'Kestrel Technologies India Pvt. Ltd.',
  registeredAddress: 'Level 9, Prestige Tech Park, Outer Ring Road, Bengaluru, KA 560103',
  gstin: '29AABCK4821M1Z5',
  tanNumber: 'BLRK19482F',
  pfEstablishmentCode: 'BGBNG0048291000',
  brandAccentColor: '#1d4ed8',
  updatedAt: new Date().toISOString(),
};

function getNavItemsForRole(role: AuthRole): NavItem[] {
  if (role === 'SUPER_ADMIN' || role === 'HR_MANAGER') {
    return [
      {
        id: 'dashboard',
        label: 'Dashboard',
        breadcrumb: 'Analytics & KPIs',
        primaryCtaLabel: 'Add Employee',
        icon: LayoutDashboard,
      },
      {
        id: 'employees',
        label: 'Employees',
        breadcrumb: 'Registration, Bulk CSV & Offers',
        primaryCtaLabel: 'Add Employee',
        icon: Users,
      },
      {
        id: 'attendance',
        label: 'Attendance & Leave',
        breadcrumb: 'Daily Logs & Leave Engine',
        primaryCtaLabel: 'Log Entry',
        icon: CalendarClock,
      },
      {
        id: 'payroll',
        label: 'Payroll',
        breadcrumb: 'Compensation, Disbursements & Payslips',
        primaryCtaLabel: 'Configure Salary',
        icon: Wallet,
      },
      {
        id: 'assets',
        label: 'Assets & IT Access',
        breadcrumb: 'Inventory, Licenses & RBAC',
        primaryCtaLabel: 'Add Asset',
        icon: Laptop,
      },
      {
        id: 'performance',
        label: 'Performance',
        breadcrumb: 'Appraisals & KPIs',
        primaryCtaLabel: 'New Appraisal',
        icon: TrendingUp,
      },
      {
        id: 'offboarding',
        label: 'Offboarding',
        breadcrumb: 'Exit & Clearances',
        primaryCtaLabel: 'Initiate Exit',
        icon: UserMinus,
      },
      {
        id: 'leadership',
        label: 'Leadership & Org',
        breadcrumb: 'Reporting Hierarchy & Reviewers',
        icon: Network,
      },
      {
        id: 'vault',
        label: 'Document Vault',
        breadcrumb: 'DOB-Encrypted Employee Records',
        icon: FolderLock,
      },
      {
        id: 'settings',
        label: 'Settings & Governance',
        breadcrumb: 'Branding, Statutory Rules & Audit Logs',
        icon: Settings,
      },
    ];
  }

  if (role === 'REPORTING_MANAGER') {
    return [
      {
        id: 'dashboard',
        label: 'Team Dashboard',
        breadcrumb: 'Department & Team Analytics',
        icon: LayoutDashboard,
      },
      {
        id: 'employees',
        label: 'Employees',
        breadcrumb: 'Read-Only Directory',
        icon: Users,
      },
      {
        id: 'attendance',
        label: 'Attendance & Leave',
        breadcrumb: 'Direct-Report Approvals & Logs',
        primaryCtaLabel: 'Log Entry',
        icon: CalendarClock,
      },
      {
        id: 'performance',
        label: 'Performance',
        breadcrumb: 'Assigned Reviewee Appraisals',
        primaryCtaLabel: 'New Appraisal',
        icon: TrendingUp,
      },
      {
        id: 'leadership',
        label: 'Leadership & Org',
        breadcrumb: 'Reporting Hierarchy (Read-Only)',
        icon: Network,
      },
    ];
  }

  // EMPLOYEE Self-Service Portal
  return [
    {
      id: 'dashboard',
      label: 'My Dashboard',
      breadcrumb: 'Personal Overview',
      icon: LayoutDashboard,
    },
    {
      id: 'attendance',
      label: 'My Attendance & Leave',
      breadcrumb: 'Self-Service Logs & Leave Requests',
      primaryCtaLabel: 'Log Entry',
      icon: CalendarClock,
    },
    {
      id: 'payroll',
      label: 'My Payslips',
      breadcrumb: 'Salary Statements & YTD Tax Summary',
      icon: Wallet,
    },
    {
      id: 'assets',
      label: 'My Assets',
      breadcrumb: 'Assigned Hardware & Licenses',
      icon: Laptop,
    },
    {
      id: 'performance',
      label: 'My Performance',
      breadcrumb: 'Appraisals & KPI History',
      icon: TrendingUp,
    },
    {
      id: 'vault',
      label: 'My Document Vault',
      breadcrumb: 'Personal DOB-Protected Records',
      icon: FolderLock,
    },
  ];
}

function formatRoleBadge(role: AuthRole): string {
  if (role === 'SUPER_ADMIN') return 'Super Admin';
  if (role === 'HR_MANAGER') return 'HR Manager';
  if (role === 'REPORTING_MANAGER') return 'Reporting Manager';
  return 'Employee';
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [companySettings, setCompanySettings] = useState<CompanySettings>(DEFAULT_COMPANY_SETTINGS);
  const [activeTab, setActiveTab] = useState<NavTabId>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [allEmployees, setAllEmployees] = useState<EmployeeSummary[]>([]);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [actionSignals, setActionSignals] = useState<Record<NavTabId, number>>({
    dashboard: 0,
    employees: 0,
    attendance: 0,
    payroll: 0,
    assets: 0,
    performance: 0,
    offboarding: 0,
    leadership: 0,
    vault: 0,
    settings: 0,
  });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const notify = useCallback(
    (type: ToastMessage['type'], title: string, description?: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-1), { id, type, title, description }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3500);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Load public company branding on mount for Login screen
  const loadPublicBranding = useCallback(async () => {
    try {
      const pub = await apiRequest<{
        companyName: string;
        legalEntityName: string;
        registeredAddress?: string;
        gstin?: string;
        pfEstablishmentCode?: string;
        brandAccentColor: string;
      }>('/api/settings/public');
      setCompanySettings((prev) => ({
        ...prev,
        companyName: pub.companyName || prev.companyName,
        legalEntityName: pub.legalEntityName || prev.legalEntityName,
        registeredAddress: pub.registeredAddress || prev.registeredAddress,
        gstin: pub.gstin || prev.gstin,
        pfEstablishmentCode: pub.pfEstablishmentCode || prev.pfEstablishmentCode,
        brandAccentColor: pub.brandAccentColor || prev.brandAccentColor,
      }));
    } catch {
      // Keep default branding if offline/booting
    }
  }, []);

  useEffect(() => {
    void loadPublicBranding();
  }, [loadPublicBranding]);

  // Sync browser path (/login vs /)
  useEffect(() => {
    if (!currentUser) {
      if (window.location.pathname !== '/login') {
        window.history.replaceState(null, '', '/login');
      }
    } else if (window.location.pathname === '/login') {
      window.history.replaceState(null, '', '/');
    }
  }, [currentUser]);

  // Global 401 handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthToken(null);
      setCurrentUser(null);
      setActiveTab('dashboard');
      notify('info', 'Session expired', 'Please sign in again to continue.');
    });
    return () => setUnauthorizedHandler(null);
  }, [notify]);

  // Keep browser document title aligned with dynamic Company Name
  useEffect(() => {
    document.title = `${companySettings.companyName} — Enterprise HRIS`;
  }, [companySettings.companyName]);

  const navItems = useMemo(
    () => (currentUser ? getNavItemsForRole(currentUser.role) : []),
    [currentUser]
  );

  // Enforce frontend route guard whenever role or tab changes
  useEffect(() => {
    if (!currentUser || navItems.length === 0) return;
    if (!navItems.some((item) => item.id === activeTab)) {
      setActiveTab(navItems[0].id);
    }
  }, [currentUser, navItems, activeTab]);

  const loadAuthenticatedContext = useCallback(
    async (user: AuthUser) => {
      try {
        const isHrAdmin = user.role === 'SUPER_ADMIN' || user.role === 'HR_MANAGER';
        const [depts, emps, settingsResult] = await Promise.all([
          apiRequest<Department[]>('/api/departments'),
          apiRequest<EmployeeSummary[]>('/api/employees/all'),
          isHrAdmin
            ? apiRequest<CompanySettings>('/api/settings/company')
            : apiRequest<{
                companyName: string;
                legalEntityName: string;
                registeredAddress?: string;
                gstin?: string;
                pfEstablishmentCode?: string;
                brandAccentColor: string;
                logoUrl?: string | null;
              }>('/api/settings/public'),
        ]);
        setDepartments(depts);
        setAllEmployees(emps);
        setCompanySettings((prev) => ({
          ...prev,
          ...settingsResult,
        }));
      } catch (err) {
        notify(
          'error',
          'Failed to initialize workspace lookups',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [notify]
  );

  useEffect(() => {
    if (currentUser) {
      void loadAuthenticatedContext(currentUser);
    }
  }, [currentUser, loadAuthenticatedContext, refreshSignal]);

  const handleAuthenticated = useCallback(
    ({ token, user }: { token: string; user: AuthUser }) => {
      setToasts([]);
      setAuthToken(token);
      setCurrentUser(user);
      setActiveTab('dashboard');
      notify(
        'success',
        `Welcome back, ${user.displayName}`,
        `Signed in with ${formatEnumLabel(user.role)} permissions.`
      );
    },
    [notify]
  );

  const handleSignOut = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore logout network error; clear client session regardless
    } finally {
      setToasts([]);
      setAuthToken(null);
      setCurrentUser(null);
      setDepartments([]);
      setAllEmployees([]);
      setActiveTab('dashboard');
      setMobileNavOpen(false);
      void loadPublicBranding();
      notify('info', 'Signed out', 'Your authenticated session has been closed.');
    }
  };

  const handleGlobalDataChanged = useCallback(() => {
    setRefreshSignal((n) => n + 1);
  }, []);

  if (!currentUser) {
    return (
      <>
        <LoginScreen
          branding={{
            companyName: companySettings.companyName,
            legalEntityName: companySettings.legalEntityName,
            brandAccentColor: companySettings.brandAccentColor,
          }}
          onAuthenticated={handleAuthenticated}
        />
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </>
    );
  }

  const isHrAdmin = currentUser.role === 'SUPER_ADMIN' || currentUser.role === 'HR_MANAGER';
  const currentNav = navItems.find((item) => item.id === activeTab) ?? navItems[0];
  const accentColor = companySettings.brandAccentColor || '#1d4ed8';

  const handleHeaderPrimaryAction = () => {
    if (activeTab === 'dashboard' && isHrAdmin) {
      setActiveTab('employees');
      setActionSignals((prev) => ({ ...prev, employees: prev.employees + 1 }));
      return;
    }
    setActionSignals((prev) => ({ ...prev, [activeTab]: prev[activeTab] + 1 }));
  };

  const handleGuardedNavigate = (tab: NavTabId) => {
    if (navItems.some((item) => item.id === tab)) {
      setActiveTab(tab);
    }
  };

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      {/* Desktop Persistent Left Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 bg-slate-950 text-slate-200 border-r border-slate-800">
        <div className="flex h-16 items-center gap-2.5 px-5 border-b border-slate-800/80">
          <span
            className="flex h-8 w-8 items-center justify-center rounded-lg text-white shrink-0"
            style={{ backgroundColor: accentColor }}
          >
            <ShieldCheck className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <span
              data-testid="sidebar-company-name"
              className="block font-display text-base font-bold tracking-tight text-white truncate"
            >
              {companySettings.companyName}
            </span>
            <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
              Enterprise HRIS
            </span>
          </div>
        </div>

        <nav aria-label="HRIS modules" className="flex-1 space-y-1 px-3 py-4 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`nav-${item.id}`}
                onClick={() => setActiveTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                style={isActive ? { backgroundColor: accentColor } : undefined}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'text-white'
                    : 'text-slate-300 hover:bg-slate-900 hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-800/80 px-4 py-3.5 text-xs text-slate-400 space-y-2.5">
          <div className="min-w-0">
            <p className="font-semibold text-slate-100 truncate">{currentUser.displayName}</p>
            <p className="mt-0.5 text-[11px] text-slate-400 truncate">
              {currentUser.designation ?? formatRoleBadge(currentUser.role)}
            </p>
            <span className="mt-1.5 inline-block rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-300">
              {formatRoleBadge(currentUser.role)}
            </span>
          </div>
          <button
            type="button"
            data-testid="sidebar-sign-out"
            onClick={() => void handleSignOut()}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden bg-slate-950/50"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation"
          onClick={() => setMobileNavOpen(false)}
        >
          <div
            className="flex w-64 flex-col bg-slate-950 text-slate-200 h-full"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex h-16 items-center justify-between px-5 border-b border-slate-800">
              <span className="font-display text-lg font-bold text-white truncate">
                {companySettings.companyName}
              </span>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setMobileNavOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 px-3 py-4 overflow-y-auto">
              {navItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    style={isActive ? { backgroundColor: accentColor } : undefined}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      isActive
                        ? 'text-white'
                        : 'text-slate-300 hover:bg-slate-900 hover:text-white'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-800 px-4 py-3">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out ({currentUser.displayName})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex flex-1 flex-col lg:pl-64 min-w-0">
        {/* Clean Contextual Top Bar */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="font-semibold text-slate-900 whitespace-nowrap">
                {currentNav.label}
              </span>
              <span aria-hidden="true" className="text-slate-300 hidden sm:inline">
                /
              </span>
              <span className="text-slate-500 truncate hidden sm:inline">
                {currentNav.breadcrumb}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {currentNav.primaryCtaLabel && (
              <button
                type="button"
                onClick={handleHeaderPrimaryAction}
                style={{ backgroundColor: accentColor }}
                className="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium text-white hover:opacity-95 transition-opacity whitespace-nowrap shrink-0"
              >
                <Plus className="h-4 w-4" />
                {currentNav.primaryCtaLabel}
              </button>
            )}
          </div>
        </header>

        {/* Active Module Viewport */}
        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 max-w-[1440px] w-full mx-auto">
          {activeTab === 'dashboard' && (
            <DashboardTab
              currentUser={currentUser}
              refreshSignal={refreshSignal}
              onNotify={notify}
              onNavigate={handleGuardedNavigate}
            />
          )}

          {activeTab === 'employees' && (isHrAdmin || currentUser.role === 'REPORTING_MANAGER') && (
            <EmployeesTab
              currentUser={currentUser}
              companySettings={companySettings}
              departments={departments}
              allEmployees={allEmployees}
              openAddSignal={actionSignals.employees}
              onDataChanged={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}

          {activeTab === 'attendance' && (
            <AttendanceLeaveTab
              currentUser={currentUser}
              allEmployees={allEmployees}
              openActionSignal={actionSignals.attendance}
              onNotify={notify}
            />
          )}

          {activeTab === 'payroll' && (isHrAdmin || currentUser.role === 'EMPLOYEE') && (
            <PayrollTab
              currentUser={currentUser}
              companySettings={companySettings}
              allEmployees={allEmployees}
              openActionSignal={actionSignals.payroll}
              onNotify={notify}
            />
          )}

          {activeTab === 'assets' && (isHrAdmin || currentUser.role === 'EMPLOYEE') && (
            <AssetsRbacTab
              currentUser={currentUser}
              allEmployees={allEmployees}
              openActionSignal={actionSignals.assets}
              onDataChanged={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}

          {activeTab === 'performance' && (
            <PerformanceTab
              currentUser={currentUser}
              allEmployees={allEmployees}
              openActionSignal={actionSignals.performance}
              onNotify={notify}
            />
          )}

          {activeTab === 'offboarding' && isHrAdmin && (
            <OffboardingTab
              allEmployees={allEmployees}
              openActionSignal={actionSignals.offboarding}
              onDataChanged={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}

          {activeTab === 'leadership' && (isHrAdmin || currentUser.role === 'REPORTING_MANAGER') && (
            <LeadershipTab
              currentUser={currentUser}
              departments={departments}
              refreshSignal={refreshSignal}
              onDataChanged={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}

          {activeTab === 'vault' && (isHrAdmin || currentUser.role === 'EMPLOYEE') && (
            <DocumentVaultTab
              currentUser={currentUser}
              refreshSignal={refreshSignal}
              onDataChanged={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}

          {activeTab === 'settings' && isHrAdmin && (
            <SettingsGovernanceTab
              companySettings={companySettings}
              onCompanySettingsUpdated={(updated) => setCompanySettings(updated)}
              onDataCleared={handleGlobalDataChanged}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

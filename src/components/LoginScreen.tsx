import React, { useState } from 'react';
import {
  ShieldCheck,
  Mail,
  Lock,
  Eye,
  EyeOff,
  ArrowRight,
  UserCog,
  Users,
  UserCheck,
  AlertCircle,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type { AuthRole, AuthUser } from '../types/hris';

interface PublicBranding {
  companyName: string;
  legalEntityName: string;
  brandAccentColor: string;
}

interface LoginScreenProps {
  branding: PublicBranding;
  onAuthenticated: (payload: { token: string; user: AuthUser }) => void;
}

const DEMO_ROLES: Array<{
  role: AuthRole;
  label: string;
  persona: string;
  scope: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  {
    role: 'SUPER_ADMIN',
    label: 'Login as HR Director',
    persona: 'Marcus Vance',
    scope: 'Full 10-module admin, Payroll, Vault & Settings',
    icon: UserCog,
  },
  {
    role: 'REPORTING_MANAGER',
    label: 'Login as Engineering Manager',
    persona: 'Elena Rostova',
    scope: 'Team Dashboard, Direct-Report Leaves & Reviews',
    icon: Users,
  },
  {
    role: 'EMPLOYEE',
    label: 'Login as Regular Employee',
    persona: 'Priya Nair',
    scope: 'Self-Service Payslips, Attendance & Own Vault',
    icon: UserCheck,
  },
];

export const LoginScreen: React.FC<LoginScreenProps> = ({ branding, onAuthenticated }) => {
  const [email, setEmail] = useState('marcus.vance@kestrelhr.io');
  const [password, setPassword] = useState('Kestrel@2026');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [demoLoadingRole, setDemoLoadingRole] = useState<AuthRole | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('Enter a valid corporate email address.');
      return;
    }
    if (password.length < 4) {
      setError('Enter your account password.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{ token: string; user: AuthUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: trimmedEmail, password }),
      });
      onAuthenticated(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in. Check your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoLogin = async (role: AuthRole) => {
    setError(null);
    setDemoLoadingRole(role);
    try {
      const res = await apiRequest<{ token: string; user: AuthUser }>('/api/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      onAuthenticated(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start demo session.');
    } finally {
      setDemoLoadingRole(null);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col lg:flex-row">
      {/* Left Brand Panel */}
      <div className="lg:w-[44%] bg-slate-950 text-slate-100 p-8 sm:p-12 flex flex-col justify-between border-b lg:border-b-0 lg:border-r border-slate-800">
        <div>
          <div className="inline-flex items-center gap-2.5">
            <div
              className="h-9 w-9 rounded-lg flex items-center justify-center text-white font-display font-bold text-base shadow-sm"
              style={{ backgroundColor: branding.brandAccentColor || '#1d4ed8' }}
            >
              {branding.companyName.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <span className="font-display text-lg font-bold tracking-tight text-white block leading-tight">
                {branding.companyName}
              </span>
              <span className="text-xs text-slate-400 block">Enterprise HRIS & Payroll</span>
            </div>
          </div>

          <div className="mt-12 max-w-md">
            <p className="text-xs font-semibold uppercase tracking-widest text-blue-400">
              Role-Based Workforce Portal
            </p>
            <h1 className="mt-3 font-display text-3xl sm:text-4xl font-bold tracking-tight text-white leading-tight">
              People operations, Indian statutory payroll, and encrypted records in one system.
            </h1>
            <p className="mt-4 text-sm text-slate-400 leading-relaxed">
              Sign in with your organization account to access role-scoped modules, AES-256 protected
              banking and tax records, DOB-locked document vaults, and immutable compliance audit trails.
            </p>
          </div>
        </div>

        <div className="mt-10 pt-6 border-t border-slate-800/80 grid grid-cols-3 gap-4 text-xs">
          <div>
            <p className="font-semibold text-white">AES-256-GCM</p>
            <p className="mt-1 text-slate-400">Bank, PAN & UAN encrypted at rest</p>
          </div>
          <div>
            <p className="font-semibold text-white">Strict RBAC</p>
            <p className="mt-1 text-slate-400">4-tier role & row-level guards</p>
          </div>
          <div>
            <p className="font-semibold text-white">Audit Trail</p>
            <p className="mt-1 text-slate-400">Immutable HR & payroll ledger</p>
          </div>
        </div>
      </div>

      {/* Right Sign-In & Demo Quick-Switch Panel */}
      <div className="flex-1 flex flex-col justify-center px-6 py-10 sm:px-12 lg:px-16">
        <div className="w-full max-w-md mx-auto">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <ShieldCheck className="h-4 w-4 text-blue-700" />
            <span>{branding.legalEntityName}</span>
          </div>
          <h2 className="mt-2 font-display text-2xl font-bold text-slate-900">
            Sign in to {branding.companyName}
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            Enter your work email and password, or evaluate any permission tier below.
          </p>

          {error && (
            <div
              role="alert"
              className="mt-5 flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs text-rose-800"
            >
              <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="mt-6 space-y-4" noValidate>
            <div>
              <label htmlFor="login-email" className="block text-xs font-semibold text-slate-700">
                Work Email
              </label>
              <div className="relative mt-1.5">
                <Mail className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.io"
                  className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  required
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="login-password" className="block text-xs font-semibold text-slate-700">
                  Password
                </label>
                <span className="text-[11px] text-slate-400">Demo password: Kestrel@2026</span>
              </div>
              <div className="relative mt-1.5">
                <Lock className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-10 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-600"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || demoLoadingRole !== null}
              style={{ backgroundColor: branding.brandAccentColor || '#1d4ed8' }}
              className="w-full inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:opacity-95 disabled:opacity-60 transition-opacity"
            >
              {submitting ? 'Authenticating...' : 'Sign In'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>

          {/* Subtle Quick Role Switcher (Demo Handover Mode) */}
          <div className="mt-8 pt-6 border-t border-slate-200">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Quick Role Switcher (Demo Handover Mode)
              </p>
              <span className="text-[11px] font-medium text-slate-400">1-click RBAC test</span>
            </div>

            <div className="mt-3 space-y-2">
              {DEMO_ROLES.map((item) => {
                const Icon = item.icon;
                const isLoading = demoLoadingRole === item.role;
                return (
                  <button
                    key={item.role}
                    type="button"
                    disabled={submitting || demoLoadingRole !== null}
                    onClick={() => handleDemoLogin(item.role)}
                    className="w-full flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-left hover:border-blue-300 hover:bg-blue-50/40 transition-colors disabled:opacity-60"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="h-8 w-8 rounded-md bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 truncate">
                          {isLoading ? 'Signing in...' : item.label}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">
                          {item.persona} · {item.scope}
                        </p>
                      </div>
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

# Kestrel HR — Enterprise HRIS & Payroll Platform

Production-ready HRIS, Indian Statutory Payroll, Encrypted Document Vault, and Governance suite built with **React 19 + TypeScript + Tailwind CSS + Motion** and **Python 3.12 FastAPI + MySQL 8.4 + Alembic**.

---

## Architecture

- **Frontend (`src/`):** React 19, Vite 8, Tailwind CSS 4, `motion/react` Apple frosted-glass UI, Recharts analytics.
- **Backend (`backend/`):** Python FastAPI, MySQL 8.4 (`mysql-connector-python` pooled parameterized queries), Alembic schema migrations (29 tables), ReportLab server-side PDF generation, AES-256-GCM field encryption, TOTP 2FA (`pyotp`), pluggable S3/Local/MySQL storage, and SMTP/Resend email + background jobs queue.
- **Deployment:** Multi-stage `Dockerfile`, `docker-compose.yml`, `/api/health/live` & `/api/health/ready` probes, and automated MySQL backups (`scripts/backup_mysql.ps1`).

---

## Quick Start (Clone & Run Locally)

### 1. Clone & Configure Environment
```bash
git clone https://github.com/aeonnirvana-ux/Kernel.git
cd Kernel
cp .env.example .env
```
Edit `.env` with your MySQL credentials and generate a 32-byte hex encryption key:
```bash
python -c "import secrets; print(secrets.token_hex(32))"
```

### 2. Backend Setup (Python 3.12 + MySQL 8.4)
```bash
python -m venv .venv
# Windows:
.venv\Scripts\pip install -r backend/requirements.txt
.venv\Scripts\alembic upgrade head
.venv\Scripts\python -m backend.seed
.venv\Scripts\python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
```

### 3. Frontend Setup (Node.js 22+)
```bash
npm install --legacy-peer-deps
npm run dev
```
Open **http://localhost:5173** (API docs at **http://127.0.0.1:8000/docs**).

**Demo Login Credentials (Dev Mode):**
- **Super Admin:** `marcus.vance@kestrelhr.io` / `Kestrel@2026`
- Or use the 1-click **Quick Role Switcher** (automatically disabled when `ENVIRONMENT=production`).

---

## Production Deployment (Docker)
```bash
docker compose up -d --build
```
Set `ENVIRONMENT=production`, `HRIS_ENCRYPTION_KEY`, `APP_SIGNING_SECRET`, `STORAGE_PROVIDER=S3`, `EMAIL_PROVIDER=RESEND` (or `SMTP`), and `PAYOUT_GATEWAY_PROVIDER=RAZORPAYX` in `.env` before going live.

---

## Verification & Backups
```bash
# Run full FastAPI + MySQL integration test suite
.venv\Scripts\python -m pytest -v backend/tests/test_api.py

# TypeScript check & production bundle
npm run lint
npm run build

# Compressed MySQL backup (Windows PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\backup_mysql.ps1 -RetentionDays 14
```

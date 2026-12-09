# Examon — ExamFlow & Invigilation Portal (Vercel + Built-in Supabase)

Single-college-per-deployment edition of **ExamFlow (`v12.8.86`)** and **ExamFlow Invigilation Portal**, adapted to run on **Vercel (Hobby)** with **Vercel Marketplace Supabase** (`$0/month`) while preserving all UI, reporting, PDF extraction, Google Drive sync, and Google Apps Script email workflows unchanged.

---

## 1. Quick Deployment Guide (Vercel + Built-in Supabase)

### Step 1: Create the Vercel Project & Built-in Supabase Database
1. Go to **Vercel Dashboard -> Add New -> Project** and import `https://github.com/sureshmagnolia/examon`.
2. Leave **Build Command** empty and **Output Directory** empty (Vercel serves static HTML/JS files from root and `/api/*` serverless functions automatically).
3. In your Vercel project, go to **Integrations -> Browse Marketplace -> Supabase**, add the **Free Tier** Supabase integration, and link it to this project.
   * Vercel automatically injects `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, and Postgres connection strings.
4. *(Recommended)* In **Vercel Project -> Settings -> Environment Variables**, add:
   * `ADMIN_EMAIL` = your Google email address (e.g. `examcell@yourcollege.edu`) so your first Google sign-in automatically grants admin/bootstrap rights.
   * `CRON_SECRET` = any random secret string (Vercel automatically passes it when triggering `/api/cron/daily-cleanup`).

### Step 2: Initialize the Supabase Schema & Storage Bucket
1. Open your linked project in **Supabase Dashboard -> SQL Editor**.
2. Paste the entire contents of [`supabase/schema.sql`](./supabase/schema.sql) and click **Run**.
   * Creates all PostgreSQL tables, GIN/B-tree indexes, Row-Level Security (RLS) policies, Realtime publication, and the private `examflow-storage` bucket.

### Step 3: Enable Google Login (Supabase Auth) & Google Drive Backup
1. In **Google Cloud Console -> APIs & Services -> Credentials**, open (or create) your Web OAuth 2.0 Client ID:
   * **Authorized Redirect URIs**: add your Supabase callback URL:
     `https://<your-supabase-project-ref>.supabase.co/auth/v1/callback`
   * **Authorized JavaScript Origins**: add your Vercel deployment URL (required for **Google Drive Sync** in `drive_sync.js`):
     `https://<your-vercel-project>.vercel.app`
2. In **Supabase Dashboard -> Authentication -> Providers -> Google**:
   * Enable Google, paste your Google OAuth **Client ID** and **Client Secret**, and save.
3. In **Supabase Dashboard -> Authentication -> URL Configuration**:
   * Set **Site URL** to `https://<your-vercel-project>.vercel.app`
   * Add `https://<your-vercel-project>.vercel.app/**` to **Redirect URLs**.

### Step 4: Load Existing Data (Optional)
You can import an existing `ExamFlow_Full_Backup_*.json` in either of two ways:
* **Option A (CLI Importer)**:
  ```bash
  npm install
  npx vercel env pull .env.local
  node scripts/import_backup.mjs "path/to/ExamFlow_Full_Backup_2026-12-03.json" --admin-email your@gmail.com
  ```
* **Option B (In-App Restore)**:
  Open `https://<your-vercel-project>.vercel.app`, click **Login with Google**, create your college workspace, and use the built-in **Restore Backup** or **Google Drive Restore** in ExamFlow Settings.

---

## 2. How Supabase Free Tier Stays Awake & Safe

* **Daily Maintenance Cron (`vercel.json`)**: Runs `/api/cron/daily-cleanup` once per day (`0 2 * * *` UTC), cleaning expired `public_seating` session entries and running a real PostgreSQL query so the 7-day inactivity timer does not pause your project.
* **Caveat**: Supabase Free Tier carries no uptime SLA. If your project ever pauses after prolonged inactivity, log into the Supabase Dashboard and click **Resume Project** (~2 minutes; data is retained for 1 year). Keep **Google Drive Sync** enabled as your independent backup.

---

## 3. Portals Included

| URL Path | Purpose |
| :--- | :--- |
| `/` (`index.html`) | ExamFlow Main Admin Dashboard (PDF import, room allotment, reports, proforma bills) |
| `/invigilation.html` | Faculty & Chief Superintendent Invigilation Portal (Realtime slots, duty exchange, GAS emails) |
| `/student.html` | Student Seating Portal (server-side IST reveal time gate & single-student lookup) |
| `/tesseat.html` | Admin Seating Preview Tool |
| `/instructions.html` | Invigilator General Instructions (Malayalam) |

---

## 4. Running Tests Locally

```bash
npm install
npm test
```

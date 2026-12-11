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
3. Then run the migrations in [`supabase/migrations/`](./supabase/migrations) in order (see **Upgrading to v12.9** below).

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

## Upgrading to v12.10 (Leaner ExamFlow on the Free Tier)

v12.10 cuts what the main ExamFlow page downloads and how heavy it is to open:

* **Re-download only what changed**: every record the browser reads is remembered (IndexedDB) with a fingerprint.
  The next read asks Supabase "has this changed?" through `bridge_get_doc`; if not, only a few bytes come back.
  Settings (with the college logo), staff, scribe lists, session headers with room allotments, and the refresh
  that runs every time you switch back to the tab now cost almost nothing when nothing changed. In the test
  fixture a reload went from 165 KB to 1 KB of database traffic.
* **Merge saves on the server**: `setDoc(..., {merge: true})` and `updateDoc()` used to download the whole record
  before saving it. They now send only the changed fields to `bridge_merge_doc`, which merges them under a row lock,
  so two admins saving at once no longer overwrite each other (e.g. adding two team members at the same time).
* **Session saves** check the old student manifest without downloading the student list.
* **PDF engine on demand**: the Python engine for "Extract from PDF" (PyScript + pandas + pdfplumber, ≈30 MB and
  several seconds of CPU) now loads only when you pick a PDF or press **Run Batch Extraction**, not on every page load.
* **Pre-built styles**: `index.html` uses `examflow.tailwind.css` (≈16 KB gzipped) instead of the in-browser
  Tailwind compiler (`tailwind.js`, ≈400 KB). Run `npm run build:css` after adding new Tailwind classes.

**Deploy in this order:**
1. Supabase SQL Editor → run [`supabase/migrations/003_bridge_lean_reads_and_merges.sql`](./supabase/migrations/003_bridge_lean_reads_and_merges.sql).
   Both functions run with the caller's permissions (row-level security applies), so they grant no new access.
2. Deploy this version to Vercel.

The order is not critical: without step 1 the app falls back to the old read and save paths and logs a console warning.

## Upgrading to v12.9 (Invigilation for ~100 faculty on the Free Tier)

v12.9 makes invigilation bookings safe when many faculty act at once, and cuts Supabase traffic:

* **Atomic bookings**: volunteering, cancelling, exchanges and unavailability are saved by Postgres functions
  (`invig_apply_slot_ops`, `invig_apply_advance_unav_ops`) that lock the day's record, merge the change and
  re-check *locked / admin-locked / slot full / exchange still open* on the server. Two people can no longer
  overwrite each other's booking or overfill a slot; the one who loses gets a clear message.
* **No staff-directory rewrite per booking**: faculty actions no longer re-upload the whole staff list
  (which was then pushed to every open phone). Duty counts are derived from slots as before.
* **Narrow realtime**: single-document listeners subscribe only to their own row.
* **Fast access checks**: an indexed `college_members` table (kept in sync by triggers) replaces re-parsing
  the staff JSON inside every RLS check.
* **Lighter page**: `invigilation.html` uses a pre-built `invigilation.tailwind.css` (≈12 KB gzipped) instead
  of compiling Tailwind in the browser (≈123 KB). Run `npm run build:css` after adding new Tailwind classes.
* **Retention**: the daily cron also deletes activity logs older than `LOG_RETENTION_DAYS` (default 365,
  `0` disables) and presence rows older than `PRESENCE_RETENTION_DAYS` (default 30).

**Deploy in this order:**
1. Supabase SQL Editor → run [`supabase/migrations/001_invigilation_scaling.sql`](./supabase/migrations/001_invigilation_scaling.sql)
   (safe with the old app version still live).
2. Deploy this version to Vercel.
3. After faculty have reloaded the page (or the next day), run
   [`supabase/migrations/002_restrict_faculty_direct_writes.sql`](./supabase/migrations/002_restrict_faculty_direct_writes.sql).
   From then on faculty can only change their own entries through the functions above; only admins can write slot and
   staff records directly.

If step 1 is skipped the app keeps working with the old (non-atomic) saving and logs a warning in the console.
If you ever re-run `schema.sql`, re-run the migrations afterwards (schema.sql re-creates the older, slower policies).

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

Database and browser tests (need a local PostgreSQL you can `createdb` on):

```bash
npm run test:sql   # RPC rules, RLS, membership triggers, 30-way concurrent booking, bridge merge/read + 2000-case merge parity
npm run test:e2e   # real invigilation.html and index.html in Chromium against Postgres (needs `pg` + `playwright`)
```

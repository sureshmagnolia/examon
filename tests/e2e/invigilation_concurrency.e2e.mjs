// End-to-end check of the invigilation portal against real Postgres.
//
// Loads invigilation.html in headless Chromium for several faculty at once,
// with supabase-js replaced by tests/e2e/fake-supabase-js.mjs, which runs every
// query as that user in a local Postgres loaded with supabase/schema.sql and
// migrations 001 + 002 (so RLS and the atomic RPCs are exercised for real).
//
// Needs: local Postgres (PGHOST/PGUSER/PGPASSWORD), the `pg` and `playwright` packages.
//   createdb examon_e2e && psql -d examon_e2e -f tests/sql/supabase_stubs.sql -f supabase/schema.sql \
//     -f supabase/migrations/001_invigilation_scaling.sql -f supabase/migrations/002_restrict_faculty_direct_writes.sql
//   PGDATABASE=examon_e2e node tests/e2e/invigilation_concurrency.e2e.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const pg = require('pg');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pool = new pg.Pool({ database: process.env.PGDATABASE || 'examon_e2e', max: 20 });
const IDENT = /^[a-z_][a-z0-9_]*$/;

// ---------- Postgres executor (PostgREST-like subset, run as the signed-in user) ----------
async function asUser(email, fn) {
    const c = await pool.connect();
    try {
        await c.query('begin');
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ email, role: 'authenticated' })]);
        await c.query('set local role authenticated');
        const out = await fn(c);
        await c.query('commit');
        return out;
    } catch (e) {
        await c.query('rollback').catch(() => {});
        throw e;
    } finally {
        c.release();
    }
}

function selectList(sel) {
    if (!sel || sel.trim() === '*') return '*';
    return sel.split(',').map((p) => p.trim()).map((p) => {
        const m = p.match(/^([a-zA-Z0-9_]+):data->([a-zA-Z0-9_]+)$/);
        if (m) return `data->'${m[2]}' as "${m[1]}"`;
        if (!IDENT.test(p)) throw new Error(`bad column ${p}`);
        return p;
    }).join(', ');
}

async function runQuery(email, q) {
    if (!IDENT.test(q.table)) throw new Error('bad table');
    const params = [];
    const where = (q.filters || []).map(([c, op, v]) => {
        if (!IDENT.test(c)) throw new Error('bad column');
        params.push(v);
        return op === 'in' ? `${c} = any($${params.length})` : `${c} ${op} $${params.length}`;
    });
    const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
    return asUser(email, async (c) => {
        if (q.kind === 'select') {
            let sql = `select ${selectList(q.sel)} from public.${q.table}${whereSql}`;
            if (q.mods?.order && IDENT.test(q.mods.order[0])) sql += ` order by ${q.mods.order[0]} ${q.mods.order[1] ? 'asc' : 'desc'}`;
            if (q.mods?.limit) sql += ` limit ${Number(q.mods.limit)}`;
            const r = await c.query(sql, params);
            return q.mods?.single ? (r.rows[0] || null) : r.rows;
        }
        if (q.kind === 'upsert' || q.kind === 'insert') {
            for (const row of q.rows) {
                const cols = Object.keys(row).filter((k) => IDENT.test(k));
                const vals = cols.map((k) => (row[k] !== null && typeof row[k] === 'object' ? JSON.stringify(row[k]) : row[k]));
                let sql = `insert into public.${q.table} (${cols.join(',')}) values (${cols.map((_, i) => `$${i + 1}`).join(',')})`;
                if (q.kind === 'upsert') {
                    const conflict = String(q.onConflict || '').split(',').map((s) => s.trim()).filter((s) => IDENT.test(s));
                    const upd = cols.filter((k) => !conflict.includes(k)).map((k) => `${k} = excluded.${k}`);
                    sql += ` on conflict (${conflict.join(',')}) do update set ${upd.join(', ')}`;
                }
                await c.query(sql, vals);
            }
            return null;
        }
        if (q.kind === 'update') {
            const cols = Object.keys(q.row).filter((k) => IDENT.test(k));
            const base = params.length;
            const sets = cols.map((k, i) => `${k} = $${base + i + 1}`);
            cols.forEach((k) => params.push(q.row[k] !== null && typeof q.row[k] === 'object' ? JSON.stringify(q.row[k]) : q.row[k]));
            const r = await c.query(`update public.${q.table} set ${sets.join(', ')}${whereSql}`, params);
            return { rowCount: r.rowCount };
        }
        if (q.kind === 'delete') {
            await c.query(`delete from public.${q.table}${whereSql}`, params);
            return null;
        }
        throw new Error(`unsupported ${q.kind}`);
    });
}

async function runRpc(email, fn, args) {
    if (!/^invig_[a-z_]+$/.test(fn)) throw new Error('rpc not allowed in harness');
    const names = Object.keys(args).filter((k) => IDENT.test(k));
    const sql = `select public.${fn}(${names.map((k, i) => `${k} := $${i + 1}`).join(', ')}) as r`;
    const vals = names.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
    return asUser(email, async (c) => (await c.query(sql, vals)).rows[0].r);
}

// ---------- Static server ----------
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/env.js') {
        res.setHeader('Content-Type', 'application/javascript');
        return res.end('window.__EXAMON_CONFIG__ = {"supabaseUrl":"http://supabase.test","supabaseAnonKey":"anon","defaultCollegeId":"c1"};');
    }
    if (url.pathname.startsWith('/api/')) { res.setHeader('Content-Type', 'application/json'); return res.end('{}'); }
    const file = path.join(root, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end(); }
    const ext = path.extname(file);
    res.setHeader('Content-Type', { '.js': 'application/javascript', '.mjs': 'application/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- Fixtures ----------
const pad = (n) => String(n).padStart(2, '0');
const day = new Date(); day.setDate(day.getDate() + 5);
const dmy = `${pad(day.getDate())}.${pad(day.getMonth() + 1)}.${day.getFullYear()}`;
const shard = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
const K1 = `${dmy} | 09:30 AM`;   // needs 1 person
const K2 = `${dmy} | 02:00 PM`;   // needs 3 people
const K3 = `${dmy} | 04:00 PM`;   // admin-edit race
const faculty = ['f1@x.com', 'f2@x.com', 'f3@x.com', 'f4@x.com'];
const staffList = faculty.map((email, i) => ({ email, name: `Faculty ${i + 1}`, dept: 'Physics', designation: 'Assistant Professor', joiningDate: '2015-06-01', dutiesAssigned: 0 }));

const admin = await pool.connect();
await admin.query("truncate public.colleges cascade");
await admin.query("insert into public.colleges (id, data) values ('c1', $1)", [JSON.stringify({
    examCollegeName: 'E2E College', allowedUsers: ['admin@x.com'], staffAccessList: faculty, examStaffData: JSON.stringify(staffList)
})]);
await admin.query("insert into public.college_system_data (college_id, doc_id, data) values ('c1','staff',$1)", [JSON.stringify({ examStaffData: JSON.stringify(staffList) })]);
await admin.query("insert into public.slots_daily (college_id, shard_id, data) values ('c1',$1,$2)", [shard, JSON.stringify({
    data: JSON.stringify({ [K1]: { required: 1, assigned: [], unavailable: [], isLocked: false }, [K2]: { required: 3, assigned: [], unavailable: [], isLocked: false }, [K3]: { required: 2, assigned: [], unavailable: [], isLocked: false } }),
    lastUpdated: new Date().toISOString()
})]);
const staffDocBefore = (await admin.query("select updated_at from public.college_system_data where doc_id='staff'")).rows[0].updated_at;
const slot = async (k) => JSON.parse((await admin.query('select data from public.slots_daily where shard_id=$1', [shard])).rows[0].data.data)[k];
// Emulates Supabase Realtime: push the current rows to every open page, then let debounces settle.
async function broadcast() {
    const rows = [
        ...(await admin.query('select * from public.slots_daily')).rows.map((r) => ['slots_daily', r]),
        ...(await admin.query('select * from public.college_system_data')).rows.map((r) => ['college_system_data', r])
    ];
    for (const { page } of Object.values(pages)) {
        await page.evaluate((list) => list.forEach(([t, r]) => window.__rtDeliver(t, r)), JSON.parse(JSON.stringify(rows)));
    }
    await new Promise((r) => setTimeout(r, 600));
}

// ---------- Browser ----------
const fakeSupabase = fs.readFileSync(path.join(root, 'tests/e2e/fake-supabase-js.mjs'), 'utf8');
const browser = await chromium.launch();
const pages = {};
const pageErrors = [];
async function openAs(email, view = 'view-staff') {
    const ctx = await browser.newContext();
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => {
        const u = route.request().url();
        if (u.includes('@supabase/supabase-js')) return route.fulfill({ contentType: 'application/javascript', body: fakeSupabase });
        if (/\.css|fonts/.test(u)) return route.fulfill({ contentType: 'text/css', body: '' });
        return route.fulfill({ contentType: 'application/javascript', body: '' });
    });
    await ctx.exposeBinding('__pgQuery', async (_src, q) => {
        try { return { data: await runQuery(email, q), error: null, status: 200 }; }
        catch (e) { return { data: null, error: { message: e.message, code: e.code || '' }, status: 400 }; }
    });
    await ctx.exposeBinding('__pgRpc', async (_src, fn, args) => {
        try { return { data: await runRpc(email, fn, args), error: null, status: 200 }; }
        catch (e) { return { data: null, error: { message: e.message, code: e.code || '' }, status: 400 }; }
    });
    await ctx.addInitScript((em) => {
        window.__E2E_SESSION__ = { access_token: 't', user: { id: `u-${em}`, email: em, user_metadata: { full_name: em } } };
        localStorage.setItem('my_college_id', 'c1');
    }, email);
    const page = await ctx.newPage();
    page.on('pageerror', (err) => pageErrors.push(`${email}: ${err.message}`));
    await page.goto(`${base}/invigilation.html?id=c1`);
    await page.waitForFunction((v) => !document.getElementById(v).classList.contains('hidden'), view, { timeout: 30000 });
    await page.waitForFunction((k) => {
        try { return JSON.parse(localStorage.getItem('examInvigilationSlots') || '{}')[k] !== undefined; } catch { return false; }
    }, K1, { timeout: 30000 });
    await page.evaluate(() => {
        window.__alerts = [];
        UiModal.confirm = async () => true;
        UiModal.alert = async (m) => { window.__alerts.push(String(m)); };
    });
    pages[email] = { page, ctx };
    return page;
}

let failures = 0;
async function check(label, fn) {
    try { await fn(); console.log(`ok - ${label}`); }
    catch (e) { failures++; console.log(`not ok - ${label}\n   ${e.message}`); }
}

try {
    if (process.env.E2E_SCREENSHOTS) {
        // Visual snapshot mode: used to compare styling before/after CSS changes.
        const dir = process.env.E2E_SCREENSHOTS;
        fs.mkdirSync(dir, { recursive: true });
        const staffPage = await openAs('f1@x.com');
        await staffPage.setViewportSize({ width: 1280, height: 900 });
        await staffPage.waitForTimeout(800);
        await staffPage.screenshot({ path: path.join(dir, 'staff.png'), fullPage: true });
        const adminPage = await openAs('admin@x.com', 'view-admin');
        await adminPage.setViewportSize({ width: 1280, height: 900 });
        await adminPage.waitForTimeout(800);
        await adminPage.screenshot({ path: path.join(dir, 'admin.png'), fullPage: true });
        const mobile = await openAs('f2@x.com');
        await mobile.setViewportSize({ width: 390, height: 844 });
        await mobile.waitForTimeout(800);
        await mobile.screenshot({ path: path.join(dir, 'staff-mobile.png'), fullPage: true });
        console.log(`screenshots written to ${dir}`);
        process.exitCode = 0;
    } else {
    for (const f of faculty) await openAs(f);

    await check('two faculty race for the last seat: exactly one gets it, the other is told', async () => {
        await Promise.all(['f1@x.com', 'f2@x.com'].map((f) => pages[f].page.evaluate(([k, em]) => window.volunteer(k, em), [K1, f])));
        const s = await slot(K1);
        assert.equal(s.assigned.length, 1, JSON.stringify(s.assigned));
        const loser = s.assigned[0] === 'f1@x.com' ? 'f2@x.com' : 'f1@x.com';
        const alerts = await pages[loser].page.evaluate(() => window.__alerts);
        assert.ok(alerts.some((a) => /filled up/.test(a)), `loser alerts: ${JSON.stringify(alerts)}`);
        const local = await pages[loser].page.evaluate((k) => JSON.parse(localStorage.getItem('examInvigilationSlots'))[k].assigned, K1);
        assert.deepEqual(local, s.assigned, 'loser screen shows the real roster');
    });

    await check('four faculty volunteer for a 3-person slot at once: 3 succeed, no lost bookings', async () => {
        await Promise.all(faculty.map((f) => pages[f].page.evaluate(([k, em]) => window.volunteer(k, em), [K2, f])));
        const s = await slot(K2);
        assert.equal(s.assigned.length, 3, JSON.stringify(s.assigned));
        assert.equal(new Set(s.assigned).size, 3);
        assert.equal(Object.keys(s.assignmentMeta).length, 3);
    });

    await check('volunteering no longer rewrites the staff directory', async () => {
        const after = (await admin.query("select updated_at from public.college_system_data where doc_id='staff'")).rows[0].updated_at;
        assert.equal(after.getTime(), staffDocBefore.getTime());
    });

    await check('exchange: two takers race, only the first gets the duty', async () => {
        const owner = (await slot(K1)).assigned[0];
        await runRpc('admin@x.com', 'invig_apply_slot_ops', { p_college_id: 'c1', p_shard_id: shard, p_slot_key: K1, p_ops: [{ op: 'set', field: 'isLocked', value: true }] });
        await broadcast();
        await pages[owner].page.evaluate(() => { window.__alerts = []; });
        await pages[owner].page.evaluate(([k, em]) => window.postForExchange(k, em), [K1, owner]);
        assert.deepEqual((await slot(K1)).exchangeRequests, [owner], 'posted for exchange');
        await broadcast();
        const takers = faculty.filter((f) => f !== owner).slice(0, 2);
        for (const t of takers) {
            const seen = await pages[t].page.evaluate((k) => JSON.parse(localStorage.getItem('examInvigilationSlots'))[k].exchangeRequests, K1);
            assert.deepEqual(seen, [owner], `realtime delivered the open exchange to ${t}`);
            await pages[t].page.evaluate(() => { window.__alerts = []; });
        }
        await Promise.all(takers.map((t) => pages[t].page.evaluate(([k, buyer, seller]) => window.acceptExchange(k, buyer, seller), [K1, t, owner])));
        const s = await slot(K1);
        assert.equal(s.assigned.length, 1, JSON.stringify(s.assigned));
        assert.ok(takers.includes(s.assigned[0]), 'a taker now holds the duty');
        assert.deepEqual(s.exchangeRequests, []);
        const loser = takers.find((t) => t !== s.assigned[0]);
        const alerts = await pages[loser].page.evaluate(() => window.__alerts);
        assert.ok(alerts.some((a) => /no longer available/.test(a)), `loser alerts: ${JSON.stringify(alerts)}`);
    });

    let slotK2Before = null;
    await check('offline volunteering is queued and replayed atomically when back online', async () => {
        slotK2Before = (await slot(K2)).assigned;
        const f = faculty.find((x) => !(slotK2Before || []).includes(x));
        await runRpc('admin@x.com', 'invig_apply_slot_ops', { p_college_id: 'c1', p_shard_id: shard, p_slot_key: K2, p_ops: [{ op: 'set', field: 'required', value: 4 }] });
        await broadcast();
        const { page, ctx } = pages[f];
        await ctx.setOffline(true);
        await page.evaluate(([k, em]) => window.volunteer(k, em), [K2, f]);
        assert.equal((await slot(K2)).assigned.includes(f), false, 'not in cloud while offline');
        const queued = await page.evaluate((cid) => JSON.parse(localStorage.getItem(`invigPendingCloudSyncs_${cid}`) || '{}').slotOps, 'c1');
        assert.equal(queued.length, 1, 'op queued in localStorage');
        await ctx.setOffline(false);
        await page.evaluate(() => window.retryPendingInvigSyncs({ manual: false }));
        const s = await slot(K2);
        assert.ok(s.assigned.includes(f), JSON.stringify(s.assigned));
        assert.equal(s.assigned.length, 4);
    });

    await check('advance leave from two faculty on the same date is merged, not overwritten', async () => {
        const date = dmy;
        await broadcast();
        await Promise.all(['f1@x.com', 'f2@x.com'].map((f) => pages[f].page.evaluate(async ([d, em]) => {
            await window.toggleAdvance(d, em, 'FN');           // opens the reason dialog
            document.getElementById('unav-reason').value = 'CL';
            await window.confirmUnavailable();                  // saves
        }, [date, f])));
        const row = (await admin.query("select data from public.college_system_data where doc_id='slots'")).rows[0];
        const unav = JSON.parse(row.data.invigAdvanceUnavailability);
        const emails = (unav[date]?.FN || []).map((u) => (typeof u === 'string' ? u : u.email)).sort();
        assert.deepEqual(emails, ['f1@x.com', 'f2@x.com']);
    });

    await check('admin editing from a stale screen keeps a booking made meanwhile', async () => {
        const adminPage = await openAs('admin@x.com', 'view-admin');
        const f = 'f3@x.com';
        await pages[f].page.evaluate(([k, em]) => window.volunteer(k, em), [K3, f]);
        assert.deepEqual((await slot(K3)).assigned, [f]);
        // The admin's screen has not received the booking yet (no realtime delivery here)
        const adminView = await adminPage.evaluate((k) => JSON.parse(localStorage.getItem('examInvigilationSlots'))[k].assigned, K3);
        assert.deepEqual(adminView, [], 'admin view is stale');
        await adminPage.evaluate((k) => window.changeSlotReq(k, +1), K3);
        const s = await slot(K3);
        assert.equal(s.required, 3, 'admin change applied');
        assert.deepEqual(s.assigned, [f], 'faculty booking survived the admin save');
        const adminAfter = await adminPage.evaluate((k) => JSON.parse(localStorage.getItem('examInvigilationSlots'))[k].assigned, K3);
        assert.deepEqual(adminAfter, [f], 'admin screen now shows the merged slot');
    });

    await check('faculty cannot write slot rows directly any more (RLS, migration 002)', async () => {
        const err = await pages['f1@x.com'].page.evaluate(async (sh) => {
            const fb = window.firebase;
            try {
                await fb.setDoc(fb.doc(fb.db, 'colleges', 'c1', 'slots_daily', sh), { data: '{}', lastUpdated: 'x' });
                return null;
            } catch (e) { return e.message; }
        }, shard);
        assert.ok(err && /row-level security|permission/i.test(err), `expected RLS error, got ${err}`);
        assert.equal((await slot(K2)).assigned.length, 4, 'slot intact');
    });

    await check('no uncaught page errors', async () => {
        // google/gapi come from the stubbed Google sign-in scripts in this harness
        assert.deepEqual(pageErrors.filter((m) => !/google is not defined|gapi is not defined/.test(m)), []);
    });
    }
} finally {
    await browser.close();
    admin.release();
    await pool.end();
    server.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall E2E checks passed');
process.exit(failures ? 1 : 0);

// End-to-end check of the main ExamFlow page (index.html) against real Postgres.
//
// Measures what the browser downloads from the database on a first load and on a
// reload, checks merge saves keep untouched fields, and checks that the Python
// PDF engine is only fetched when "Run Batch Extraction" is used.
//
// With migration 003 loaded (default) the lean paths are asserted. With
// E2E_SKIP_003=1 (tests/e2e/run.sh) the same flows must still work on the old paths.
// E2E_SCREENSHOTS=<dir> only saves screenshots (used to compare styling).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { root, pool, runQuery, runRpc, pgRpcError, startServer } from './harness.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { server, base } = await startServer();
const LEGACY = process.env.E2E_SKIP_003 === '1';

// ---------- Fixtures ----------
const pad = (n) => String(n).padStart(2, '0');
const day = new Date(); day.setDate(day.getDate() + 3);
const dmy = `${pad(day.getDate())}.${pad(day.getMonth() + 1)}.${day.getFullYear()}`;
const SK = `${dmy} | 09:30 AM`;
const students = Array.from({ length: 400 }, (_, i) => ({
    Date: dmy, Time: '09:30 AM', Course: `BSc Physics Paper ${i % 7}`, 'Register Number': `REG${10000 + i}`, Name: `Student Number ${i}`
}));
const rooms = Array.from({ length: 10 }, (_, r) => ({
    roomName: `Room ${101 + r}`, capacity: 40,
    students: students.slice(r * 40, r * 40 + 40).map((s, i) => ({ ...s, seat: i + 1 }))
}));
const logo = 'data:image/png;base64,' + 'A'.repeat(60000);

const admin = await pool.connect();
await admin.query('truncate public.colleges cascade');
await admin.query('truncate public.public_seating');
await admin.query("insert into public.colleges (id, data) values ('c1', $1)", [JSON.stringify({
    examCollegeName: 'Lean College', allowedUsers: ['admin@x.com'], admins: ['admin@x.com'], examCollegeLogoUpdated: '2026-01-01T00:00:00Z'
})]);
await admin.query("insert into public.college_system_data (college_id, doc_id, data) values ('c1','settings',$1), ('c1','staff',$2), ('c1','allocation',$3)", [
    JSON.stringify({ examCollegeName: 'Lean College', examCollegeLogo: logo, examRoomConfig: JSON.stringify(Object.fromEntries(rooms.map((r) => [r.roomName, { capacity: 40, location: 'Main Block' }]))) }),
    JSON.stringify({ examStaffData: JSON.stringify([{ email: 'f1@x.com', name: 'Faculty 1' }]) }),
    JSON.stringify({ examScribeList: '[]' })
]);
await admin.query("insert into public.exam_sessions (college_id, session_id, exam_timestamp, data) values ('c1', $1, $2, $3)", [SK, day.getTime(), JSON.stringify({
    id: SK, date: dmy, time: '09:30 AM', sessionHash: 'h1', roomAllotment: rooms, qpCodes: {}, absentees: [], scribeAllotment: {}, invigilatorMapping: {},
    meta: { studentCount: students.length, sessionHash: 'h1', normalCount: students.length, scribeCount: 0, examTimestamp: day.getTime(), lastUpdated: new Date().toISOString() }
})]);
await admin.query("insert into public.session_students (college_id, doc_id, data) values ('c1', $1, $2)", [SK, JSON.stringify({ students })]);

// ---------- Browser ----------
const fakeSupabase = fs.readFileSync(path.join(root, 'tests/e2e/fake-supabase-js.mjs'), 'utf8');
const browser = await chromium.launch();
const pageErrors = [];
const traffic = [];          // { kind, name, bytes }
const externalRequests = [];
const email = 'admin@x.com';

async function newContext() {
    const ctx = await browser.newContext();
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => {
        const u = route.request().url();
        externalRequests.push(u);
        if (u.includes('@supabase/supabase-js')) return route.fulfill({ contentType: 'application/javascript', body: fakeSupabase });
        if (u.includes('pyscript.net') && u.endsWith('core.js')) {
            // Stand-in for PyScript: "boots" and exposes start_extraction like main.py does.
            return route.fulfill({ contentType: 'application/javascript', body: 'setTimeout(() => { window.start_extraction = async () => { window.__extracted = (window.__extracted || 0) + 1; }; }, 300);' });
        }
        if (/\.css|fonts/.test(u)) return route.fulfill({ contentType: 'text/css', body: '' });
        return route.fulfill({ contentType: 'application/javascript', body: '' });
    });
    await ctx.exposeBinding('__pgQuery', async (_src, q) => {
        try {
            const data = await runQuery(email, q);
            traffic.push({ kind: 'query', name: `${q.kind}:${q.table}`, bytes: JSON.stringify(data ?? null).length });
            return { data, error: null, status: 200 };
        } catch (e) { return { data: null, error: { message: e.message, code: e.code || '' }, status: 400 }; }
    });
    await ctx.exposeBinding('__pgRpc', async (_src, fn, args) => {
        try {
            const data = await runRpc(email, fn, args);
            traffic.push({ kind: 'rpc', name: `${fn}:${args.p_table || ''}`, bytes: JSON.stringify(data ?? null).length });
            return { data, error: null, status: 200 };
        } catch (e) {
            traffic.push({ kind: 'rpc-error', name: fn, bytes: 0 });
            return pgRpcError(e);
        }
    });
    await ctx.addInitScript((em) => {
        window.__E2E_SESSION__ = { access_token: 't', user: { id: `u-${em}`, email: em, user_metadata: { full_name: em } } };
    }, email);
    return ctx;
}

async function openApp(ctx, existingPage = null) {
    const page = existingPage || await ctx.newPage();
    if (!existingPage) {
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('dialog', (d) => d.dismiss().catch(() => {}));
    }
    await page.goto(`${base}/index.html`);
    await page.waitForFunction(() => window._isAppFinalized === true, null, { timeout: 60000 });
    await page.waitForFunction((k) => {
        try { return Array.isArray(JSON.parse(localStorage.getItem('examRoomAllotment') || '{}')[k]); } catch { return false; }
    }, SK, { timeout: 30000 });
    await page.evaluate(() => {
        window.__alerts = [];
        if (window.UiModal) {
            UiModal.confirm = async () => true;
            UiModal.alert = async (...m) => { window.__alerts.push(m.join(' ')); };
        }
    });
    await page.waitForTimeout(1500);
    return page;
}

const sum = (list) => list.reduce((a, t) => a + t.bytes, 0);
let failures = 0;
async function check(label, fn) {
    try { await fn(); console.log(`ok - ${label}`); }
    catch (e) { failures++; console.log(`not ok - ${label}\n   ${e.message}`); }
}

try {
    const ctx = await newContext();

    if (process.env.E2E_SCREENSHOTS) {
        const dir = process.env.E2E_SCREENSHOTS;
        fs.mkdirSync(dir, { recursive: true });
        const page = await openApp(ctx);
        await page.setViewportSize({ width: 1280, height: 900 });
        const shots = [['home', null], ['room-allotment', '#nav-room-allotment'], ['settings', '#nav-settings'], ['reports', '#nav-reports'], ['extractor', '#nav-extractor']];
        for (const [name, nav] of shots) {
            if (nav) await page.click(nav).catch(() => {});
            await page.waitForTimeout(900);
            await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.click('#nav-home').catch(() => {});
        await page.waitForTimeout(900);
        await page.screenshot({ path: path.join(dir, 'mobile-home.png') });
        console.log(`screenshots saved to ${dir}`);
    } else {
        traffic.length = 0;
        const page = await openApp(ctx);
        const firstLoad = traffic.splice(0, traffic.length);
        const firstBytes = sum(firstLoad.filter((t) => t.kind !== 'rpc-error'));

        await check('main page loads and shows the cloud session', async () => {
            const name = await page.evaluate(() => localStorage.getItem('examCollegeName'));
            assert.equal(name, 'Lean College');
        });

        await check(LEGACY ? 'without migration 003 the old read path is used' : 'reads go through the conditional bridge_get_doc', async () => {
            const leanReads = firstLoad.filter((t) => t.kind === 'rpc' && t.name.startsWith('bridge_get_doc')).length;
            if (LEGACY) assert.equal(leanReads, 0);
            else assert.ok(leanReads >= 4, `only ${leanReads} lean reads`);
        });

        traffic.length = 0;
        await openApp(ctx, page);
        const reload = traffic.splice(0, traffic.length);
        const reloadBytes = sum(reload);
        console.log(`   first load: ${(firstBytes / 1024).toFixed(0)} KB from the database; reload: ${(reloadBytes / 1024).toFixed(0)} KB`);

        if (!LEGACY) {
            await check('a reload re-downloads nothing that has not changed (settings, logo, session header)', async () => {
                assert.ok(firstBytes > 150000, `first load only ${firstBytes} bytes: fixtures too small to measure`);
                assert.ok(reloadBytes < firstBytes * 0.1, `reload ${reloadBytes} bytes vs first ${firstBytes}`);
            });
        }

        await check('a change made elsewhere is picked up on the next read', async () => {
            await admin.query(`update public.college_system_data set data = jsonb_set(data, '{examCollegeName}', '"Renamed College"') where college_id='c1' and doc_id='settings'`);
            await page.evaluate(() => window.fetchSettingsData());
            const name = await page.evaluate(() => localStorage.getItem('examCollegeName'));
            assert.equal(name, 'Renamed College');
        });

        await check('saving settings keeps fields it did not send, without downloading the doc first', async () => {
            traffic.length = 0;
            await page.evaluate(() => {
                localStorage.setItem('examMixingStrategy', 'e2e-strategy');
                return window.syncDataToCloud('settings', null, { silent: true, throwOnError: true });
            });
            const saved = (await admin.query("select data from public.college_system_data where college_id='c1' and doc_id='settings'")).rows[0].data;
            assert.equal(saved.examMixingStrategy, 'e2e-strategy');
            assert.equal(saved.examCollegeName, 'Renamed College');
            assert.equal(saved.examCollegeLogo, logo);
            const writes = traffic.filter((t) => t.name.includes('college_system_data'));
            if (LEGACY) {
                assert.ok(writes.some((t) => t.name.startsWith('upsert:')), 'legacy upsert expected');
            } else {
                assert.ok(writes.some((t) => t.name === 'bridge_merge_doc:college_system_data'), JSON.stringify(writes));
                assert.ok(!writes.some((t) => t.name.startsWith('select:') || t.name.startsWith('bridge_get_doc')), `read before write: ${JSON.stringify(writes)}`);
            }
        });

        await check('two admins adding users at the same moment both land', async () => {
            await Promise.all(['new1@x.com', 'new2@x.com'].map((em) => page.evaluate(async (e) => {
                const { db, doc, updateDoc, arrayUnion } = window.firebase;
                await updateDoc(doc(db, 'colleges', 'c1'), { allowedUsers: arrayUnion(e) });
            }, em)));
            const users = (await admin.query("select data->'allowedUsers' as u from public.colleges where id='c1'")).rows[0].u;
            if (LEGACY) {
                assert.ok(users.includes('new1@x.com') || users.includes('new2@x.com'));
            } else {
                assert.ok(users.includes('new1@x.com') && users.includes('new2@x.com'), JSON.stringify(users));
            }
        });

        await check('re-saving a session checks the student manifest without downloading the students', async () => {
            traffic.length = 0;
            await page.evaluate((k) => window.syncSessionToCloud(k, true, { silent: true, throwOnError: true }), SK);
            const manifestReads = traffic.filter((t) => t.name.includes('session_students') && !t.name.startsWith('upsert') && !t.name.startsWith('delete'));
            const readBytes = sum(manifestReads);
            if (!LEGACY) assert.ok(readBytes < 2000, `manifest read cost ${readBytes} bytes: ${JSON.stringify(manifestReads)}`);
            const row = (await admin.query('select data from public.session_students where college_id=$1 and doc_id=$2', ['c1', SK])).rows[0].data;
            assert.equal(row.students.length, students.length);
        });

        await check('the Python PDF engine is not downloaded on page load', async () => {
            assert.ok(!externalRequests.some((u) => u.includes('pyscript.net')), 'pyscript requested at load');
        });

        await check('Run Batch Extraction loads the PDF engine on demand and runs it', async () => {
            await page.click('#nav-extractor').catch(() => {});
            await page.setInputFiles('#pdf-file', { name: 'roll.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
            await page.click('#run-button');
            await page.waitForFunction(() => window.__extracted === 1, null, { timeout: 15000 });
            assert.ok(externalRequests.some((u) => u.includes('pyscript.net') && u.endsWith('core.js')));
            await page.click('#run-button');
            await page.waitForFunction(() => window.__extracted === 2, null, { timeout: 5000 });
        });

        await check('no uncaught page errors', async () => {
            const real = pageErrors.filter((m) => !/gapi|google|gisLoaded|XLSX|jspdf/i.test(m));
            assert.deepEqual(real, []);
        });

        console.log(failures ? `\n${failures} ExamFlow E2E check(s) FAILED` : '\nall ExamFlow E2E checks passed');
    }
} finally {
    admin.release();
    await browser.close();
    server.close();
    await pool.end();
}
process.exit(failures ? 1 : 0);

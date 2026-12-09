import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    arrayUnion,
    arrayRemove,
    deleteField,
    serverTimestamp,
    resolveCollectionPath,
    resolveDocumentPath,
    applySentinelsAndMerge,
    applyQueryConstraints,
    normalizeStoragePath,
    buildRowPayload,
    createAuthStorageAdapter,
    computeContainFitRect,
    parseImageDataUrl,
    hasEmailMatch,
    parseSlotKeyToIsoDate,
    findPreviousSlotKeys,
    deduplicateStaffByEmail,
    mergeUniqueStaffLists,
    applyDocRealtimePayload,
    applyCollectionRealtimePayloads,
    getGeneralUnavailabilityOptions,
    resolveDayClickTarget,
    buildJsonbSelectClause,
    reconstructRowFromSelect
} from '../supabase-bridge-core.js';

import envHandler from '../api/env.js';
import { isSessionUnlockedForPublic } from '../api/public-seating.js';
import cleanupHandler from '../api/cron/daily-cleanup.js';
import collegeLogoHandler, { resolveLogoFallbackFile } from '../api/college-logo.js';

function createMockRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: null,
        ended: false,
        setHeader(k, v) {
            this.headers[k] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(obj) {
            this.body = obj;
            return this;
        },
        send(txt) {
            this.body = txt;
            return this;
        },
        end() {
            this.ended = true;
            return this;
        }
    };
    return res;
}

test('resolveCollectionPath and resolveDocumentPath map all Firestore paths', () => {
    assert.equal(resolveCollectionPath(['colleges']).table, 'colleges');
    assert.equal(resolveDocumentPath(['colleges', 'c1']).docId, 'c1');
    assert.equal(resolveDocumentPath(['global', 'whitelist']).table, 'global_settings');
    assert.equal(resolveDocumentPath(['public_seating', 'c1_26.03.2026 | 10:00 AM']).table, 'public_seating');
    assert.equal(resolveDocumentPath(['colleges', 'c1', 'system_data', 'settings']).table, 'college_system_data');
    assert.equal(resolveDocumentPath(['colleges', 'c1', 'sessions', 's1']).table, 'exam_sessions');
    assert.equal(resolveDocumentPath(['colleges', 'c1', 'session_students', 's1_chunk_0']).table, 'session_students');
    assert.equal(resolveCollectionPath(['colleges', 'c1', 'slots_daily']).table, 'slots_daily');
    assert.equal(resolveCollectionPath(['colleges', 'c1', 'slots_data']).table, 'legacy_slots_data');
    assert.equal(resolveCollectionPath(['colleges', 'c1', 'data']).table, 'legacy_data_chunks');
    assert.equal(resolveCollectionPath(['colleges', 'c1', 'logs']).table, 'activity_logs');
    assert.equal(resolveDocumentPath(['colleges/c1/live_presence/user@x.com']).table, 'live_presence');
    assert.throws(() => resolveCollectionPath(['unknown_root']));
});

test('buildRowPayload produces exact schema columns for colleges and all subcollections', () => {
    const nowIso = '2026-12-09T03:30:00.000Z';

    const collegeRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123']),
        { examCollegeName: 'Demo College', allowedUsers: ['admin@college.edu'] },
        nowIso
    );
    assert.equal('college_id' in collegeRow, false);
    assert.deepEqual(Object.keys(collegeRow).sort(), ['data', 'id', 'updated_at']);
    assert.equal(collegeRow.id, 'col_123');
    assert.equal(collegeRow.updated_at, nowIso);

    const globalRow = buildRowPayload(
        resolveDocumentPath(['global', 'whitelist']),
        { emails: ['admin@college.edu'] },
        nowIso
    );
    assert.deepEqual(Object.keys(globalRow).sort(), ['data', 'doc_id', 'updated_at']);

    const sysRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'system_data', 'settings']),
        { googleScriptUrl: 'https://script.google.com/...' },
        nowIso
    );
    assert.deepEqual(Object.keys(sysRow).sort(), ['college_id', 'data', 'doc_id', 'updated_at']);
    assert.equal(sysRow.college_id, 'col_123');

    const sessionRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'sessions', 's1']),
        { meta: { examTimestamp: 1796786909795 } },
        nowIso
    );
    assert.deepEqual(Object.keys(sessionRow).sort(), ['college_id', 'data', 'exam_timestamp', 'session_id', 'updated_at']);
    assert.equal(sessionRow.exam_timestamp, 1796786909795);

    const studentsRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'session_students', 's1_chunk_0']),
        { students: [] },
        nowIso
    );
    assert.deepEqual(Object.keys(studentsRow).sort(), ['college_id', 'data', 'doc_id', 'updated_at']);

    const slotsDailyRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'slots_daily', '2026-12-09']),
        { slots: [] },
        nowIso
    );
    assert.deepEqual(Object.keys(slotsDailyRow).sort(), ['college_id', 'data', 'shard_id', 'updated_at']);

    const legacySlotsRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'slots_data', 'shard_0']),
        { slots: [] },
        nowIso
    );
    assert.deepEqual(Object.keys(legacySlotsRow).sort(), ['college_id', 'data', 'shard_id', 'updated_at']);

    const chunkRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'data', 'chunk_0']),
        { index: 0, payload: '{}' },
        nowIso
    );
    assert.deepEqual(Object.keys(chunkRow).sort(), ['chunk_index', 'college_id', 'data', 'doc_id', 'updated_at']);
    assert.equal(chunkRow.chunk_index, 0);

    const logRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'logs', 'log_1']),
        { action: 'LOGIN' },
        nowIso
    );
    assert.deepEqual(Object.keys(logRow).sort(), ['college_id', 'data', 'id', 't']);
    assert.equal(logRow.t, nowIso);

    const presenceRow = buildRowPayload(
        resolveDocumentPath(['colleges', 'col_123', 'live_presence', 'user@x.com']),
        { email: 'user@x.com' },
        nowIso
    );
    assert.deepEqual(Object.keys(presenceRow).sort(), ['college_id', 'data', 'doc_id', 'last_seen']);
    assert.equal(presenceRow.last_seen, nowIso);

    const publicSeatingRow = buildRowPayload(
        resolveDocumentPath(['public_seating', 'col_123_09.12.2026 | 10:00 AM']),
        { collegeId: 'col_123' },
        nowIso
    );
    assert.deepEqual(Object.keys(publicSeatingRow).sort(), ['college_id', 'data', 'doc_id', 'updated_at']);
    assert.equal(publicSeatingRow.college_id, 'col_123');

    const printRow = buildRowPayload(
        resolveDocumentPath(['public_print_queue', 'job_1']),
        { collegeId: 'col_123' },
        nowIso
    );
    assert.deepEqual(Object.keys(printRow).sort(), ['college_id', 'data', 'doc_id', 'updated_at']);
    assert.equal(printRow.college_id, 'col_123');
});

function createMockIndexedDB(backingMap = new Map()) {
    const objectStoreNames = {
        contains: () => true
    };
    const db = {
        objectStoreNames,
        transaction(_storeName, mode) {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const finish = () => queueMicrotask(() => tx.oncomplete && tx.oncomplete());
            return {
                get oncomplete() { return tx.oncomplete; },
                set oncomplete(fn) { tx.oncomplete = fn; },
                get onerror() { return tx.onerror; },
                set onerror(fn) { tx.onerror = fn; },
                get onabort() { return tx.onabort; },
                set onabort(fn) { tx.onabort = fn; },
                objectStore() {
                    return {
                        get(key) {
                            const req = { result: backingMap.get(key), onsuccess: null, onerror: null };
                            queueMicrotask(() => req.onsuccess && req.onsuccess());
                            return req;
                        },
                        put(val, key) {
                            backingMap.set(key, val);
                            if (mode === 'readwrite') finish();
                        },
                        delete(key) {
                            backingMap.delete(key);
                            if (mode === 'readwrite') finish();
                        },
                        clear() {
                            backingMap.clear();
                            if (mode === 'readwrite') finish();
                        }
                    };
                }
            };
        }
    };
    return {
        open() {
            const req = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
            queueMicrotask(() => {
                if (req.onupgradeneeded) req.onupgradeneeded();
                if (req.onsuccess) req.onsuccess();
            });
            return req;
        }
    };
}

function createMockLocalStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    return {
        getItem(k) { return store.has(k) ? store.get(k) : null; },
        setItem(k, v) { store.set(k, String(v)); },
        removeItem(k) { store.delete(k); },
        clear() { store.clear(); }
    };
}

test('createAuthStorageAdapter isolates auth tokens from localStorage.clear() and survives reload', async () => {
    const idbBacking = new Map();
    const idb = createMockIndexedDB(idbBacking);
    const ls = createMockLocalStorage({ 'sb-demo-auth-token': '{"access_token":"legacy_jwt"}' });

    const adapter = createAuthStorageAdapter({ indexedDBRef: idb, localStorageRef: ls });

    // Legacy token in localStorage migrates into IDB and removes itself from localStorage
    assert.equal(await adapter.getItem('sb-demo-auth-token'), '{"access_token":"legacy_jwt"}');
    assert.equal(ls.getItem('sb-demo-auth-token'), null);

    // Writing a refreshed session and clearing localStorage (like Replace Restore does) leaves auth intact
    await adapter.setItem('sb-demo-auth-token', '{"access_token":"fresh_jwt"}');
    ls.setItem('examRoomConfig', '[]');
    ls.clear();
    assert.equal(ls.getItem('examRoomConfig'), null);
    assert.equal(await adapter.getItem('sb-demo-auth-token'), '{"access_token":"fresh_jwt"}');

    // New adapter instance (simulating page reload) reads persisted token from IndexedDB
    const reloadedAdapter = createAuthStorageAdapter({ indexedDBRef: idb, localStorageRef: ls });
    assert.equal(await reloadedAdapter.getItem('sb-demo-auth-token'), '{"access_token":"fresh_jwt"}');

    // Explicit clear removes persisted auth cleanly
    await reloadedAdapter.clear();
    const afterSignOut = createAuthStorageAdapter({ indexedDBRef: idb, localStorageRef: ls });
    assert.equal(await afterSignOut.getItem('sb-demo-auth-token'), null);
});

test('applySentinelsAndMerge handles arrayUnion, arrayRemove, deleteField, serverTimestamp, and dot paths', () => {
    const nowIso = '2026-12-09T02:22:00.000Z';
    const existing = {
        allowedUsers: ['Admin@College.edu'],
        autoAssignLogs: ['l1'],
        examInvigilationSlots: '{}',
        nested: { keep: 1, drop: 2 }
    };

    const merged = applySentinelsAndMerge(
        existing,
        {
            allowedUsers: arrayUnion('admin@college.edu', 'Clerk@College.edu'),
            examInvigilationSlots: deleteField(),
            lastUpdated: serverTimestamp(),
            nested: { drop: deleteField(), add: 3 }
        },
        { merge: true, isUpdate: false, nowIso }
    );

    assert.deepEqual(merged.allowedUsers, ['Admin@College.edu', 'Clerk@College.edu']);
    assert.equal('examInvigilationSlots' in merged, false);
    assert.equal(merged.lastUpdated, nowIso);
    assert.deepEqual(merged.nested, { keep: 1, add: 3 });

    const updated = applySentinelsAndMerge(
        merged,
        {
            allowedUsers: arrayRemove('ADMIN@college.edu'),
            'meta.updatedBy': 'test@college.edu'
        },
        { merge: true, isUpdate: true, nowIso }
    );

    assert.deepEqual(updated.allowedUsers, ['Clerk@College.edu']);
    assert.equal(updated.meta.updatedBy, 'test@college.edu');
});

test('applyQueryConstraints supports array-contains, nested numeric where, Date comparisons, and bidirectional pagination', () => {
    const colleges = [
        { id: 'c1', data: { allowedUsers: ['Principal@GVC.ac.in'] } },
        { id: 'c2', data: { allowedUsers: ['other@gvc.ac.in'] } }
    ];
    const colRes = applyQueryConstraints(colleges, [
        { type: 'where', field: 'allowedUsers', op: 'array-contains', value: 'principal@gvc.ac.in' }
    ]);
    assert.deepEqual(colRes.map((r) => r.id), ['c1']);

    const logs = [
        { id: 'l1', data: { t: '2026-12-01T10:00:00.000Z', a: 'A' } },
        { id: 'l2', data: { t: '2026-12-02T10:00:00.000Z', a: 'B' } },
        { id: 'l3', data: { t: '2026-12-03T10:00:00.000Z', a: 'C' } },
        { id: 'l4', data: { t: '2026-12-04T10:00:00.000Z', a: 'D' } }
    ];

    const page1 = applyQueryConstraints(logs, [
        { type: 'orderBy', field: 't', direction: 'desc' },
        { type: 'limit', count: 2 }
    ]);
    assert.deepEqual(page1.map((r) => r.id), ['l4', 'l3']);

    const page2 = applyQueryConstraints(logs, [
        { type: 'orderBy', field: 't', direction: 'desc' },
        { type: 'startAfter', cursor: page1[1] },
        { type: 'limit', count: 2 }
    ]);
    assert.deepEqual(page2.map((r) => r.id), ['l2', 'l1']);

    const backToPage1 = applyQueryConstraints(logs, [
        { type: 'orderBy', field: 't', direction: 'desc' },
        { type: 'endBefore', cursor: page2[0] },
        { type: 'limitToLast', count: 2 }
    ]);
    assert.deepEqual(backToPage1.map((r) => r.id), ['l4', 'l3']);

    const dateFiltered = applyQueryConstraints(
        [
            { id: 'p1', data: { lastSeen: '2026-12-08T10:00:00.000Z' } },
            { id: 'p2', data: { lastSeen: '2026-12-06T10:00:00.000Z' } }
        ],
        [{ type: 'where', field: 'lastSeen', op: '>', value: new Date('2026-12-07T10:00:00.000Z') }]
    );
    assert.deepEqual(dateFiltered.map((r) => r.id), ['p1']);
});

test('normalizeStoragePath strips leading and trailing slashes', () => {
    assert.equal(normalizeStoragePath('/historical_sessions/c1/'), 'historical_sessions/c1');
});

test('api/env.js serves only public Supabase config and never leaks secrets', () => {
    const prevEnv = { ...process.env };
    process.env.SUPABASE_URL = 'https://demo.supabase.co';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_123';
    process.env.SUPABASE_SECRET_KEY = 'sb_secret_MUST_NOT_LEAK';
    process.env.ADMIN_EMAIL = 'secret-admin@college.edu';

    const res = createMockRes();
    envHandler({ method: 'GET' }, res);

    assert.equal(res.statusCode, 200);
    assert.match(res.headers['Content-Type'], /application\/javascript/);
    assert.equal(res.body.includes('https://demo.supabase.co'), true);
    assert.equal(res.body.includes('sb_publishable_123'), true);
    assert.equal(res.body.includes('sb_secret_MUST_NOT_LEAK'), false);
    assert.equal(res.body.includes('secret-admin@college.edu'), false);

    process.env = prevEnv;
});

test('isSessionUnlockedForPublic enforces server IST gate and admin lock', () => {
    const docId = 'c1_09.12.2026 | 10:00 AM';
    const index = {
        gateMinutes: 45,
        sessions: { '09.12.2026 | 10:00 AM': { docId } }
    };

    const tooEarly = isSessionUnlockedForPublic(index, docId, new Date('2026-12-09T09:10:00+05:30'));
    assert.equal(tooEarly.unlocked, false);

    const unlocked = isSessionUnlockedForPublic(index, docId, new Date('2026-12-09T09:16:00+05:30'));
    assert.equal(unlocked.unlocked, true);

    const adminLocked = isSessionUnlockedForPublic({ ...index, gateMinutes: 'locked' }, docId, new Date('2026-12-09T09:55:00+05:30'));
    assert.equal(adminLocked.unlocked, false);
    assert.equal(adminLocked.reason, 'admin_locked');
});

test('api/cron/daily-cleanup requires CRON_SECRET when configured', async () => {
    const prevSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 'cron-top-secret';

    const res = createMockRes();
    await cleanupHandler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 401);

    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
});

test('App HTML/JS files have zero remaining Firebase CDN references and load /api/env.js + supabase-bridge.js', () => {
    const root = path.resolve('.');
    for (const file of ['index.html', 'invigilation.html', 'student.html', 'tesseat.html']) {
        const content = fs.readFileSync(path.join(root, file), 'utf8');
        assert.equal(content.includes('/api/env.js'), true, `${file} missing /api/env.js`);
        assert.equal(content.includes('./supabase-bridge.js'), true, `${file} missing ./supabase-bridge.js`);
        assert.equal(content.includes('gstatic.com/firebasejs'), false, `${file} still references Firebase CDN`);
    }
    for (const jsFile of ['app.js', 'invigilation.js']) {
        const content = fs.readFileSync(path.join(root, jsFile), 'utf8');
        assert.equal(content.includes('gstatic.com/firebasejs'), false, `${jsFile} still references Firebase CDN`);
        assert.equal(content.includes('examflow-india.web.app'), false, `${jsFile} still hardcodes examflow-india.web.app`);
    }
});

test('computeContainFitRect preserves aspect ratio inside padded square canvas and parseImageDataUrl validates raster MIME types', () => {
    const wide = computeContainFitRect(1200, 400, 256, 8);
    assert.deepEqual(wide, { x: 8, y: 88, width: 240, height: 80, targetSize: 256 });

    const tall = computeContainFitRect(300, 900, 256, 8);
    assert.deepEqual(tall, { x: 88, y: 8, width: 80, height: 240, targetSize: 256 });

    const square = computeContainFitRect(512, 512, 256, 8);
    assert.deepEqual(square, { x: 8, y: 8, width: 240, height: 240, targetSize: 256 });

    assert.throws(() => computeContainFitRect(0, 100, 256, 8));

    assert.deepEqual(parseImageDataUrl('data:image/png;base64,iVBORw0KGgo='), {
        mime: 'image/png',
        base64: 'iVBORw0KGgo='
    });
    assert.deepEqual(parseImageDataUrl('data:image/jpg;base64,/9j/4AAQ='), {
        mime: 'image/jpeg',
        base64: '/9j/4AAQ='
    });
    assert.equal(parseImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
    assert.equal(parseImageDataUrl('https://example.com/logo.png'), null);
});

test('api/college-logo serves fallback emblem PNG when Supabase is not configured and rejects non-GET requests', async () => {
    assert.equal(resolveLogoFallbackFile('student'), 'CollegeLogo2.png');
    assert.equal(resolveLogoFallbackFile(), 'CollegeLogo.png');

    const postRes = createMockRes();
    await collegeLogoHandler({ method: 'POST', query: {} }, postRes);
    assert.equal(postRes.statusCode, 405);

    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;

    try {
        const res = createMockRes();
        await collegeLogoHandler({ method: 'GET', query: { fallback: 'student' } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['Content-Type'], 'image/png');
        assert.equal(Buffer.isBuffer(res.body) && res.body.length > 1000, true);
    } finally {
        if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
        if (prevKey !== undefined) process.env.SUPABASE_SECRET_KEY = prevKey;
    }
});

test('parseSlotKeyToIsoDate, findPreviousSlotKeys, and hasEmailMatch support bulk previous-slot cleanup and case-insensitive attendance', () => {
    assert.equal(parseSlotKeyToIsoDate('09.12.2026 | 10:00 AM'), '2026-12-09');
    assert.equal(parseSlotKeyToIsoDate('01-12-25 | 02:00 PM'), '2025-12-01');
    assert.equal(parseSlotKeyToIsoDate('31.02.2026 | 10:00 AM'), null);

    const slots = {
        '01.12.2026 | 10:00 AM': { assigned: ['a@gvc.edu'] },
        '05.12.2026 | 10:00 AM': { assigned: ['a@gvc.edu'], attendance: ['a@gvc.edu'] },
        '06.12.2026 | 02:00 PM': { assigned: [], attendance: [], attendanceLocked: true },
        '07.12.2026 | 10:00 AM': { assigned: ['b@gvc.edu'], attendance: [] },
        '09.12.2026 | 10:00 AM': { assigned: ['c@gvc.edu'] },
        '15.12.2026 | 10:00 AM': { assigned: ['d@gvc.edu'] }
    };

    assert.deepEqual(
        findPreviousSlotKeys(slots, '2026-12-09', { skipWithAttendance: true }),
        ['01.12.2026 | 10:00 AM', '07.12.2026 | 10:00 AM']
    );
    assert.deepEqual(
        findPreviousSlotKeys(slots, '2026-12-09', { skipWithAttendance: false }),
        [
            '01.12.2026 | 10:00 AM',
            '05.12.2026 | 10:00 AM',
            '06.12.2026 | 02:00 PM',
            '07.12.2026 | 10:00 AM'
        ]
    );

    assert.equal(hasEmailMatch(['Faculty@College.Edu'], ' faculty@college.edu '), true);
    assert.equal(hasEmailMatch(['other@college.edu'], 'faculty@college.edu'), false);

    const invigSrc = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.js'), 'utf8');
    assert.match(invigSrc, /\bdeleteDoc\b.*from\s+["']\.\/supabase-bridge\.js["']/s);
});

test('deduplicateStaffByEmail and mergeUniqueStaffLists prevent duplicate faculty imports across repeated clicks', () => {
    const existing = [
        { name: 'REJI T', email: 'rejiaran@gmail.com', dutiesDone: 3 },
        { name: 'REJI T DUP', email: ' REJIARAN@gmail.com ', dutiesDone: 0 }
    ];
    const csvBatch = [
        { name: 'REJI T CSV', email: 'Rejiaran@Gmail.com' },
        { name: 'JISHA K K', email: ' jishukrishnadas@gmail.com ' },
        { name: 'JISHA DUP', email: 'JISHUKRISHNADAS@GMAIL.COM' },
        { name: 'JOSNA RAJAN', email: 'josnabiju@gmail.com' }
    ];

    const dedupedExisting = deduplicateStaffByEmail(existing);
    assert.equal(dedupedExisting.length, 1);
    assert.equal(dedupedExisting[0].dutiesDone, 3);

    // First merge imports only the 2 net-new unique faculty
    const firstMerge = mergeUniqueStaffLists(existing, csvBatch);
    assert.equal(firstMerge.added.length, 2);
    assert.deepEqual(firstMerge.added.map((s) => s.email), ['jishukrishnadas@gmail.com', 'josnabiju@gmail.com']);
    assert.equal(firstMerge.merged.length, 3);

    // Simulated accidental second click / repeat merge adds 0 rows and keeps total at 3
    const secondMerge = mergeUniqueStaffLists(firstMerge.merged, csvBatch);
    assert.equal(secondMerge.added.length, 0);
    assert.equal(secondMerge.merged.length, 3);

    // Structural wiring checks in invigilation.js & invigilation.html
    const invigSrc = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.js'), 'utf8');
    const invigHtml = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.html'), 'utf8');
    assert.match(invigSrc, /\bdeduplicateStaffByEmail\b/);
    assert.match(invigSrc, /\bmergeUniqueStaffLists\b/);
    assert.match(invigSrc, /\bisStaffImportInProgress\b/);
    assert.match(invigSrc, /\baddStaffAccessBulk\b/);
    assert.match(invigSrc, /syncStaffToCloud\(null,\s*\{\s*overwrite:\s*true\s*\}\)/);
    assert.match(invigHtml, /id="btn-staff-cancel"/);

    // Verify modal closes BEFORE completion UiModal.alert in both merge and replace handlers
    const mergeStart = invigSrc.indexOf("getElementById('btn-staff-merge').addEventListener");
    const replaceStart = invigSrc.indexOf("getElementById('btn-staff-replace').addEventListener");
    const replaceEnd = invigSrc.indexOf('openManageHistoricalDataModal', replaceStart);
    assert.ok(mergeStart !== -1 && replaceStart > mergeStart && replaceEnd > replaceStart);

    const mergeSection = invigSrc.slice(mergeStart, replaceStart);
    const mergeCloseIdx = mergeSection.indexOf("window.closeModal('staff-conflict-modal')");
    const mergeAlertIdx = mergeSection.indexOf('Successfully added');
    assert.ok(mergeCloseIdx !== -1 && mergeAlertIdx !== -1 && mergeCloseIdx < mergeAlertIdx, 'merge must close modal before completion alert');

    const replaceSection = invigSrc.slice(replaceStart, replaceEnd);
    const replaceCloseIdx = replaceSection.indexOf("window.closeModal('staff-conflict-modal')");
    const replaceAlertIdx = replaceSection.indexOf('Database replaced successfully');
    assert.ok(replaceCloseIdx !== -1 && replaceAlertIdx !== -1 && replaceCloseIdx < replaceAlertIdx, 'replace must close modal before completion alert');
});

test('applyDocRealtimePayload and applyCollectionRealtimePayloads patch onSnapshot cache incrementally without full refetches', () => {
    const docInfo = resolveDocumentPath(['colleges', 'c1', 'system_data', 'staff']);

    assert.deepEqual(
        applyDocRealtimePayload(docInfo, {
            eventType: 'UPDATE',
            new: { college_id: 'c1', doc_id: 'slots', data: { other: 1 } }
        }),
        { handled: true, ignored: true }
    );
    assert.deepEqual(
        applyDocRealtimePayload(docInfo, {
            eventType: 'UPDATE',
            new: { college_id: 'c1', doc_id: 'staff', data: { examStaffData: '[{"email":"a@gvc.edu"}]' } }
        }),
        { handled: true, ignored: false, exists: true, data: { examStaffData: '[{"email":"a@gvc.edu"}]' } }
    );
    assert.deepEqual(
        applyDocRealtimePayload(docInfo, {
            eventType: 'DELETE',
            old: { college_id: 'c1', doc_id: 'staff' }
        }),
        { handled: true, ignored: false, exists: false, data: null }
    );
    assert.deepEqual(
        applyDocRealtimePayload(docInfo, {
            eventType: 'UPDATE',
            new: { college_id: 'c1', doc_id: 'staff' }
        }),
        { handled: false }
    );

    const colInfo = resolveCollectionPath(['colleges', 'c1', 'slots_daily']);
    const shardMap = new Map([
        ['2026-12-09', { id: '2026-12-09', data: { data: '{"09.12.2026 | 10:00 AM":{}}' } }]
    ]);
    const colPatch = applyCollectionRealtimePayloads(shardMap, colInfo, [
        { eventType: 'INSERT', new: { college_id: 'c1', shard_id: '2026-12-10', data: { data: '{"10.12.2026 | 10:00 AM":{}}' } } },
        { eventType: 'DELETE', old: { college_id: 'c1', shard_id: '2026-12-09' } },
        { eventType: 'INSERT', new: { college_id: 'other_college', shard_id: '2026-12-11', data: { data: '{}' } } }
    ]);
    assert.equal(colPatch.needsRefetch, false);
    assert.equal(colPatch.changed, true);
    assert.deepEqual(colPatch.rows.map((r) => r.id), ['2026-12-10']);

    const presenceInfo = resolveCollectionPath(['colleges', 'c1', 'live_presence']);
    const presenceMap = new Map();
    const cutoff = new Date('2026-12-08T10:00:00.000Z');
    const presenceRes = applyCollectionRealtimePayloads(
        presenceMap,
        presenceInfo,
        [
            { eventType: 'INSERT', new: { college_id: 'c1', doc_id: 'active@gvc.edu', data: { email: 'active@gvc.edu', lastSeen: '2026-12-09T10:00:00.000Z', status: 'online' } } },
            { eventType: 'INSERT', new: { college_id: 'c1', doc_id: 'stale@gvc.edu', data: { email: 'stale@gvc.edu', lastSeen: '2026-12-07T10:00:00.000Z', status: 'online' } } }
        ],
        [{ type: 'where', field: 'lastSeen', op: '>', value: cutoff }]
    );
    assert.equal(presenceRes.needsRefetch, false);
    assert.deepEqual(presenceRes.rows.map((r) => r.id), ['active@gvc.edu']);

    const limitedFallback = applyCollectionRealtimePayloads(
        shardMap,
        colInfo,
        [{ eventType: 'DELETE', old: { college_id: 'c1', shard_id: '2026-12-10' } }],
        [{ type: 'limit', count: 10 }]
    );
    assert.equal(limitedFallback.needsRefetch, true);

    const invigSrc = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.js'), 'utf8');
    const bridgeSrc = fs.readFileSync(path.join(path.resolve('.'), 'supabase-bridge.js'), 'utf8');
    assert.match(bridgeSrc, /\bapplyDocRealtimePayload\b/);
    assert.match(bridgeSrc, /\bapplyCollectionRealtimePayloads\b/);
    assert.match(invigSrc, /\bVISIBILITY_PAUSE_GRACE_MS\b/);
    assert.match(invigSrc, /\bPRESENCE_COOLDOWN_MS\b/);
    assert.match(invigSrc, /\bcheckedLegacyShardsColleges\b/);
    assert.match(invigSrc, /\bresumeLivePresenceListener\b/);

    const presenceFnStart = invigSrc.indexOf('function startPresenceAdminListener()');
    const presenceFnEnd = invigSrc.indexOf('window.resumeLivePresenceListener', presenceFnStart);
    assert.ok(presenceFnStart !== -1 && presenceFnEnd > presenceFnStart);
    const presenceFnBody = invigSrc.slice(presenceFnStart, presenceFnEnd);
    assert.equal(presenceFnBody.includes('renderSlotsGridAdmin'), false, 'presence listener must not re-render slots grid');
    assert.match(invigSrc, /\bbuildTeamDeptBadgeHtml\b/);
});

test('getGeneralUnavailabilityOptions hides redundant scheduled sessions and highlights active marks', () => {
    // Only FN slot scheduled -> show AN and Whole Day only
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: true, hasScheduledAN: false }),
        { showFN: false, showAN: true, showWholeDay: true, activeCount: 0, statusLabel: '' }
    );

    // Only AN slot scheduled -> show FN and Whole Day only
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: false, hasScheduledAN: true }),
        { showFN: true, showAN: false, showWholeDay: true, activeCount: 0, statusLabel: '' }
    );

    // Both FN and AN slots scheduled -> Whole Day only (unless one was advance-marked)
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: true, hasScheduledAN: true }),
        { showFN: false, showAN: false, showWholeDay: true, activeCount: 0, statusLabel: '' }
    );

    // No slots scheduled -> show FN, AN, Whole Day
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: false, hasScheduledAN: false }),
        { showFN: true, showAN: true, showWholeDay: true, activeCount: 0, statusLabel: '' }
    );

    // AN advance-marked while FN slot exists -> surface AN status badge and allow toggling AN
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: true, hasScheduledAN: false, anUnavail: true }),
        { showFN: false, showAN: true, showWholeDay: true, activeCount: 1, statusLabel: 'AN Marked' }
    );

    // Whole Day marked -> allow clearing FN/AN/Whole Day cleanly
    assert.deepEqual(
        getGeneralUnavailabilityOptions({ hasScheduledFN: true, hasScheduledAN: false, fnUnavail: true, anUnavail: true, bothUnavail: true }),
        { showFN: true, showAN: true, showWholeDay: true, activeCount: 2, statusLabel: 'Whole Day Marked' }
    );

    const invigSrc = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.js'), 'utf8');
    const invigHtml = fs.readFileSync(path.join(path.resolve('.'), 'invigilation.html'), 'utf8');
    assert.match(invigHtml, /id="general-unavail-modal"/);
    assert.match(invigHtml, /id="day-detail-general-unav-btn"/);
    assert.match(invigSrc, /\bopenGeneralUnavailModal\b/);
    assert.match(invigSrc, /\bgetGeneralUnavailabilityOptions\b/);
    assert.match(invigHtml, /id="session-picker-modal"/);
    assert.match(invigHtml, /id="day-detail-back-picker-btn"/);
    assert.match(invigSrc, /\bresolveDayClickTarget\b/);
});

test('resolveDayClickTarget routes empty days to general unavailability, multi-slot days to picker, and chosen slots to detail', () => {
    assert.deepEqual(
        resolveDayClickTarget({ sessionKeys: [], isRestricted: false }),
        { view: 'general_unavail', sortedKeys: [], targetKey: null }
    );
    assert.deepEqual(
        resolveDayClickTarget({ sessionKeys: [], isRestricted: true }),
        { view: 'locked_empty', sortedKeys: [], targetKey: null }
    );
    assert.deepEqual(
        resolveDayClickTarget({ sessionKeys: ['10.12.2026 | 09:30 AM'] }),
        { view: 'slot_detail', sortedKeys: ['10.12.2026 | 09:30 AM'], targetKey: '10.12.2026 | 09:30 AM' }
    );
    assert.deepEqual(
        resolveDayClickTarget({ sessionKeys: ['10.12.2026 | 01:30 PM', '10.12.2026 | 09:30 AM'] }),
        {
            view: 'picker',
            sortedKeys: ['10.12.2026 | 09:30 AM', '10.12.2026 | 01:30 PM'],
            targetKey: null
        }
    );
    assert.deepEqual(
        resolveDayClickTarget({
            sessionKeys: ['10.12.2026 | 01:30 PM', '10.12.2026 | 09:30 AM'],
            selectedSlotKey: '10.12.2026 | 01:30 PM'
        }),
        {
            view: 'slot_detail',
            sortedKeys: ['10.12.2026 | 09:30 AM', '10.12.2026 | 01:30 PM'],
            targetKey: '10.12.2026 | 01:30 PM'
        }
    );
});

test('applyQueryConstraints supports __name__ primary-key range filtering & ordering for slots_daily windows', () => {
    const records = [
        { id: '2025-11-10', data: { val: 1 } },
        { id: '2026-06-01', data: { val: 2 } },
        { id: '2026-12-01', data: { val: 3 } },
        { id: '2026-12-09', data: { val: 4 } }
    ];

    const completedAy = applyQueryConstraints(records, [
        { type: 'where', field: '__name__', op: '>=', value: '2026-06-01' },
        { type: 'where', field: '__name__', op: '<', value: '2026-12-02' },
        { type: 'orderBy', field: '__name__', direction: 'asc' }
    ]);
    assert.deepEqual(completedAy.map(r => r.id), ['2026-06-01', '2026-12-01']);

    const hotWindow = applyQueryConstraints(records, [
        { type: 'where', field: '__name__', op: '>=', value: '2026-12-02' }
    ]);
    assert.deepEqual(hotWindow.map(r => r.id), ['2026-12-09']);
});

test('buildJsonbSelectClause & reconstructRowFromSelect project lightweight session metadata', () => {
    const clause = buildJsonbSelectClause('session_id', ['date', 'time', 'meta', 'invalid;sql']);
    assert.equal(clause, 'session_id, date:data->date, time:data->time, meta:data->meta');

    const reconstructed = reconstructRowFromSelect(
        {
            session_id: '09.12.2026 | 09:30 AM',
            date: '09.12.2026',
            time: '09:30 AM',
            meta: { studentCount: 320, examTimestamp: 1765238400000 },
            sessionHash: null
        },
        'session_id',
        ['date', 'time', 'meta', 'sessionHash']
    );
    assert.deepEqual(reconstructed, {
        id: '09.12.2026 | 09:30 AM',
        data: {
            date: '09.12.2026',
            time: '09:30 AM',
            meta: { studentCount: 320, examTimestamp: 1765238400000 }
        }
    });
});

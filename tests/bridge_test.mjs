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
    normalizeStoragePath
} from '../supabase-bridge-core.js';

import envHandler from '../api/env.js';
import { isSessionUnlockedForPublic } from '../api/public-seating.js';
import cleanupHandler from '../api/cron/daily-cleanup.js';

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

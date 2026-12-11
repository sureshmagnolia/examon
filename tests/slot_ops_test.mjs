import test from 'node:test';
import assert from 'node:assert/strict';

import {
    applySlotOps,
    computeSlotOps,
    computeAdvanceUnavOps,
    invigItemId,
    slotOp,
    stableStringify,
    describeSlotRejection
} from '../supabase-bridge-core.js';

test('invigItemId normalises emails in strings and objects', () => {
    assert.equal(invigItemId(' Fac1@X.com '), 'fac1@x.com');
    assert.equal(invigItemId({ email: 'A@B.com', reason: 'OD' }), 'a@b.com');
    assert.equal(invigItemId({ t: 1 }), null);
    assert.equal(invigItemId(5), null);
});

test('stableStringify ignores key order', () => {
    assert.equal(stableStringify({ b: 1, a: [1, { d: 2, c: 3 }] }), stableStringify({ a: [1, { c: 3, d: 2 }], b: 1 }));
});

test('applySlotOps: volunteer, exchange takeover and cancel', () => {
    const slot = { required: 2, assigned: ['fac1@x.com'], exchangeRequests: ['fac1@x.com'] };
    const after = applySlotOps(slot, [
        slotOp.arrRemove('assigned', 'FAC1@x.com'),
        slotOp.arrRemove('exchangeRequests', 'fac1@x.com'),
        slotOp.arrAdd('assigned', 'fac3@x.com'),
        slotOp.mapSet('assignmentMeta', 'fac3@x.com', { source: 'EXCHANGE' })
    ]);
    assert.deepEqual(after, {
        required: 2,
        assigned: ['fac3@x.com'],
        exchangeRequests: [],
        assignmentMeta: { 'fac3@x.com': { source: 'EXCHANGE' } }
    });
    assert.deepEqual(slot.assigned, ['fac1@x.com'], 'input is not mutated');
    assert.equal(applySlotOps(slot, [slotOp.deleteSlot()]), null);
});

test('applySlotOps: arr_add replaces an existing entry with the same email', () => {
    const slot = { unavailable: [{ email: 'a@x.com', reason: 'OD' }, 'b@x.com'] };
    const after = applySlotOps(slot, [slotOp.arrAdd('unavailable', { email: 'A@x.com', reason: 'Medical' })]);
    assert.deepEqual(after.unavailable, ['b@x.com', { email: 'A@x.com', reason: 'Medical' }]);
});

test('computeSlotOps produces minimal ops and round-trips through applySlotOps', () => {
    const base = {
        required: 3,
        assigned: ['a@x.com', 'b@x.com'],
        unavailable: [{ email: 'c@x.com', reason: 'OD' }],
        assignmentMeta: { 'a@x.com': { source: 'ADMIN' }, 'b@x.com': { source: 'VOLUNTEER' } },
        allocationLog: [{ t: 1, msg: 'x' }],
        isLocked: true
    };
    const local = JSON.parse(JSON.stringify(base));
    local.assigned = ['b@x.com', 'd@x.com'];
    delete local.assignmentMeta['a@x.com'];
    local.assignmentMeta['d@x.com'] = { source: 'ADMIN' };
    local.unavailable[0].reason = 'Medical';
    local.allocationLog.push({ t: 2, msg: 'y' });
    local.isLocked = false;
    delete local.required;
    local.exchangeRequests = []; // empty default added by UI code: not a change

    const ops = computeSlotOps(base, local);
    assert.deepEqual(ops.map((o) => `${o.op}:${o.field}:${o.id || o.key || ''}`).sort(), [
        'arr_add:allocationLog:',
        'arr_add:assigned:d@x.com',
        'arr_add:unavailable:c@x.com',
        'arr_remove:assigned:a@x.com',
        'map_set:assignmentMeta:d@x.com',
        'map_unset:assignmentMeta:a@x.com',
        'set:isLocked:',
        'unset:required:'
    ]);
    const rebuilt = applySlotOps(base, ops);
    assert.deepEqual(new Set(rebuilt.assigned), new Set(local.assigned));
    assert.deepEqual(rebuilt.assignmentMeta, local.assignmentMeta);
    assert.deepEqual(rebuilt.unavailable, local.unavailable);
    assert.equal(rebuilt.isLocked, false);
    assert.equal('required' in rebuilt, false);
});

test('computeSlotOps merges with concurrent remote changes instead of overwriting them', () => {
    const base = { required: 3, assigned: ['a@x.com'] };
    const mine = { required: 3, assigned: ['a@x.com', 'me@x.com'] };
    const remoteNow = { required: 3, assigned: ['a@x.com', 'other@x.com'] };
    const merged = applySlotOps(remoteNow, computeSlotOps(base, mine));
    assert.deepEqual(merged.assigned, ['a@x.com', 'other@x.com', 'me@x.com']);
});

test('computeSlotOps handles create, delete and no-op', () => {
    assert.deepEqual(computeSlotOps({ a: 1 }, undefined), [{ op: 'delete_slot' }]);
    assert.deepEqual(computeSlotOps(undefined, undefined), []);
    assert.deepEqual(computeSlotOps({ assigned: ['x@y.com'] }, { assigned: ['X@y.com'] }).length, 1,
        'case change of same email re-adds value');
    const created = computeSlotOps(undefined, { required: 2, assigned: [], isLocked: true });
    assert.deepEqual(applySlotOps(undefined, created), { required: 2, isLocked: true });
    assert.deepEqual(computeSlotOps({ required: 2 }, { required: 2 }), []);
});

test('computeAdvanceUnavOps diffs one date by email', () => {
    const base = { FN: [{ email: 'a@x.com', reason: 'OD' }], AN: [] };
    const local = { FN: [], AN: [{ email: 'a@x.com', reason: 'OD' }, 'legacy@x.com'] };
    assert.deepEqual(computeAdvanceUnavOps('20.12.2026', base, local), [
        { op: 'remove', date: '20.12.2026', session: 'FN', id: 'a@x.com' },
        { op: 'add', date: '20.12.2026', session: 'AN', id: 'a@x.com', value: { email: 'a@x.com', reason: 'OD' } },
        { op: 'add', date: '20.12.2026', session: 'AN', id: 'legacy@x.com', value: 'legacy@x.com' }
    ]);
    assert.deepEqual(computeAdvanceUnavOps('d', base, base), []);
});

test('describeSlotRejection explains server rejection codes', () => {
    assert.match(describeSlotRejection('SLOT_FULL'), /filled up/);
    assert.match(describeSlotRejection('WHATEVER'), /WHATEVER/);
});

test('buildRealtimeFilter narrows document listeners to their own row', async () => {
    const { buildRealtimeFilter, resolveDocumentPath, resolveCollectionPath } = await import('../supabase-bridge-core.js');
    assert.equal(buildRealtimeFilter(resolveDocumentPath(['colleges', 'c1', 'system_data', 'slots']), true), 'doc_id=eq.slots');
    assert.equal(buildRealtimeFilter(resolveDocumentPath(['colleges', 'c1']), true), 'id=eq.c1');
    assert.equal(buildRealtimeFilter(resolveCollectionPath(['colleges', 'c1', 'slots_daily']), false), 'college_id=eq.c1');
    // ids with spaces/pipes fall back to the college filter
    assert.equal(buildRealtimeFilter(resolveDocumentPath(['colleges', 'c1', 'sessions', '15.12.2026 | 09:30 AM']), true), 'college_id=eq.c1');
});

test('daily cleanup retention helpers', async () => {
    const { retentionDays, pruneOlderThan } = await import('../api/cron/daily-cleanup.js');
    assert.equal(retentionDays(undefined, 365), 365);
    assert.equal(retentionDays('90', 365), 90);
    assert.equal(retentionDays('0', 365), 0);
    assert.equal(retentionDays('abc', 365), 365);

    const calls = [];
    const fake = {
        from(table) {
            return {
                delete(opts) { calls.push(['delete', table, opts]); return this; },
                lt(col, val) { calls.push(['lt', col, val]); return Promise.resolve({ error: null, count: 7 }); }
            };
        }
    };
    const now = new Date('2026-12-10T00:00:00Z');
    assert.equal(await pruneOlderThan(fake, 'activity_logs', 't', 365, now), 7);
    assert.deepEqual(calls[1], ['lt', 't', '2025-12-10T00:00:00.000Z']);
    assert.equal(await pruneOlderThan(fake, 'activity_logs', 't', 0, now), 0, 'disabled');
});

for (const [cssFile, cfg] of [['invigilation.tailwind.css', 'tailwind.invigilation.config.cjs'], ['examflow.tailwind.css', 'tailwind.examflow.config.cjs']])
test(`${cssFile} is up to date with the Tailwind classes in the source`, async (t) => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const bin = path.resolve('node_modules/.bin/tailwindcss');
    if (!fs.existsSync(bin)) return t.skip('tailwindcss not installed (npm install)');
    const out = path.join(os.tmpdir(), `examon-tw-${process.pid}.css`);
    execFileSync(bin, ['-c', cfg, '-i', 'styles/tailwind-input.css', '-o', out, '--minify'], { stdio: 'ignore' });
    const fresh = fs.readFileSync(out, 'utf8');
    fs.unlinkSync(out);
    assert.equal(fresh, fs.readFileSync(cssFile, 'utf8'), `Run \`npm run build:css\` and commit ${cssFile}`);
});

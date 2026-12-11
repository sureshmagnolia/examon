import test from 'node:test';
import assert from 'node:assert/strict';
import {
    compileMergeOps, applySentinelsAndMerge, docCacheKey, pickFields, publicSeatingCollegeFilter,
    arrayUnion, arrayRemove, deleteField, serverTimestamp
} from '../supabase-bridge-core.js';

test('compileMergeOps: nested maps, sentinels and email lists', () => {
    const ops = compileMergeOps({
        a: { b: 1, c: deleteField() },
        admins: arrayUnion('X@y.com'),
        gone: arrayRemove(2),
        at: serverTimestamp()
    }, { nowIso: 'T' });
    assert.deepEqual(ops, [
        { o: 'obj', p: ['a'] },
        { o: 'set', p: ['a', 'b'], v: 1 },
        { o: 'unset', p: ['a', 'c'] },
        { o: 'union', p: ['admins'], v: ['X@y.com'], ci: true },
        { o: 'remove', p: ['gone'], v: [2] },
        { o: 'set', p: ['at'], v: 'T' }
    ]);
});

test('compileMergeOps: dotted keys are paths only for updateDoc', () => {
    assert.deepEqual(compileMergeOps({ 'x.y': 1 }, { isUpdate: true }), [{ o: 'set', p: ['x', 'y'], v: 1 }]);
    assert.deepEqual(compileMergeOps({ 'x.y': 1 }, { isUpdate: false }), [{ o: 'set', p: ['x.y'], v: 1 }]);
});

test('browser merge de-duplicates arrayUnion values inside a new parent (same as the server)', () => {
    const out = applySentinelsAndMerge({ m: 5 }, { m: { l: arrayUnion(1, 1, 2) } }, { merge: true, nowIso: 'T' });
    assert.deepEqual(out, { m: { l: [1, 2] } });
});

test('doc cache keys separate users, colleges and projections', () => {
    const info = { table: 'college_system_data', collegeId: 'c1', docId: 'settings' };
    const k1 = docCacheKey('a@x.com', info);
    assert.notEqual(k1, docCacheKey('b@x.com', info));
    assert.notEqual(k1, docCacheKey('a@x.com', { ...info, collegeId: 'c2' }));
    assert.notEqual(k1, docCacheKey('a@x.com', info, ['x']));
    assert.equal(docCacheKey('a', info, ['y', 'x']), docCacheKey('a', info, ['x', 'y']));
    assert.equal(docCacheKey('a', { table: 'colleges', collegeId: 'c1', docId: 'c1' }), 'a|colleges||c1|');
});

test('pickFields and public seating filter', () => {
    assert.deepEqual(pickFields({ a: 1, b: 2, isChunked: false }, ['isChunked', 'missing']), { isChunked: false });
    assert.equal(publicSeatingCollegeFilter('c1'), 'college_id.eq.c1,data->>collegeId.eq.c1');
    assert.equal(publicSeatingCollegeFilter('a,b'), null);
    assert.equal(publicSeatingCollegeFilter(5), null);
});

// Checks that the server merge (public.bridge_apply_merge_ops over compileMergeOps)
// gives exactly the same document as the browser merge (applySentinelsAndMerge)
// for random documents and random setDoc-merge / updateDoc patches.
// Usage: node tests/sql/merge_parity.mjs <database>   (database must have migration 003 loaded)
import { execFileSync } from 'node:child_process';
import {
    applySentinelsAndMerge, compileMergeOps, stableStringify,
    arrayUnion, arrayRemove, deleteField, serverTimestamp
} from '../../supabase-bridge-core.js';

const db = process.argv[2] || 'examon_merge_parity';
const N = Number(process.env.CASES || 2000);
let seed = 11;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >>> 8) % n; };
const keys = ['a', 'b', 'c', 'admins', 'allowedUsers', 'meta', 'list'];
const emails = ['A@x.com', 'a@x.com', 'b@x.com', ' B@X.com ', 'c@x.com'];

const randScalar = () => [1, 2, 'x', 'y', true, null, 0][rnd(7)];
const randArray = () => Array.from({ length: rnd(4) }, () => (rnd(3) === 0 ? { k: rnd(3) } : rnd(2) ? emails[rnd(5)] : rnd(4)));
const randValue = (depth) => {
    const r = rnd(depth > 2 ? 3 : 5);
    if (r === 0) return randScalar();
    if (r === 1) return randArray();
    if (r === 2) return emails[rnd(5)];
    return randObject(depth + 1);
};
const randObject = (depth = 0) => {
    const o = {};
    for (let i = rnd(4); i > 0; i--) o[keys[rnd(keys.length)]] = randValue(depth);
    return o;
};
const randPatchValue = (depth) => {
    switch (rnd(depth > 2 ? 6 : 8)) {
        case 0: return deleteField();
        case 1: return serverTimestamp();
        case 2: return arrayUnion(...randArray(), emails[rnd(5)]);
        case 3: return arrayRemove(emails[rnd(5)], rnd(4), { k: rnd(3) });
        case 4: return randScalar();
        case 5: return randArray();
        default: return randPatch(depth + 1);
    }
};
const randPatch = (depth = 0) => {
    const p = {};
    for (let i = rnd(4) + (depth === 0 ? 1 : 0); i > 0; i--) p[keys[rnd(keys.length)]] = randPatchValue(depth);
    return p;
};

const nowIso = '2026-12-11T00:00:00.000Z';
const cases = [];
for (let i = 0; i < N; i++) {
    const existing = rnd(8) === 0 ? null : randObject();
    const isUpdate = rnd(2) === 0;
    const patch = randPatch();
    if (isUpdate && rnd(2)) patch[`${keys[rnd(3)]}.${keys[rnd(keys.length)]}`] = randPatchValue(1);
    const js = applySentinelsAndMerge(existing, patch, { merge: true, isUpdate, nowIso });
    const ops = compileMergeOps(patch, { isUpdate, nowIso });
    cases.push({ existing, ops, js: JSON.parse(JSON.stringify(js)) });
}

const lit = (v) => `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
let mismatches = 0;
for (let start = 0; start < cases.length; start += 500) {
    const slice = cases.slice(start, start + 500);
    const values = slice.map((c, j) => `(${start + j}, ${c.existing === null ? 'null::jsonb' : lit(c.existing)}, ${lit(c.ops)})`).join(',\n');
    const sql = `select i, public.bridge_apply_merge_ops(d, o)::text from (values ${values}) v(i, d, o) order by i;`;
    const out = execFileSync('psql', ['-qAt', '-F', '\t', '-d', db, '-c', sql], { encoding: 'utf8', maxBuffer: 1 << 26 });
    out.trim().split('\n').forEach((line) => {
        const [i, txt] = line.split('\t');
        const c = cases[Number(i)];
        if (stableStringify(JSON.parse(txt)) !== stableStringify(c.js)) {
            mismatches++;
            if (mismatches < 4) console.error('MISMATCH', i, JSON.stringify(c.existing), JSON.stringify(c.ops), '\nsql', txt, '\njs ', JSON.stringify(c.js));
        }
    });
}
console.log(`merge parity: ${cases.length} cases, ${mismatches} mismatches`);
process.exit(mismatches ? 1 : 0);

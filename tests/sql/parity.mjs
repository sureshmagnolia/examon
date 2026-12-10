// Checks that the browser mirror (applySlotOps) and the SQL function
// (public.invig_apply_ops_to_slot) produce identical slots for random edits.
// Usage: node tests/sql/parity.mjs <database>   (needs psql on PATH)
import { execFileSync } from 'node:child_process';
import { applySlotOps, computeSlotOps, stableStringify } from '../../supabase-bridge-core.js';

const db = process.argv[2] || 'examon_parity';
const emails = ['a@x.com', 'B@x.com', 'c@x.com', 'd@x.com', 'e@x.com'];
let seed = 7;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
const pick = (arr, k) => arr.filter(() => rnd(2) === 0).slice(0, k);
const randSlot = () => {
    const s = { required: rnd(5), assigned: pick(emails, 4), isLocked: rnd(2) === 0 };
    if (rnd(2)) s.exchangeRequests = pick(s.assigned, 2);
    if (rnd(2)) s.unavailable = pick(emails, 2).map((e) => (rnd(2) ? e : { email: e, reason: ['OD', 'DL'][rnd(2)] }));
    if (rnd(2)) s.assignmentMeta = Object.fromEntries(pick(emails, 3).map((e) => [e, { source: ['ADMIN', 'VOLUNTEER'][rnd(2)] }]));
    if (rnd(2)) s.allocationLog = [{ t: rnd(9), m: 'x' }];
    if (rnd(3) === 0) delete s.required;
    return s;
};

const cases = [];
for (let i = 0; i < 200; i++) {
    const base = rnd(10) === 0 ? undefined : randSlot();
    const local = rnd(15) === 0 ? undefined : randSlot();
    const remote = base === undefined ? undefined : (rnd(2) ? randSlot() : base);
    const ops = computeSlotOps(base, local);
    if (ops.length === 0) continue;
    cases.push({ remote, ops, js: applySlotOps(remote, ops) });
}

const values = cases.map((c, i) => `(${i}, ${c.remote === undefined ? 'null' : `'${JSON.stringify(c.remote).replace(/'/g, "''")}'::jsonb`}, '${JSON.stringify(c.ops).replace(/'/g, "''")}'::jsonb)`).join(',\n');
const sql = `select i, public.invig_apply_ops_to_slot(s, o)::text from (values ${values}) v(i, s, o) order by i;`;
const out = execFileSync('psql', ['-qAt', '-F', '\t', '-d', db, '-c', sql], { encoding: 'utf8', maxBuffer: 1 << 26 });
let mismatches = 0;
out.trim().split('\n').forEach((line) => {
    const [i, txt] = line.split('\t');
    const sqlVal = txt ? JSON.parse(txt) : null;
    const jsVal = cases[Number(i)].js;
    if (stableStringify(sqlVal) !== stableStringify(jsVal)) {
        mismatches++;
        if (mismatches < 4) console.error('MISMATCH', i, JSON.stringify(cases[Number(i)].ops), '\nsql', txt, '\njs ', JSON.stringify(jsVal));
    }
});
console.log(`parity: ${cases.length} cases, ${mismatches} mismatches`);
process.exit(mismatches ? 1 : 0);

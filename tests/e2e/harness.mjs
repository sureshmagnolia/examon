// Shared E2E harness: a PostgREST-like executor that runs every browser query as
// the signed-in user in real Postgres (RLS applies), plus a static file server.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pg = require('pg');

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const pool = new pg.Pool({ database: process.env.PGDATABASE || 'examon_e2e', max: 20 });
const IDENT = /^[a-z_][a-z0-9_]*$/;

export async function asUser(email, fn) {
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

export async function runQuery(email, q) {
    if (!IDENT.test(q.table)) throw new Error('bad table');
    const params = [];
    const where = (q.filters || []).map(([c, op, v]) => {
        if (op === 'or') {
            // PostgREST or=(col.eq.val,data->>key.eq.val) subset
            const parts = String(v).split(',').map((term) => {
                const m = term.match(/^([a-z_]+)(?:->>([A-Za-z0-9_]+))?\.eq\.(.*)$/);
                if (!m || !IDENT.test(m[1])) throw new Error('bad or filter');
                params.push(m[3]);
                return m[2] ? `${m[1]}->>'${m[2]}' = $${params.length}` : `${m[1]} = $${params.length}`;
            });
            return `(${parts.join(' or ')})`;
        }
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

export async function runRpc(email, fn, args) {
    if (!/^(invig|bridge)_[a-z_]+$/.test(fn)) throw new Error('rpc not allowed in harness');
    const names = Object.keys(args).filter((k) => IDENT.test(k));
    const sql = `select public.${fn}(${names.map((k, i) => `${k} := $${i + 1}`).join(', ')}) as r`;
    // Like PostgREST: a list of strings goes to a text[] parameter, other objects to jsonb.
    const isTextList = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
    const vals = names.map((k) => (args[k] !== null && typeof args[k] === 'object' && !isTextList(args[k]) ? JSON.stringify(args[k]) : args[k]));
    return asUser(email, async (c) => (await c.query(sql, vals)).rows[0].r);
}

// Shapes a Postgres error like PostgREST does (a missing function is 404 / PGRST202).
export function pgRpcError(e) {
    if (e.code === '42883') return { data: null, error: { message: `Could not find the function ${e.message}`, code: 'PGRST202' }, status: 404 };
    return { data: null, error: { message: e.message, code: e.code || '' }, status: 400 };
}

// ---------- Static server ----------
export async function startServer() {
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
return { server, base: `http://127.0.0.1:${server.address().port}` };
}


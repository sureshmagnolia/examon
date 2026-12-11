// Browser-side stand-in for @supabase/supabase-js used ONLY by the E2E harness.
// Every query/RPC is forwarded to the Node test runner (window.__pgQuery /
// window.__pgRpc), which executes it in real Postgres as the signed-in user,
// with RLS and the invig_* functions from supabase/migrations applied.
class Query {
    constructor(table) {
        this.q = { table, kind: 'select', sel: '*', filters: [], mods: {} };
    }
    select(cols) { if (this.q.kind === 'select') this.q.sel = cols || '*'; return this; }
    eq(c, v) { this.q.filters.push([c, '=', v]); return this; }
    gte(c, v) { this.q.filters.push([c, '>=', v]); return this; }
    gt(c, v) { this.q.filters.push([c, '>', v]); return this; }
    lte(c, v) { this.q.filters.push([c, '<=', v]); return this; }
    lt(c, v) { this.q.filters.push([c, '<', v]); return this; }
    in(c, v) { this.q.filters.push([c, 'in', v]); return this; }
    or(expr) { this.q.filters.push(['__or__', 'or', expr]); return this; }
    order(c, o = {}) { this.q.mods.order = [c, o.ascending !== false]; return this; }
    limit(n) { this.q.mods.limit = n; return this; }
    maybeSingle() { this.q.mods.single = true; return this; }
    upsert(rows, o = {}) { Object.assign(this.q, { kind: 'upsert', rows: [].concat(rows), onConflict: o.onConflict }); return this; }
    insert(rows) { Object.assign(this.q, { kind: 'insert', rows: [].concat(rows) }); return this; }
    update(row) { Object.assign(this.q, { kind: 'update', row }); return this; }
    delete() { this.q.kind = 'delete'; return this; }
    then(resolve, reject) { return window.__pgQuery(this.q).then(resolve, reject); }
}

// Realtime: handlers are recorded so the harness can deliver postgres_changes
// payloads (window.__rtDeliver) the way Supabase Realtime would.
window.__rtHandlers = window.__rtHandlers || [];
window.__rtDeliver = (table, row) => {
    window.__rtHandlers.forEach((h) => {
        if (h.removed || h.cfg.table !== table) return;
        if (h.cfg.filter) {
            const [col, val] = h.cfg.filter.split('=eq.');
            if (String(row[col]) !== val) return;
        }
        h.cb({ eventType: 'UPDATE', new: row, old: {} });
    });
};

export function createClient() {
    const makeChannel = () => {
        const ch = {
            handlers: [],
            on(_type, cfg, cb) { const h = { cfg, cb }; ch.handlers.push(h); window.__rtHandlers.push(h); return ch; },
            subscribe() { return ch; },
            unsubscribe() {}
        };
        return ch;
    };
    return {
        auth: {
            async getSession() { return { data: { session: window.__E2E_SESSION__ || null }, error: null }; },
            onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
            async signOut() { return { error: null }; },
            async signInWithOAuth() { return { error: null }; }
        },
        from(table) { return new Query(table); },
        rpc(fn, params) { return window.__pgRpc(fn, params || {}); },
        channel() { return makeChannel(); },
        removeChannel(ch) { (ch?.handlers || []).forEach((h) => { h.removed = true; }); },
        storage: {
            from() {
                const ok = async () => ({ data: null, error: null });
                return { upload: ok, download: ok, remove: ok, list: async () => ({ data: [], error: null }) };
            }
        }
    };
}

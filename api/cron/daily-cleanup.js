import { createAdminClient } from '../../lib/supabase-admin.mjs';

function parseSessionDateIST(sessionKey) {
    try {
        const [dRaw] = String(sessionKey || '').split('|');
        const clean = (dRaw || '').trim().replace(/-/g, '.');
        const parts = clean.split('.').map(Number);
        if (parts.length < 3) return null;
        let [d, m, y] = parts;
        if (y < 100) y += 2000;
        const dt = new Date(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T00:00:00+05:30`);
        return Number.isNaN(dt.getTime()) ? null : dt;
    } catch {
        return null;
    }
}

function getMidnightIST(now = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    const ymd = fmt.format(now);
    return new Date(`${ymd}T00:00:00+05:30`);
}

export function retentionDays(raw, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

// Deletes rows older than `days` (0 disables). Returns the number of rows removed.
export async function pruneOlderThan(supabase, table, column, days, now = new Date()) {
    if (!days) return 0;
    const cutoff = new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString();
    const { error, count } = await supabase
        .from(table)
        .delete({ count: 'exact' })
        .lt(column, cutoff);
    if (error) {
        console.warn(`Retention prune skipped for ${table}:`, error.message);
        return 0;
    }
    return count || 0;
}

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    res.setHeader('Cache-Control', 'no-store, max-age=0');

    const cronSecret = (process.env.CRON_SECRET || '').trim();
    if (cronSecret) {
        const authHeader = req.headers?.authorization || '';
        if (authHeader !== `Bearer ${cronSecret}`) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }
    }

    try {
        const supabase = createAdminClient(process.env);
        const now = new Date();
        const todayMidnight = getMidnightIST(now);

        // 1. Lightweight college check (guarantees real Postgres query even if no public seating exists).
        const { data: colleges, error: colErr } = await supabase
            .from('colleges')
            .select('id')
            .limit(10);

        if (colErr) throw colErr;

        // 2. Prune expired public_seating session documents prior to today IST.
        //    Only the small index documents (with a `sessions` map, no `students`) are
        //    downloaded — the large per-session student documents stay in the database.
        const { data: allPublicDocs, error: pubErr } = await supabase
            .from('public_seating')
            .select('doc_id, college_id, data')
            .not('data->sessions', 'is', null)
            .is('data->students', null);

        if (pubErr) throw pubErr;

        let cleanedSessions = 0;
        for (const row of allPublicDocs || []) {
            const data = row.data || {};
            const isIndexDoc = row.doc_id === row.college_id || (!!data.sessions && !data.students);
            if (!isIndexDoc || !data.sessions) continue;

            const nextSessions = { ...data.sessions };
            const expiredDocIds = [];

            for (const [sKey, meta] of Object.entries(nextSessions)) {
                const sessionDate = parseSessionDateIST(sKey);
                if (sessionDate && sessionDate < todayMidnight) {
                    if (meta?.docId) expiredDocIds.push(meta.docId);
                    delete nextSessions[sKey];
                }
            }

            if (expiredDocIds.length > 0) {
                await supabase
                    .from('public_seating')
                    .delete()
                    .in('doc_id', expiredDocIds);

                await supabase
                    .from('public_seating')
                    .update({
                        data: { ...data, sessions: nextSessions },
                        updated_at: now.toISOString()
                    })
                    .eq('doc_id', row.doc_id);

                cleanedSessions += expiredDocIds.length;
            }
        }

        // 3. Retention: keep the free-tier database small (500 MB limit).
        const prunedLogs = await pruneOlderThan(supabase, 'activity_logs', 't', retentionDays(process.env.LOG_RETENTION_DAYS, 365), now);
        const prunedPresence = await pruneOlderThan(supabase, 'live_presence', 'last_seen', retentionDays(process.env.PRESENCE_RETENTION_DAYS, 30), now);

        res.status(200).json({
            ok: true,
            checkedColleges: (colleges || []).length,
            cleanedSessions,
            prunedLogs,
            prunedPresence,
            timestamp: now.toISOString()
        });
    } catch (err) {
        console.error('Daily cleanup cron error:', err);
        res.status(500).json({ ok: false, error: err.message });
    }
}

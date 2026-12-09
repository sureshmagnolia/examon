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
        const { data: allPublicDocs, error: pubErr } = await supabase
            .from('public_seating')
            .select('doc_id, college_id, data');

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

        res.status(200).json({
            ok: true,
            checkedColleges: (colleges || []).length,
            cleanedSessions,
            timestamp: now.toISOString()
        });
    } catch (err) {
        console.error('Daily cleanup cron error:', err);
        res.status(500).json({ ok: false, error: err.message });
    }
}

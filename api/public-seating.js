import { createAdminClient } from '../lib/supabase-admin.mjs';

function parseSessionTimeIST(label) {
    try {
        const [dRaw, tRaw] = String(label || '').split('|').map((s) => s.trim());
        if (!dRaw || !tRaw) return null;
        const cleanDate = dRaw.replace(/-/g, '.');
        const parts = cleanDate.split('.').map(Number);
        if (parts.length < 3) return null;
        let [d, m, y] = parts;
        if (y < 100) y += 2000;
        const match = tRaw.toUpperCase().match(/(\d{1,2})[:.](\d{2})\s*(AM|PM)?/);
        if (!match) return null;
        let hours = parseInt(match[1], 10);
        const minutes = parseInt(match[2], 10);
        const mod = match[3];
        if (mod === 'PM' && hours < 12) hours += 12;
        if (mod === 'AM' && hours === 12) hours = 0;
        const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+05:30`;
        const dt = new Date(iso);
        return Number.isNaN(dt.getTime()) ? null : dt;
    } catch {
        return null;
    }
}

function getTodayDDMMYYYYIST(now = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
    const parts = {};
    fmt.formatToParts(now).forEach((p) => {
        parts[p.type] = p.value;
    });
    return `${parts.day}${parts.month}${parts.year}`;
}

export function isSessionUnlockedForPublic(indexData, docId, now = new Date()) {
    if (!indexData || typeof indexData !== 'object') {
        return { unlocked: false, reason: 'missing_index' };
    }
    const gateRaw = indexData.gateMinutes;
    if (gateRaw === 'locked' || gateRaw === -1 || gateRaw === '-1') {
        return { unlocked: false, reason: 'admin_locked' };
    }
    const gateMins = Math.max(5, parseInt(gateRaw, 10) || 45);
    const sessions = indexData.sessions || {};
    const entry = Object.entries(sessions).find(([, meta]) => meta && meta.docId === docId);
    if (!entry) {
        return { unlocked: false, reason: 'session_not_indexed' };
    }
    const sessionTime = parseSessionTimeIST(entry[0]);
    if (!sessionTime) {
        return { unlocked: false, reason: 'invalid_session_time' };
    }
    const unlockAt = sessionTime.getTime() - gateMins * 60 * 1000;
    return {
        unlocked: now.getTime() >= unlockAt,
        unlockAt,
        gateMinutes: gateMins
    };
}

export default async function handler(req, res) {
    if (req.method !== 'GET') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    const rawDocId = String(req.query?.docId || '').trim();
    const rawRegNo = String(req.query?.regNo || '').trim().toUpperCase();
    const testPass = String(req.query?.testPass || '').trim();

    if (!rawDocId) {
        res.status(400).json({ error: 'Missing docId' });
        return;
    }

    try {
        const supabase = createAdminClient(process.env);
        let targetDocId = rawDocId;

        // Single-college convenience: allow 'default' to resolve the single index doc.
        if (targetDocId === 'default') {
            const defaultCid = (process.env.EXAMON_COLLEGE_ID || '').trim();
            if (defaultCid) {
                targetDocId = defaultCid;
            } else {
                const { data: idxRows } = await supabase
                    .from('public_seating')
                    .select('doc_id, college_id')
                    .limit(50);
                const indexDoc = (idxRows || []).find((r) => r.doc_id === r.college_id) || (idxRows || [])[0];
                if (!indexDoc) {
                    res.status(404).json({ exists: false });
                    return;
                }
                targetDocId = indexDoc.doc_id;
            }
        }

        const { data: row, error } = await supabase
            .from('public_seating')
            .select('doc_id, college_id, data')
            .eq('doc_id', targetDocId)
            .maybeSingle();

        if (error) {
            throw error;
        }
        if (!row) {
            res.status(404).json({ exists: false });
            return;
        }

        const docData = row.data || {};
        const isIndexDoc = row.doc_id === row.college_id || (!!docData.sessions && !docData.students);

        if (isIndexDoc) {
            res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=30');
            res.status(200).json({ exists: true, id: row.doc_id, data: docData });
            return;
        }

        // Session seating document: never expose entire student cohort to anonymous callers.
        if (!rawRegNo) {
            res.status(400).json({ error: 'regNo is required for session seating lookup' });
            return;
        }

        const isAdminPreview = testPass && testPass === getTodayDDMMYYYYIST();

        if (!isAdminPreview) {
            const cid = row.college_id || docData.collegeId || targetDocId.split('_')[0];
            const { data: indexRow } = await supabase
                .from('public_seating')
                .select('data')
                .eq('doc_id', cid)
                .maybeSingle();

            const gateCheck = isSessionUnlockedForPublic(indexRow?.data, targetDocId, new Date());
            if (!gateCheck.unlocked) {
                res.setHeader('Cache-Control', 'public, s-maxage=5, stale-while-revalidate=10');
                res.status(200).json({
                    exists: true,
                    id: row.doc_id,
                    locked: true,
                    reason: gateCheck.reason,
                    data: { collegeId: row.college_id || docData.collegeId || '', students: {} }
                });
                return;
            }
            res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=20');
        } else {
            res.setHeader('Cache-Control', 'no-store, max-age=0');
        }

        const studentsMap = docData.students || {};
        const scribeMap = docData.scribeAllotment || {};
        const filteredStudents = studentsMap[rawRegNo] ? { [rawRegNo]: studentsMap[rawRegNo] } : {};
        const filteredScribes = scribeMap[rawRegNo] ? { [rawRegNo]: scribeMap[rawRegNo] } : {};

        res.status(200).json({
            exists: true,
            id: row.doc_id,
            data: {
                collegeId: row.college_id || docData.collegeId || '',
                students: filteredStudents,
                ...(Object.keys(filteredScribes).length > 0 ? { scribeAllotment: filteredScribes } : {})
            }
        });
    } catch (err) {
        console.error('public-seating API error:', err);
        res.status(500).json({ error: 'Failed to load public seating' });
    }
}

import fs from 'node:fs';
import path from 'node:path';
import { createAdminClient } from '../lib/supabase-admin.mjs';
import { parseImageDataUrl } from '../supabase-bridge-core.js';

export function resolveLogoFallbackFile(fallbackParam) {
    return fallbackParam === 'student' ? 'CollegeLogo2.png' : 'CollegeLogo.png';
}

async function fetchStoredCollegeLogo(supabase, rawCollegeId) {
    let cid = String(rawCollegeId || '').trim();
    if (!cid || cid === 'default') {
        cid = (process.env.EXAMON_COLLEGE_ID || '').trim();
    }

    if (!cid) {
        const { data: firstCollege } = await supabase
            .from('colleges')
            .select('id, data')
            .limit(1)
            .maybeSingle();
        if (firstCollege?.data?.examCollegeLogo) {
            return firstCollege.data.examCollegeLogo;
        }
        cid = firstCollege?.id || '';
    }

    if (cid) {
        const { data: collegeRow } = await supabase
            .from('colleges')
            .select('data')
            .eq('id', cid)
            .maybeSingle();
        if (collegeRow?.data?.examCollegeLogo) {
            return collegeRow.data.examCollegeLogo;
        }

        const { data: settingsRow } = await supabase
            .from('college_system_data')
            .select('data')
            .eq('college_id', cid)
            .eq('doc_id', 'settings')
            .maybeSingle();
        if (settingsRow?.data?.examCollegeLogo) {
            return settingsRow.data.examCollegeLogo;
        }

        const { data: publicRow } = await supabase
            .from('public_seating')
            .select('data')
            .eq('doc_id', cid)
            .maybeSingle();
        if (publicRow?.data?.collegeLogo) {
            return publicRow.data.collegeLogo;
        }
    } else {
        const { data: publicRows } = await supabase
            .from('public_seating')
            .select('doc_id, college_id, data')
            .limit(20);
        const match = (publicRows || []).find((r) => r?.data?.collegeLogo);
        if (match?.data?.collegeLogo) {
            return match.data.collegeLogo;
        }
    }

    return null;
}

export default async function handler(req, res) {
    if (req.method !== 'GET') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    const fallbackFile = resolveLogoFallbackFile(req.query?.fallback);
    const hasVersion = Boolean(String(req.query?.v || '').trim());
    const cacheHeader = hasVersion
        ? 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800'
        : 'public, max-age=60, s-maxage=60, stale-while-revalidate=300';

    let rawLogo = null;
    try {
        const supabase = createAdminClient(process.env);
        rawLogo = await fetchStoredCollegeLogo(supabase, req.query?.id);
    } catch (err) {
        console.warn('college-logo lookup warning:', err?.message || err);
    }

    const parsed = parseImageDataUrl(rawLogo);
    if (parsed) {
        const buf = Buffer.from(parsed.base64, 'base64');
        res.setHeader('Content-Type', parsed.mime);
        res.setHeader('Cache-Control', cacheHeader);
        res.status(200).send(buf);
        return;
    }

    const diskPath = path.resolve(process.cwd(), fallbackFile);
    if (fs.existsSync(diskPath)) {
        const fileBuf = fs.readFileSync(diskPath);
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
        res.status(200).send(fileBuf);
        return;
    }

    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
    res.setHeader('Location', `/${fallbackFile}`);
    res.status(307).end();
}

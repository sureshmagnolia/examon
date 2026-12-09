import { createAdminClient } from '../lib/supabase-admin.mjs';

const BUILTIN_SUPER_ADMIN = 'sureshmagnolia@gmail.com';

function parseEmailList(raw) {
    return String(raw || '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
}

function addEmailUnique(list, email) {
    const arr = Array.isArray(list) ? [...list] : [];
    if (!arr.some((item) => String(item || '').trim().toLowerCase() === email)) {
        arr.push(email);
    }
    return arr;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    res.setHeader('Cache-Control', 'no-store, max-age=0');

    const authHeader = req.headers?.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
        res.status(401).json({ error: 'Missing bearer token' });
        return;
    }

    try {
        const supabase = createAdminClient(process.env);
        const { data: userData, error: authErr } = await supabase.auth.getUser(token);
        if (authErr || !userData?.user?.email) {
            res.status(401).json({ error: 'Invalid session token' });
            return;
        }

        const email = userData.user.email.trim().toLowerCase();
        const configuredAdmins = parseEmailList(process.env.ADMIN_EMAIL);
        const isConfiguredAdmin = configuredAdmins.includes(email);
        const isBuiltinSuper = email === BUILTIN_SUPER_ADMIN;

        if (!isConfiguredAdmin && !isBuiltinSuper) {
            res.status(200).json({ ok: true, bootstrapped: false });
            return;
        }

        // 1. Ensure whitelist includes configured admin emails so createNewCollege is allowed.
        const { data: wlRow } = await supabase
            .from('global_settings')
            .select('data')
            .eq('doc_id', 'whitelist')
            .maybeSingle();

        const wlData = wlRow?.data && typeof wlRow.data === 'object' ? { ...wlRow.data } : {};
        const nextEmails = addEmailUnique(wlData.emails, email);
        if (JSON.stringify(nextEmails) !== JSON.stringify(wlData.emails || [])) {
            wlData.emails = nextEmails;
            await supabase.from('global_settings').upsert({
                doc_id: 'whitelist',
                data: wlData,
                updated_at: new Date().toISOString()
            });
        }

        // 2. If configured via ADMIN_EMAIL, ensure super_admins & single existing college include it.
        if (isConfiguredAdmin) {
            const { data: saRow } = await supabase
                .from('global_settings')
                .select('data')
                .eq('doc_id', 'super_admins')
                .maybeSingle();

            const saData = saRow?.data && typeof saRow.data === 'object' ? { ...saRow.data } : {};
            const nextSuper = addEmailUnique(saData.emails, email);
            if (JSON.stringify(nextSuper) !== JSON.stringify(saData.emails || [])) {
                saData.emails = nextSuper;
                await supabase.from('global_settings').upsert({
                    doc_id: 'super_admins',
                    data: saData,
                    updated_at: new Date().toISOString()
                });
            }

            if (process.env.AUTO_LINK_ADMIN !== 'false') {
                const { data: colleges } = await supabase
                    .from('colleges')
                    .select('id, data')
                    .limit(2);

                if (Array.isArray(colleges) && colleges.length === 1) {
                    const col = colleges[0];
                    const cData = col.data && typeof col.data === 'object' ? { ...col.data } : {};
                    const nextAllowed = addEmailUnique(cData.allowedUsers, email);
                    const nextAdmins = addEmailUnique(cData.admins, email);
                    if (
                        nextAllowed.length !== (cData.allowedUsers || []).length ||
                        nextAdmins.length !== (cData.admins || []).length
                    ) {
                        cData.allowedUsers = nextAllowed;
                        cData.admins = nextAdmins;
                        await supabase
                            .from('colleges')
                            .update({ data: cData, updated_at: new Date().toISOString() })
                            .eq('id', col.id);
                    }
                }
            }
        }

        res.status(200).json({ ok: true, bootstrapped: true, email });
    } catch (err) {
        console.error('Bootstrap error:', err);
        res.status(500).json({ error: 'Bootstrap failed' });
    }
}

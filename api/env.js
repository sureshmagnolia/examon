import { getPublicSupabaseConfig } from '../lib/supabase-admin.mjs';

export default function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    const config = getPublicSupabaseConfig(process.env);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, max-age=0');

    if (req.method === 'HEAD') {
        res.status(200).end();
        return;
    }

    res.status(200).send(`window.__EXAMON_CONFIG__ = ${JSON.stringify(config)};`);
}

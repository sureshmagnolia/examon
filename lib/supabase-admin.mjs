import { createClient } from '@supabase/supabase-js';

/**
 * Resolve public Supabase settings from Vercel Marketplace or manual env vars.
 */
export function getPublicSupabaseConfig(env = process.env) {
    const supabaseUrl = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
    const supabaseAnonKey = (
        env.SUPABASE_PUBLISHABLE_KEY ||
        env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
        env.SUPABASE_ANON_KEY ||
        env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        ''
    ).trim();
    const defaultCollegeId = (env.EXAMON_COLLEGE_ID || '').trim();
    return { supabaseUrl, supabaseAnonKey, defaultCollegeId };
}

/**
 * Resolve privileged Supabase credentials for Vercel Serverless routes.
 */
export function getAdminSupabaseConfig(env = process.env) {
    const { supabaseUrl, supabaseAnonKey, defaultCollegeId } = getPublicSupabaseConfig(env);
    const supabaseSecretKey = (
        env.SUPABASE_SECRET_KEY ||
        env.SUPABASE_SERVICE_ROLE_KEY ||
        ''
    ).trim();
    return { supabaseUrl, supabaseAnonKey, supabaseSecretKey, defaultCollegeId };
}

/**
 * Create a server-side Supabase client using the secret/service-role key.
 */
export function createAdminClient(env = process.env) {
    const { supabaseUrl, supabaseSecretKey } = getAdminSupabaseConfig(env);
    if (!supabaseUrl || !supabaseSecretKey) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY environment variables.');
    }
    return createClient(supabaseUrl, supabaseSecretKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false
        }
    });
}

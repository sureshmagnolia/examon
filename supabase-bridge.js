/**
 * Supabase Compatibility Bridge for Examon (ExamFlow + Invigilation Portal).
 * Exposes Firebase v10 modular Auth, Firestore, Storage, and App Check APIs
 * backed by Supabase Auth, PostgreSQL (+ RLS), Realtime, Storage, and Vercel /api/* routes.
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import {
    arrayUnion,
    arrayRemove,
    deleteField,
    serverTimestamp,
    generateFirestoreId,
    resolveCollectionPath,
    resolveDocumentPath,
    applySentinelsAndMerge,
    applyQueryConstraints,
    normalizeStoragePath,
    buildRowPayload,
    buildJsonbSelectClause,
    reconstructRowFromSelect,
    createAuthStorageAdapter,
    applyDocRealtimePayload,
    applyCollectionRealtimePayloads,
    buildRealtimeFilter
} from './supabase-bridge-core.js';

const STORAGE_BUCKET = 'examflow-storage';

let _supabase = null;
let _authStorage = null;
let _authListeners = new Set();
let _currentUser = null;
let _lastNotifiedUid = undefined;
let _authInitialized = false;
let _bootstrappedEmail = null;
let _realtimeSeq = 0;

function readPublicConfig() {
    const cfg = (typeof window !== 'undefined' && window.__EXAMON_CONFIG__) || {};
    return {
        supabaseUrl: (cfg.supabaseUrl || '').trim(),
        supabaseAnonKey: (cfg.supabaseAnonKey || '').trim(),
        defaultCollegeId: (cfg.defaultCollegeId || '').trim()
    };
}

function getAuthStorage() {
    if (!_authStorage) {
        _authStorage = createAuthStorageAdapter();
    }
    return _authStorage;
}

function getSupabase() {
    if (_supabase) return _supabase;
    const { supabaseUrl, supabaseAnonKey } = readPublicConfig();
    if (!supabaseUrl || !supabaseAnonKey) {
        throw new Error(
            'Supabase is not configured. Ensure SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) are set in Vercel.'
        );
    }
    _supabase = createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
            storage: getAuthStorage(),
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: true,
            flowType: 'pkce'
        }
    });
    return _supabase;
}

function mapSupabaseUser(sbUser) {
    if (!sbUser) return null;
    const meta = sbUser.user_metadata || {};
    return {
        uid: sbUser.id,
        email: sbUser.email || '',
        displayName: meta.full_name || meta.name || (sbUser.email ? sbUser.email.split('@')[0] : 'User'),
        photoURL: meta.avatar_url || meta.picture || null,
        _supabaseUser: sbUser
    };
}

function cleanOAuthParamsFromUrl() {
    try {
        const url = new URL(window.location.href);
        let changed = false;
        for (const k of ['code', 'state', 'error', 'error_description']) {
            if (url.searchParams.has(k)) {
                url.searchParams.delete(k);
                changed = true;
            }
        }
        if (changed) {
            window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
        }
    } catch (_) {}
}

async function ensureBootstrapForSession(session) {
    const token = session?.access_token;
    const email = session?.user?.email?.toLowerCase();
    if (!token || !email || _bootstrappedEmail === email) return;
    _bootstrappedEmail = email;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
        await fetch('/api/bootstrap', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            signal: controller.signal
        });
    } catch (_) {
        // Non-fatal offline or timeout; app.js handles fallback/local hydration.
    } finally {
        clearTimeout(timer);
    }
}

async function handleAuthSession(session) {
    if (session?.user) {
        cleanOAuthParamsFromUrl();
        await ensureBootstrapForSession(session);
    }
    const mapped = mapSupabaseUser(session?.user || null);
    _currentUser = mapped;
    authSingleton.currentUser = mapped;

    const nextUid = mapped ? mapped.uid : null;
    const shouldNotify = !_authInitialized || _lastNotifiedUid !== nextUid;
    _authInitialized = true;

    if (shouldNotify) {
        _lastNotifiedUid = nextUid;
        for (const cb of _authListeners) {
            try {
                cb(mapped);
            } catch (err) {
                console.error('Auth listener error:', err);
            }
        }
    }
}

function initAuthSubscription() {
    if (initAuthSubscription._started) return;
    initAuthSubscription._started = true;

    const sb = getSupabase();
    sb.auth.getSession().then(({ data }) => {
        handleAuthSession(data?.session || null);
    }).catch((err) => {
        console.warn('Supabase getSession warning:', err);
        handleAuthSession(null);
    });

    sb.auth.onAuthStateChange((event, session) => {
        if (event === 'TOKEN_REFRESHED' && _lastNotifiedUid === (session?.user?.id || null)) {
            _currentUser = mapSupabaseUser(session?.user || null);
            authSingleton.currentUser = _currentUser;
            return;
        }
        handleAuthSession(session || null);
    });
}

// --- APP & APP CHECK COMPATIBILITY ---
const appSingleton = { name: '[DEFAULT]', options: {} };

export function initializeApp(config = {}) {
    appSingleton.options = { ...config };
    try {
        getSupabase();
        initAuthSubscription();
    } catch (e) {
        console.warn('Supabase init deferred:', e.message);
    }
    return appSingleton;
}

export function getApp() {
    return appSingleton;
}

export class ReCaptchaV3Provider {
    constructor(siteKey) {
        this.siteKey = siteKey;
    }
}

export function initializeAppCheck() {
    return { _bridge: true };
}

// --- AUTH COMPATIBILITY ---
export class GoogleAuthProvider {
    constructor() {
        this.customParameters = {};
    }
    setCustomParameters(params = {}) {
        this.customParameters = { ...this.customParameters, ...params };
    }
}

const authSingleton = {
    currentUser: null,
    async signOut() {
        return signOut(authSingleton);
    },
    onAuthStateChanged(cb) {
        return onAuthStateChanged(authSingleton, cb);
    }
};

export function getAuth() {
    initAuthSubscription();
    return authSingleton;
}

export function onAuthStateChanged(_auth, callback) {
    initAuthSubscription();
    _authListeners.add(callback);
    if (_authInitialized) {
        Promise.resolve().then(() => callback(_currentUser));
    }
    return () => {
        _authListeners.delete(callback);
    };
}

function buildOAuthRedirectUrl() {
    try {
        const url = new URL(window.location.href);
        url.hash = '';
        for (const k of ['code', 'state', 'error', 'error_description']) {
            url.searchParams.delete(k);
        }
        return url.toString();
    } catch {
        return window.location.origin + window.location.pathname;
    }
}

export async function signInWithPopup(_auth, provider) {
    const sb = getSupabase();
    const promptParam = provider?.customParameters?.prompt || 'select_account';
    const { error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: {
            redirectTo: buildOAuthRedirectUrl(),
            queryParams: { prompt: promptParam }
        }
    });
    if (error) {
        throw error;
    }
    // Browser navigates to Google OAuth; keep promise pending until navigation completes.
    return new Promise(() => {});
}

export async function signInWithRedirect(auth, provider) {
    return signInWithPopup(auth, provider);
}

export async function getRedirectResult() {
    return null;
}

export async function signOut() {
    const sb = getSupabase();
    _bootstrappedEmail = null;
    _lastNotifiedUid = null;
    _currentUser = null;
    authSingleton.currentUser = null;
    await getAuthStorage().clear();
    await sb.auth.signOut();
}

// --- FIRESTORE COMPATIBILITY ---
const dbSingleton = { _supabaseBridge: true };

export function persistentLocalCache() {
    return { _cache: 'browser' };
}

export function persistentMultipleTabManager() {
    return { _tabManager: 'multi' };
}

export function initializeFirestore() {
    return dbSingleton;
}

export function getFirestore() {
    return dbSingleton;
}

export { arrayUnion, arrayRemove, deleteField, serverTimestamp };

export function doc(firstArg, ...moreSegments) {
    if (firstArg && firstArg._kind === 'collection') {
        const autoId = moreSegments.length === 0 ? generateFirestoreId(20) : null;
        const segments = autoId
            ? [...firstArg._info.segments, autoId]
            : [...firstArg._info.segments, ...moreSegments];
        const info = resolveDocumentPath(segments);
        return { _kind: 'doc', id: info.docId, path: info.segments.join('/'), _info: info };
    }
    const info = resolveDocumentPath(moreSegments);
    return { _kind: 'doc', id: info.docId, path: info.segments.join('/'), _info: info };
}

export function collection(_db, ...segments) {
    const info = resolveCollectionPath(segments);
    return { _kind: 'collection', path: info.segments.join('/'), _info: info };
}

export function where(field, op, value) {
    return { type: 'where', field, op, value };
}

export function orderBy(field, direction = 'asc') {
    return { type: 'orderBy', field, direction };
}

export function limit(count) {
    return { type: 'limit', count };
}

export function limitToLast(count) {
    return { type: 'limitToLast', count };
}

export function startAfter(cursor) {
    return { type: 'startAfter', cursor };
}

export function endBefore(cursor) {
    return { type: 'endBefore', cursor };
}

export function documentId() {
    return '__name__';
}

export function selectFields(...fields) {
    return { type: 'selectFields', fields: fields.flat().filter(Boolean) };
}

export function query(colOrQuery, ...constraints) {
    const baseInfo = colOrQuery._kind === 'query' ? colOrQuery._info : colOrQuery._info;
    const prevConstraints = colOrQuery._kind === 'query' ? colOrQuery._constraints : [];
    return {
        _kind: 'query',
        _info: baseInfo,
        _constraints: [...prevConstraints, ...constraints]
    };
}

function makeDocSnapshot(docRef, exists, dataObj) {
    return {
        id: docRef.id,
        ref: docRef,
        exists: () => Boolean(exists),
        data: () => (exists ? dataObj : undefined)
    };
}

function makeQuerySnapshot(docSnaps) {
    return {
        empty: docSnaps.length === 0,
        size: docSnaps.length,
        docs: docSnaps,
        forEach(cb) {
            docSnaps.forEach(cb);
        }
    };
}


function getActivePortalContext() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return {};
    const path = (window.location?.pathname || '').toLowerCase();
    const isPublicPortal = path.includes('student') || path.includes('tesseat');
    const regEl = document.getElementById('reg-input');
    const regNo = regEl && regEl.value ? regEl.value.trim().toUpperCase() : '';
    const testPass = typeof window.__examonTestPass === 'string' ? window.__examonTestPass : '';
    return { isPublicPortal, regNo, testPass };
}

async function fetchPublicSeatingViaApi(docId) {
    const { regNo, testPass } = getActivePortalContext();
    const params = new URLSearchParams({ docId });
    if (regNo && docId.includes('_')) params.set('regNo', regNo);
    if (testPass) params.set('testPass', testPass);

    const resp = await fetch(`/api/public-seating?${params.toString()}`);
    if (resp.status === 404) {
        return { exists: false, id: docId, data: null };
    }
    if (!resp.ok) {
        const errPayload = await resp.json().catch(() => ({}));
        throw new Error(errPayload.error || `Public seating request failed (${resp.status})`);
    }
    return resp.json();
}

async function readSingleDocRaw(info) {
    // Public student & test-seating portals use the cached, privacy-filtered Vercel API route.
    const { isPublicPortal } = getActivePortalContext();
    if (info.table === 'public_seating' && (isPublicPortal || !_currentUser)) {
        const res = await fetchPublicSeatingViaApi(info.docId);
        return { exists: Boolean(res?.exists), data: res?.data || null };
    }

    const sb = getSupabase();
    let q = sb.from(info.table).select(`${info.pkCol}, data`).eq(info.pkCol, info.docId);
    if (info.collegeId && info.table !== 'colleges') {
        q = q.eq('college_id', info.collegeId);
    }
    const { data, error } = await q.maybeSingle();
    if (error) throw error;
    return { exists: Boolean(data), data: data ? data.data : null };
}

export async function getDoc(docRef) {
    const info = docRef._info;
    const { exists, data } = await readSingleDocRaw(info);
    return makeDocSnapshot(docRef, exists, data);
}

export async function setDoc(docRef, payload, options = {}) {
    const sb = getSupabase();
    const info = docRef._info;
    const nowIso = new Date().toISOString();
    const merge = Boolean(options && options.merge);

    let existingData = null;
    if (merge) {
        const current = await readSingleDocRaw(info);
        if (current.exists) existingData = current.data;
    }

    const finalData = applySentinelsAndMerge(existingData, payload, { merge, isUpdate: false, nowIso });
    const row = buildRowPayload(info, finalData, nowIso);
    const conflictCols = info.collegeId && info.table !== 'colleges' ? `college_id,${info.pkCol}` : info.pkCol;

    const { error } = await sb.from(info.table).upsert(row, { onConflict: conflictCols });
    if (error) throw error;
}

export async function updateDoc(docRef, patch) {
    const sb = getSupabase();
    const info = docRef._info;
    const nowIso = new Date().toISOString();

    const current = await readSingleDocRaw(info);
    if (!current.exists) {
        throw new Error(`Document does not exist: ${docRef.path}`);
    }

    const finalData = applySentinelsAndMerge(current.data, patch, { merge: true, isUpdate: true, nowIso });
    const row = buildRowPayload(info, finalData, nowIso);

    let q = sb.from(info.table).update(row).eq(info.pkCol, info.docId);
    if (info.collegeId && info.table !== 'colleges') {
        q = q.eq('college_id', info.collegeId);
    }
    const { error } = await q;
    if (error) throw error;
}

export async function addDoc(colRef, payload) {
    const newRef = doc(colRef);
    const sb = getSupabase();
    const info = newRef._info;
    const nowIso = new Date().toISOString();
    const finalData = applySentinelsAndMerge(null, payload, { merge: false, isUpdate: false, nowIso });
    const row = buildRowPayload(info, finalData, nowIso);
    const { error } = await sb.from(info.table).insert(row);
    if (error) throw error;
    return newRef;
}

export async function deleteDoc(docRef) {
    const sb = getSupabase();
    const info = docRef._info;
    let q = sb.from(info.table).delete().eq(info.pkCol, info.docId);
    if (info.collegeId && info.table !== 'colleges') {
        q = q.eq('college_id', info.collegeId);
    }
    const { error } = await q;
    if (error) throw error;
}

export function writeBatch() {
    const ops = [];
    return {
        set(docRef, data, options = {}) {
            ops.push({ type: 'set', docRef, data, options });
        },
        update(docRef, patch) {
            ops.push({ type: 'update', docRef, patch });
        },
        delete(docRef) {
            ops.push({ type: 'delete', docRef });
        },
        async commit() {
            for (const op of ops) {
                if (op.type === 'set') await setDoc(op.docRef, op.data, op.options);
                else if (op.type === 'update') await updateDoc(op.docRef, op.patch);
                else if (op.type === 'delete') await deleteDoc(op.docRef);
            }
        }
    };
}

async function fetchCollectionRows(info, constraints = []) {
    const sb = getSupabase();
    const selectC = constraints.find((c) => c && c.type === 'selectFields');
    const projectedFields = Array.isArray(selectC?.fields) ? selectC.fields : [];
    const selectClause = projectedFields.length > 0
        ? buildJsonbSelectClause(info.pkCol, projectedFields)
        : `${info.pkCol}, data`;

    let q = sb.from(info.table).select(selectClause);
    if (info.collegeId && info.table !== 'colleges') {
        q = q.eq('college_id', info.collegeId);
    }

    // SQL-level primary key pushdown (e.g. slots_daily shard_id ranges)
    for (const c of constraints) {
        if (c && c.type === 'where' && c.field === '__name__') {
            if (c.op === '==') q = q.eq(info.pkCol, c.value);
            else if (c.op === '>=') q = q.gte(info.pkCol, c.value);
            else if (c.op === '>') q = q.gt(info.pkCol, c.value);
            else if (c.op === '<=') q = q.lte(info.pkCol, c.value);
            else if (c.op === '<') q = q.lt(info.pkCol, c.value);
            else if (c.op === 'in' && Array.isArray(c.value)) q = q.in(info.pkCol, c.value);
        }
    }

    // SQL-level pushdown optimizations for indexed columns
    if (info.table === 'exam_sessions') {
        const tsWhere = constraints.find(
            (c) => c.type === 'where' && c.field === 'meta.examTimestamp' && c.op === '>='
        );
        if (tsWhere && typeof tsWhere.value === 'number') {
            q = q.gte('exam_timestamp', tsWhere.value);
        }
    }

    if (info.table === 'live_presence') {
        const seenWhere = constraints.find(
            (c) => c.type === 'where' && c.field === 'lastSeen' && c.op === '>'
        );
        if (seenWhere) {
            const iso = seenWhere.value instanceof Date ? seenWhere.value.toISOString() : String(seenWhere.value);
            q = q.gt('last_seen', iso);
        }
    }

    if (info.table === 'activity_logs') {
        for (const c of constraints) {
            if (c.type === 'where' && c.field === 't' && c.op === '>=') {
                q = q.gte('t', c.value instanceof Date ? c.value.toISOString() : String(c.value));
            }
        }
        const startAfterC = constraints.find((c) => c.type === 'startAfter');
        const endBeforeC = constraints.find((c) => c.type === 'endBefore');
        const limitC = constraints.find((c) => c.type === 'limit');
        const limitLastC = constraints.find((c) => c.type === 'limitToLast');

        if (startAfterC?.cursor) {
            const cData = typeof startAfterC.cursor.data === 'function' ? startAfterC.cursor.data() : startAfterC.cursor;
            if (cData?.t) q = q.lte('t', cData.t);
        }
        if (endBeforeC?.cursor) {
            const cData = typeof endBeforeC.cursor.data === 'function' ? endBeforeC.cursor.data() : endBeforeC.cursor;
            if (cData?.t) q = q.gte('t', cData.t);
            q = q.order('t', { ascending: true }).limit((limitLastC?.count || 100) + 20);
        } else if (limitC?.count) {
            q = q.order('t', { ascending: false }).limit(limitC.count + 20);
        } else {
            q = q.order('t', { ascending: false }).limit(5000);
        }
    }

    const { data, error } = await q;
    if (error) throw error;

    const rawRows = (data || []).map((r) => reconstructRowFromSelect(r, info.pkCol, projectedFields));
    return applyQueryConstraints(rawRows, constraints);
}

/**
 * Calls a Postgres function (Supabase RPC). Throws an Error carrying
 * `code`, `status` and `isNetworkError` so callers can tell an offline
 * failure (retry later) from a server rejection (show to the user).
 */
export async function rpc(fnName, params = {}) {
    const sb = getSupabase();
    let result;
    try {
        result = await sb.rpc(fnName, params);
    } catch (err) {
        const e = new Error(err?.message || 'Network error');
        e.isNetworkError = true;
        throw e;
    }
    const { data, error, status } = result || {};
    if (error) {
        const e = new Error(error.message || `RPC ${fnName} failed`);
        e.code = error.code || '';
        e.status = status;
        e.details = error.details;
        e.hint = error.hint;
        const msg = String(error.message || '');
        e.isNetworkError = !status || /Failed to fetch|NetworkError|Load failed|network/i.test(msg);
        e.isMissingFunction = error.code === 'PGRST202' || status === 404;
        throw e;
    }
    return data;
}

export async function getDocs(colOrQuery) {
    const info = colOrQuery._info;
    const constraints = colOrQuery._kind === 'query' ? colOrQuery._constraints : [];
    const matched = await fetchCollectionRows(info, constraints);

    const colSegments = info.segments;
    const docSnaps = matched.map((row) => {
        const ref = doc(dbSingleton, ...colSegments, row.id);
        return makeDocSnapshot(ref, true, row.data);
    });
    return makeQuerySnapshot(docSnaps);
}

export function onSnapshot(target, onNext, onError) {
    const sb = getSupabase();
    const isDoc = target._kind === 'doc';
    const info = target._info;
    const constraints = !isDoc && target._kind === 'query' ? target._constraints : [];
    const colSegments = info.segments;
    let disposed = false;
    let debounceTimer = null;
    let hydrated = false;
    let isFetching = false;
    let sawRealtimeDuringFetch = false;
    const cachedRows = new Map();
    const pendingPayloads = [];

    const emitCollectionRows = (matched) => {
        const docSnaps = matched.map((row) => {
            const ref = doc(dbSingleton, ...colSegments, row.id);
            return makeDocSnapshot(ref, true, row.data);
        });
        onNext(makeQuerySnapshot(docSnaps));
    };

    const flushRealtimeQueue = async () => {
        if (disposed || !hydrated || isFetching) {
            sawRealtimeDuringFetch = true;
            return;
        }
        const batch = pendingPayloads.splice(0, pendingPayloads.length);
        if (batch.length === 0) return;

        if (isDoc) {
            let lastResult = null;
            for (const payload of batch) {
                const res = applyDocRealtimePayload(info, payload);
                if (res.ignored) continue;
                lastResult = res;
            }
            if (!lastResult) return;
            if (!lastResult.handled) {
                await emitCurrent();
                return;
            }
            if (!disposed) {
                onNext(makeDocSnapshot(target, lastResult.exists, lastResult.data));
            }
            return;
        }

        const colRes = applyCollectionRealtimePayloads(cachedRows, info, batch, constraints);
        if (colRes.needsRefetch) {
            await emitCurrent();
            return;
        }
        if (colRes.changed && !disposed) {
            emitCollectionRows(colRes.rows);
        }
    };

    const emitCurrent = async () => {
        if (disposed) return;
        isFetching = true;
        sawRealtimeDuringFetch = false;
        try {
            if (isDoc) {
                const snap = await getDoc(target);
                hydrated = true;
                if (!disposed) onNext(snap);
            } else {
                const matched = await fetchCollectionRows(info, constraints);
                cachedRows.clear();
                matched.forEach((row) => cachedRows.set(row.id, row));
                hydrated = true;
                if (!disposed) emitCollectionRows(matched);
            }
        } catch (err) {
            if (!disposed && typeof onError === 'function') onError(err);
            else console.error('onSnapshot fetch error:', err);
        } finally {
            isFetching = false;
            if (!disposed && hydrated && (sawRealtimeDuringFetch || pendingPayloads.length > 0)) {
                sawRealtimeDuringFetch = false;
                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(flushRealtimeQueue, 120);
            }
        }
    };

    emitCurrent();

    const channelName = `examon_rt_${info.table}_${++_realtimeSeq}`;
    // Document listeners filter on the row's primary key so a phone listening to
    // system_data/slots is not sent every staff-directory change (egress saver).
    const filter = buildRealtimeFilter(info, isDoc);

    const channel = sb
        .channel(channelName)
        .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: info.table, ...(filter ? { filter } : {}) },
            (payload) => {
                if (disposed) return;
                if (isDoc) {
                    const changedId = payload.new?.[info.pkCol] ?? payload.old?.[info.pkCol];
                    if (changedId !== undefined && changedId !== info.docId) return;
                }
                pendingPayloads.push(payload);
                if (isFetching || !hydrated) {
                    sawRealtimeDuringFetch = true;
                    return;
                }
                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(flushRealtimeQueue, 120);
            }
        )
        .subscribe();

    return () => {
        disposed = true;
        pendingPayloads.length = 0;
        if (debounceTimer) clearTimeout(debounceTimer);
        sb.removeChannel(channel);
    };
}

// --- STORAGE COMPATIBILITY ---
const storageSingleton = { _bucket: STORAGE_BUCKET };

export function getStorage() {
    return storageSingleton;
}

export function ref(_storage, rawPath) {
    const path = normalizeStoragePath(rawPath);
    const parts = path.split('/').filter(Boolean);
    return {
        _kind: 'storageRef',
        fullPath: path,
        name: parts[parts.length - 1] || ''
    };
}

export async function uploadString(storageRef, dataStr, _format = 'raw', metadata = {}) {
    const sb = getSupabase();
    const contentType = metadata?.contentType || 'application/json';
    const blob = new Blob([dataStr], { type: contentType });
    const { error } = await sb.storage
        .from(STORAGE_BUCKET)
        .upload(storageRef.fullPath, blob, { upsert: true, contentType });
    if (error) throw error;
    return { ref: storageRef };
}

export async function getDownloadURL(storageRef) {
    const sb = getSupabase();
    const { data, error } = await sb.storage
        .from(STORAGE_BUCKET)
        .createSignedUrl(storageRef.fullPath, 3600);
    if (error || !data?.signedUrl) {
        const err = new Error(`Object '${storageRef.fullPath}' does not exist.`);
        err.code = 'storage/object-not-found';
        throw err;
    }
    return data.signedUrl;
}

export async function deleteObject(storageRef) {
    const sb = getSupabase();
    const { error } = await sb.storage
        .from(STORAGE_BUCKET)
        .remove([storageRef.fullPath]);
    if (error) throw error;
}

export async function listAll(folderRef) {
    const sb = getSupabase();
    const prefix = normalizeStoragePath(folderRef.fullPath);
    const { data, error } = await sb.storage
        .from(STORAGE_BUCKET)
        .list(prefix, { limit: 1000 });
    if (error) {
        console.warn('Storage listAll warning:', error.message);
        return { items: [], prefixes: [] };
    }
    const items = (data || [])
        .filter((f) => f && f.name && f.name !== '.emptyFolderPlaceholder' && f.id !== null)
        .map((f) => {
            const fullPath = prefix ? `${prefix}/${f.name}` : f.name;
            return { name: f.name, fullPath };
        });
    return { items, prefixes: [] };
}

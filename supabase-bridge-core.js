/**
 * Pure Firestore-semantics compatibility helpers for Examon (Supabase backend).
 * No browser DOM or network dependencies so all logic can be unit-tested in Node.
 */

export const SENTINEL_KEY = '__examonSentinel';

export function arrayUnion(...values) {
    return { [SENTINEL_KEY]: 'arrayUnion', values };
}

export function arrayRemove(...values) {
    return { [SENTINEL_KEY]: 'arrayRemove', values };
}

export function deleteField() {
    return { [SENTINEL_KEY]: 'deleteField' };
}

export function serverTimestamp() {
    return { [SENTINEL_KEY]: 'serverTimestamp' };
}

export function isSentinel(val, kind = null) {
    if (!val || typeof val !== 'object') return false;
    if (!(SENTINEL_KEY in val)) return false;
    return kind ? val[SENTINEL_KEY] === kind : true;
}

export function isPlainObject(val) {
    return Boolean(
        val &&
        typeof val === 'object' &&
        !Array.isArray(val) &&
        !(val instanceof Date) &&
        !isSentinel(val)
    );
}

export function generateFirestoreId(length = 20) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(length);
        crypto.getRandomValues(bytes);
        for (let i = 0; i < length; i++) {
            out += chars[bytes[i] % chars.length];
        }
        return out;
    }
    for (let i = 0; i < length; i++) {
        out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
}

export function splitPathSegments(segments) {
    const parts = [];
    for (const seg of segments) {
        if (seg === undefined || seg === null) continue;
        String(seg)
            .split('/')
            .map((s) => s.trim())
            .filter(Boolean)
            .forEach((s) => parts.push(s));
    }
    return parts;
}

/**
 * Maps Firestore collection/document paths to Supabase PostgreSQL tables and keys.
 */
export function resolveCollectionPath(rawSegments) {
    const segments = splitPathSegments(rawSegments);
    if (segments.length === 1 && segments[0] === 'colleges') {
        return { kind: 'collection', table: 'colleges', pkCol: 'id', collegeId: null, segments };
    }
    if (segments.length === 1 && segments[0] === 'global') {
        return { kind: 'collection', table: 'global_settings', pkCol: 'doc_id', collegeId: null, segments };
    }
    if (segments.length === 1 && segments[0] === 'public_seating') {
        return { kind: 'collection', table: 'public_seating', pkCol: 'doc_id', collegeId: null, segments };
    }
    if (segments.length === 1 && segments[0] === 'public_print_queue') {
        return { kind: 'collection', table: 'public_print_queue', pkCol: 'doc_id', collegeId: null, segments };
    }
    if (segments.length === 3 && segments[0] === 'colleges') {
        const collegeId = segments[1];
        const sub = segments[2];
        const map = {
            system_data: { table: 'college_system_data', pkCol: 'doc_id' },
            sessions: { table: 'exam_sessions', pkCol: 'session_id' },
            session_students: { table: 'session_students', pkCol: 'doc_id' },
            slots_daily: { table: 'slots_daily', pkCol: 'shard_id' },
            slots_data: { table: 'legacy_slots_data', pkCol: 'shard_id' },
            data: { table: 'legacy_data_chunks', pkCol: 'doc_id' },
            logs: { table: 'activity_logs', pkCol: 'id' },
            live_presence: { table: 'live_presence', pkCol: 'doc_id' }
        };
        const target = map[sub];
        if (!target) {
            throw new Error(`Unsupported Firestore subcollection path: ${segments.join('/')}`);
        }
        return {
            kind: 'collection',
            table: target.table,
            pkCol: target.pkCol,
            collegeId,
            subcollection: sub,
            segments
        };
    }
    throw new Error(`Unsupported Firestore collection path: ${segments.join('/')}`);
}

export function resolveDocumentPath(rawSegments) {
    const segments = splitPathSegments(rawSegments);
    if (segments.length === 2 && segments[0] === 'colleges') {
        return {
            kind: 'doc',
            table: 'colleges',
            pkCol: 'id',
            docId: segments[1],
            collegeId: segments[1],
            segments
        };
    }
    if (segments.length === 2 && segments[0] === 'global') {
        return {
            kind: 'doc',
            table: 'global_settings',
            pkCol: 'doc_id',
            docId: segments[1],
            collegeId: null,
            segments
        };
    }
    if (segments.length === 2 && segments[0] === 'public_seating') {
        return {
            kind: 'doc',
            table: 'public_seating',
            pkCol: 'doc_id',
            docId: segments[1],
            collegeId: null,
            segments
        };
    }
    if (segments.length === 2 && segments[0] === 'public_print_queue') {
        return {
            kind: 'doc',
            table: 'public_print_queue',
            pkCol: 'doc_id',
            docId: segments[1],
            collegeId: null,
            segments
        };
    }
    if (segments.length === 4 && segments[0] === 'colleges') {
        const colInfo = resolveCollectionPath(segments.slice(0, 3));
        return {
            kind: 'doc',
            table: colInfo.table,
            pkCol: colInfo.pkCol,
            docId: segments[3],
            collegeId: colInfo.collegeId,
            subcollection: colInfo.subcollection,
            segments
        };
    }
    throw new Error(`Unsupported Firestore document path: ${segments.join('/')}`);
}

function deepResolveValue(val, nowIso) {
    if (isSentinel(val, 'serverTimestamp')) return nowIso;
    if (isSentinel(val, 'deleteField')) return undefined;
    if (isSentinel(val, 'arrayUnion')) return [...val.values];
    if (isSentinel(val, 'arrayRemove')) return [];
    if (val instanceof Date) return val.toISOString();
    if (Array.isArray(val)) return val.map((item) => deepResolveValue(item, nowIso));
    if (isPlainObject(val)) {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            const resolved = deepResolveValue(v, nowIso);
            if (resolved !== undefined) out[k] = resolved;
        }
        return out;
    }
    return val;
}

const CASE_INSENSITIVE_ARRAY_KEYS = new Set([
    'allowedUsers',
    'staffAccessList',
    'admins',
    'emails'
]);

function sameArrayValue(a, b, caseInsensitive = false) {
    if (caseInsensitive && typeof a === 'string' && typeof b === 'string') {
        return a.trim().toLowerCase() === b.trim().toLowerCase();
    }
    if (a === b) return true;
    if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
        return JSON.stringify(a) === JSON.stringify(b);
    }
    return false;
}

function mergeRecursive(target, patch, { caseInsensitiveKey = false, nowIso }) {
    const out = isPlainObject(target) ? { ...target } : {};
    for (const [k, v] of Object.entries(patch || {})) {
        const isEmailArr = caseInsensitiveKey || CASE_INSENSITIVE_ARRAY_KEYS.has(k);
        if (isSentinel(v, 'deleteField')) {
            delete out[k];
        } else if (isSentinel(v, 'serverTimestamp')) {
            out[k] = nowIso;
        } else if (isSentinel(v, 'arrayUnion')) {
            const baseArr = Array.isArray(out[k]) ? [...out[k]] : [];
            for (const item of v.values) {
                const resolvedItem = deepResolveValue(item, nowIso);
                if (!baseArr.some((existing) => sameArrayValue(existing, resolvedItem, isEmailArr))) {
                    baseArr.push(resolvedItem);
                }
            }
            out[k] = baseArr;
        } else if (isSentinel(v, 'arrayRemove')) {
            const baseArr = Array.isArray(out[k]) ? out[k] : [];
            const removeVals = v.values.map((item) => deepResolveValue(item, nowIso));
            out[k] = baseArr.filter(
                (existing) => !removeVals.some((rem) => sameArrayValue(existing, rem, isEmailArr))
            );
        } else if (isPlainObject(v)) {
            // A missing or non-object parent becomes {} and is merged into, so
            // arrayUnion values inside it are de-duplicated like everywhere else.
            out[k] = mergeRecursive(isPlainObject(out[k]) ? out[k] : {}, v, { caseInsensitiveKey: isEmailArr, nowIso });
        } else {
            const resolved = deepResolveValue(v, nowIso);
            if (resolved !== undefined) {
                out[k] = resolved;
            }
        }
    }
    return out;
}

function applyDotPath(target, dotPath, value, nowIso) {
    const parts = dotPath.split('.').filter(Boolean);
    if (parts.length <= 1) {
        return mergeRecursive(target, { [dotPath]: value }, { nowIso });
    }
    const root = { ...target };
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        cursor[p] = isPlainObject(cursor[p]) ? { ...cursor[p] } : {};
        cursor = cursor[p];
    }
    const leafKey = parts[parts.length - 1];
    const updatedLeaf = mergeRecursive(cursor, { [leafKey]: value }, { nowIso });
    cursor[leafKey] = updatedLeaf[leafKey];
    if (!(leafKey in updatedLeaf)) {
        delete cursor[leafKey];
    }
    return root;
}

/**
 * Resolves setDoc / setDoc({ merge: true }) / updateDoc against existing JSON data.
 */
export function applySentinelsAndMerge(existingData, patchData, { merge = false, isUpdate = false, nowIso = new Date().toISOString() } = {}) {
    if (!merge && !isUpdate) {
        return deepResolveValue(patchData || {}, nowIso);
    }

    let result = isPlainObject(existingData) ? { ...existingData } : {};
    if (isUpdate) {
        for (const [k, v] of Object.entries(patchData || {})) {
            if (k.includes('.')) {
                result = applyDotPath(result, k, v, nowIso);
            } else {
                result = mergeRecursive(result, { [k]: v }, { nowIso });
            }
        }
        return result;
    }

    return mergeRecursive(result, patchData || {}, { nowIso });
}

export function getNestedValue(obj, fieldPath) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (fieldPath in obj) return obj[fieldPath];
    const parts = String(fieldPath).split('.');
    let curr = obj;
    for (const p of parts) {
        if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
        curr = curr[p];
    }
    return curr;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

export function toComparable(val) {
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'string' && ISO_DATE_RE.test(val)) {
        const ms = Date.parse(val);
        if (!Number.isNaN(ms)) return ms;
    }
    if (val && typeof val === 'object' && typeof val.toMillis === 'function') {
        return val.toMillis();
    }
    return val;
}

export function evaluateWhere(docData, field, op, targetValue) {
    const raw = getNestedValue(docData, field);
    const isCaseInsensitiveField = CASE_INSENSITIVE_ARRAY_KEYS.has(field);

    if (op === 'array-contains') {
        if (!Array.isArray(raw)) return false;
        return raw.some((item) => sameArrayValue(item, targetValue, isCaseInsensitiveField));
    }
    if (op === 'in') {
        return Array.isArray(targetValue) && targetValue.some((t) => sameArrayValue(raw, t, isCaseInsensitiveField));
    }
    if (op === 'not-in') {
        return Array.isArray(targetValue) && !targetValue.some((t) => sameArrayValue(raw, t, isCaseInsensitiveField));
    }

    const left = toComparable(raw);
    const right = toComparable(targetValue);

    if (op === '==') return sameArrayValue(left, right, isCaseInsensitiveField);
    if (op === '!=') return !sameArrayValue(left, right, isCaseInsensitiveField);
    if (left === undefined || left === null || right === undefined || right === null) return false;
    if (op === '<') return left < right;
    if (op === '<=') return left <= right;
    if (op === '>') return left > right;
    if (op === '>=') return left >= right;
    return false;
}

function compareValues(a, b, direction = 'asc') {
    const av = toComparable(a);
    const bv = toComparable(b);
    let cmp = 0;
    if (av === bv) cmp = 0;
    else if (av === undefined || av === null) cmp = -1;
    else if (bv === undefined || bv === null) cmp = 1;
    else if (av < bv) cmp = -1;
    else if (av > bv) cmp = 1;
    return direction === 'desc' ? -cmp : cmp;
}

export function getRecordFieldValue(record, field) {
    if (field === '__name__') return record?.id;
    return getNestedValue(record?.data, field);
}

export function evaluateRecordWhere(record, field, op, targetValue) {
    if (field === '__name__') {
        return evaluateWhere({ __name__: record?.id }, '__name__', op, targetValue);
    }
    return evaluateWhere(record?.data, field, op, targetValue);
}

/**
 * Evaluates Firestore query constraints (where, orderBy, startAfter, endBefore, limit, limitToLast)
 * on an array of { id, data } records.
 */
export function applyQueryConstraints(records, constraints = []) {
    let list = [...(records || [])];

    const wheres = constraints.filter((c) => c && c.type === 'where');
    const orders = constraints.filter((c) => c && c.type === 'orderBy');
    const startAfterC = constraints.find((c) => c && c.type === 'startAfter');
    const endBeforeC = constraints.find((c) => c && c.type === 'endBefore');
    const limitC = constraints.find((c) => c && c.type === 'limit');
    const limitLastC = constraints.find((c) => c && c.type === 'limitToLast');

    if (wheres.length > 0) {
        list = list.filter((rec) =>
            wheres.every((w) => evaluateRecordWhere(rec, w.field, w.op, w.value))
        );
    }

    if (orders.length > 0) {
        list.sort((ra, rb) => {
            for (const o of orders) {
                const cmp = compareValues(
                    getRecordFieldValue(ra, o.field),
                    getRecordFieldValue(rb, o.field),
                    o.direction
                );
                if (cmp !== 0) return cmp;
            }
            return String(ra.id).localeCompare(String(rb.id));
        });
    }

    if (startAfterC) {
        const cursor = startAfterC.cursor;
        if (cursor && cursor.id !== undefined) {
            const idx = list.findIndex((r) => r.id === cursor.id);
            if (idx !== -1) {
                list = list.slice(idx + 1);
            } else if (orders.length > 0) {
                const cData = typeof cursor.data === 'function' ? cursor.data() : cursor.data;
                const primary = orders[0];
                const cursorVal = primary.field === '__name__' ? cursor.id : getNestedValue(cData, primary.field);
                list = list.filter((r) => compareValues(getRecordFieldValue(r, primary.field), cursorVal, primary.direction) > 0);
            }
        }
    }

    if (endBeforeC) {
        const cursor = endBeforeC.cursor;
        if (cursor && cursor.id !== undefined) {
            const idx = list.findIndex((r) => r.id === cursor.id);
            if (idx !== -1) {
                list = list.slice(0, idx);
            } else if (orders.length > 0) {
                const cData = typeof cursor.data === 'function' ? cursor.data() : cursor.data;
                const primary = orders[0];
                const cursorVal = primary.field === '__name__' ? cursor.id : getNestedValue(cData, primary.field);
                list = list.filter((r) => compareValues(getRecordFieldValue(r, primary.field), cursorVal, primary.direction) < 0);
            }
        }
    }

    if (limitC && typeof limitC.count === 'number') {
        list = list.slice(0, limitC.count);
    } else if (limitLastC && typeof limitLastC.count === 'number') {
        list = list.slice(Math.max(0, list.length - limitLastC.count));
    }

    return list;
}

/**
 * Builds a PostgREST column + JSONB sub-field select expression so callers
 * can query lightweight metadata without downloading multi-MB blobs.
 */
export function buildJsonbSelectClause(pkCol, fields = []) {
    const cleanFields = Array.from(new Set(
        (fields || []).map((f) => String(f || '').trim()).filter((f) => /^[a-zA-Z0-9_]+$/.test(f))
    ));
    if (cleanFields.length === 0) return `${pkCol}, data`;
    return [pkCol, ...cleanFields.map((f) => `${f}:data->${f}`)].join(', ');
}

/**
 * Reconstructs `{ id, data }` from a projected PostgREST JSONB row.
 */
export function reconstructRowFromSelect(row, pkCol, fields = []) {
    if (!row || typeof row !== 'object') return { id: undefined, data: {} };
    const cleanFields = Array.from(new Set(
        (fields || []).map((f) => String(f || '').trim()).filter((f) => /^[a-zA-Z0-9_]+$/.test(f))
    ));
    if (cleanFields.length === 0) {
        return { id: row[pkCol], data: row.data || {} };
    }
    const outData = {};
    for (const f of cleanFields) {
        if (row[f] !== undefined && row[f] !== null) {
            outData[f] = row[f];
        }
    }
    return { id: row[pkCol], data: outData };
}

export function normalizeStoragePath(rawPath) {
    return String(rawPath || '').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Builds a Supabase row payload matching `supabase/schema.sql` columns
 * for a resolved Firestore document target.
 */
export function buildRowPayload(info, dataObj, nowIso = new Date().toISOString()) {
    const row = { data: dataObj };
    row[info.pkCol] = info.docId;

    if (info.collegeId && info.table !== 'colleges') {
        row.college_id = info.collegeId;
    }
    if (info.table === 'exam_sessions') {
        const ts = Number(dataObj?.meta?.examTimestamp);
        row.exam_timestamp = Number.isFinite(ts) ? ts : null;
    }
    if (info.table === 'legacy_data_chunks') {
        const idx = Number(dataObj?.index);
        row.chunk_index = Number.isFinite(idx) ? idx : null;
    }
    if (info.table === 'activity_logs') {
        row.t = dataObj?.t || nowIso;
    }
    if (info.table === 'live_presence') {
        row.last_seen = dataObj?.lastSeen || nowIso;
    }
    if (info.table === 'public_seating' || info.table === 'public_print_queue') {
        row.college_id = dataObj?.collegeId || info.docId;
    }
    if (info.table !== 'activity_logs' && info.table !== 'live_presence') {
        row.updated_at = nowIso;
    }
    return row;
}

/**
 * Builds a persistent Supabase Auth storage adapter backed by IndexedDB and an
 * in-memory cache so app-level `localStorage.clear()` calls (e.g., Replace
 * Restore, Drive Restore, or Factory Reset) never wipe the Supabase JWT session.
 */
export function createAuthStorageAdapter({
    indexedDBRef = typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined,
    localStorageRef = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined,
    dbName = 'examon_supabase_auth',
    storeName = 'kv'
} = {}) {
    const mem = new Map();
    let dbPromise = null;

    function openDb() {
        if (!indexedDBRef || typeof indexedDBRef.open !== 'function') {
            return Promise.resolve(null);
        }
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve) => {
            try {
                const req = indexedDBRef.open(dbName, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (db && !db.objectStoreNames.contains(storeName)) {
                        db.createObjectStore(storeName);
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => {
                    dbPromise = null;
                    resolve(null);
                };
                req.onblocked = () => resolve(null);
            } catch (_) {
                dbPromise = null;
                resolve(null);
            }
        });
        return dbPromise;
    }

    async function runTx(mode, op, fallback = undefined) {
        const db = await openDb();
        if (!db) return fallback;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(storeName, mode);
                const store = tx.objectStore(storeName);
                const req = op(store);
                if (mode === 'readonly' && req) {
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => resolve(fallback);
                } else {
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(fallback);
                    tx.onabort = () => resolve(fallback);
                }
            } catch (_) {
                resolve(fallback);
            }
        });
    }

    return {
        async getItem(key) {
            if (mem.has(key)) return mem.get(key);
            const idbVal = await runTx('readonly', (s) => s.get(key));
            if (idbVal !== undefined && idbVal !== null) {
                const str = String(idbVal);
                mem.set(key, str);
                return str;
            }
            try {
                const legacy = localStorageRef?.getItem?.(key);
                if (legacy !== null && legacy !== undefined) {
                    const str = String(legacy);
                    mem.set(key, str);
                    await runTx('readwrite', (s) => s.put(str, key));
                    try {
                        localStorageRef?.removeItem?.(key);
                    } catch (_) {}
                    return str;
                }
            } catch (_) {}
            return null;
        },

        async setItem(key, value) {
            const str = String(value);
            mem.set(key, str);
            await runTx('readwrite', (s) => s.put(str, key));
            try {
                localStorageRef?.removeItem?.(key);
            } catch (_) {}
        },

        async removeItem(key) {
            mem.delete(key);
            await runTx('readwrite', (s) => s.delete(key));
            try {
                localStorageRef?.removeItem?.(key);
            } catch (_) {}
        },

        async clear() {
            mem.clear();
            await runTx('readwrite', (s) => s.clear());
        }
    };
}

/**
 * Computes aspect-ratio-preserved draw geometry ("contain" fit centered inside a
 * square PNG canvas of size `targetSize` with `padding` px margin on each side).
 */
export function computeContainFitRect(srcWidth, srcHeight, targetSize = 256, padding = 8) {
    const sw = Number(srcWidth);
    const sh = Number(srcHeight);
    const size = Number(targetSize);
    const pad = Math.max(0, Number(padding) || 0);
    if (!(sw > 0) || !(sh > 0) || !(size > pad * 2)) {
        throw new Error('Invalid image or target dimensions');
    }
    const inner = size - pad * 2;
    const scale = Math.min(inner / sw, inner / sh);
    const width = Math.max(1, Math.round(sw * scale));
    const height = Math.max(1, Math.round(sh * scale));
    const x = Math.round((size - width) / 2);
    const y = Math.round((size - height) / 2);
    return { x, y, width, height, targetSize: size };
}

const RASTER_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

/**
 * Parses and validates a raster image Base64 data URL (rejecting active formats like SVG).
 */
export function parseImageDataUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const match = rawUrl.trim().match(RASTER_DATA_URL_RE);
    if (!match) return null;
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const base64 = match[2].replace(/\s+/g, '');
    if (!base64) return null;
    return { mime, base64 };
}

/**
 * Normalizes an email address and checks case-insensitive membership in an array.
 */
export function hasEmailMatch(list, email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target || !Array.isArray(list)) return false;
    return list.some((entry) => String(entry || '').trim().toLowerCase() === target);
}

/**
 * Extracts a normalized `YYYY-MM-DD` date string from a slot key like
 * `"09.12.2026 | 10:00 AM"` or `"09-12-26 | 02:00 PM"`. Returns `null` if invalid.
 */
export function parseSlotKeyToIsoDate(slotKey) {
    if (typeof slotKey !== 'string') return null;
    const datePart = slotKey.split('|')[0].trim();
    const parts = datePart.split(/[.\-/]/).map((p) => p.trim()).filter(Boolean);
    if (parts.length !== 3) return null;

    let d;
    let m;
    let y;
    if (parts[0].length === 4) {
        y = Number(parts[0]);
        m = Number(parts[1]);
        d = Number(parts[2]);
    } else {
        d = Number(parts[0]);
        m = Number(parts[1]);
        y = Number(parts[2]);
        if (y > 0 && y < 100) y += 2000;
    }

    if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(y)) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900) return null;

    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Returns sorted slot keys strictly earlier than `cutoffYmd` (`YYYY-MM-DD`).
 * When `skipWithAttendance` is true (default), preserves slots with recorded attendance or lock.
 */
export function findPreviousSlotKeys(slotsMap, cutoffYmd, { skipWithAttendance = true } = {}) {
    if (!slotsMap || typeof slotsMap !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(cutoffYmd || ''))) {
        return [];
    }
    const matches = [];
    for (const [key, slot] of Object.entries(slotsMap)) {
        const slotYmd = parseSlotKeyToIsoDate(key);
        if (!slotYmd || slotYmd >= cutoffYmd) continue;
        if (skipWithAttendance && ((Array.isArray(slot?.attendance) && slot.attendance.length > 0) || Boolean(slot?.attendanceLocked))) {
            continue;
        }
        matches.push({ key, slotYmd });
    }
    matches.sort((a, b) => a.slotYmd.localeCompare(b.slotYmd) || a.key.localeCompare(b.key));
    return matches.map((item) => item.key);
}

/**
 * Deduplicates staff records case-insensitively by trimmed `email` while
 * preserving the first record for each email (and keeping records without email).
 */
export function deduplicateStaffByEmail(staffList = []) {
    if (!Array.isArray(staffList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of staffList) {
        if (!item || typeof item !== 'object') continue;
        const rawEmail = typeof item.email === 'string' ? item.email.trim() : '';
        const normEmail = rawEmail.toLowerCase();
        if (!normEmail) {
            out.push(item);
            continue;
        }
        if (seen.has(normEmail)) continue;
        seen.add(normEmail);
        out.push(rawEmail === item.email ? item : { ...item, email: rawEmail });
    }
    return out;
}

/**
 * Merges incoming staff records into existing staff records without ever
 * duplicating emails (case-insensitive). Returns `{ merged, added }`.
 */
export function mergeUniqueStaffLists(existingStaff = [], incomingStaff = []) {
    const existingClean = deduplicateStaffByEmail(existingStaff);
    const incomingClean = deduplicateStaffByEmail(incomingStaff);
    const existingSet = new Set();
    for (const item of existingClean) {
        const em = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
        if (em) existingSet.add(em);
    }

    const added = [];
    for (const item of incomingClean) {
        const em = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
        if (em && existingSet.has(em)) continue;
        if (em) existingSet.add(em);
        added.push(item);
    }

    return {
        merged: [...existingClean, ...added],
        added
    };
}

/**
 * Evaluates a single Supabase `postgres_changes` payload for a document listener.
 * Returns `{ handled: true, ignored: true }` if for another row,
 * `{ handled: true, ignored: false, exists, data }` when resolvable without a DB read,
 * or `{ handled: false }` if the caller should fall back to `getDoc`.
 */
export function applyDocRealtimePayload(info, payload) {
    if (!info || !payload) return { handled: false };
    const changedId = payload.new?.[info.pkCol] ?? payload.old?.[info.pkCol];
    if (changedId !== undefined && changedId !== info.docId) {
        return { handled: true, ignored: true };
    }
    if (info.collegeId && info.table !== 'colleges') {
        const rowCid = payload.new?.college_id ?? payload.old?.college_id;
        if (rowCid !== undefined && rowCid !== null && rowCid !== info.collegeId) {
            return { handled: true, ignored: true };
        }
    }

    const eventType = String(payload.eventType || payload.type || '').toUpperCase();
    if (eventType === 'DELETE' || (!payload.new && payload.old)) {
        return { handled: true, ignored: false, exists: false, data: null };
    }
    if (payload.new && isPlainObject(payload.new.data)) {
        return { handled: true, ignored: false, exists: true, data: payload.new.data };
    }
    return { handled: false };
}

/**
 * Supabase Realtime `postgres_changes` filter for an onSnapshot target.
 * Document listeners filter by primary key (when the id is filter-safe) so they
 * only receive their own row; collection listeners filter by college.
 */
export function buildRealtimeFilter(info, isDoc = false) {
    if (!info) return undefined;
    if (isDoc && info.pkCol && typeof info.docId === 'string' && /^[A-Za-z0-9_.@-]{1,200}$/.test(info.docId)) {
        return `${info.pkCol}=eq.${info.docId}`;
    }
    if (!info.collegeId) return undefined;
    return info.table === 'colleges' ? `id=eq.${info.collegeId}` : `college_id=eq.${info.collegeId}`;
}

/**
 * Applies a batch of Supabase `postgres_changes` payloads incrementally onto
 * an in-memory `Map<id, { id, data }>` and re-evaluates Firestore query constraints.
 * Returns `{ needsRefetch: true }` when a full query refresh is safer (e.g. `limit` + `DELETE`
 * or WAL payload without `data`).
 */
export function applyCollectionRealtimePayloads(rowsMap, info, payloads = [], constraints = []) {
    if (!(rowsMap instanceof Map) || !info) {
        return { needsRefetch: true };
    }

    const hasWindowConstraint = (constraints || []).some(
        (c) => c && (c.type === 'limit' || c.type === 'limitToLast' || c.type === 'startAfter' || c.type === 'endBefore')
    );

    let changed = false;
    for (const payload of (payloads || [])) {
        if (!payload) continue;
        if (info.collegeId && info.table !== 'colleges') {
            const rowCid = payload.new?.college_id ?? payload.old?.college_id;
            if (rowCid !== undefined && rowCid !== null && rowCid !== info.collegeId) {
                continue;
            }
        }

        const eventType = String(payload.eventType || payload.type || '').toUpperCase();
        if (eventType === 'DELETE' || (!payload.new && payload.old)) {
            if (hasWindowConstraint) return { needsRefetch: true };
            const delId = payload.old?.[info.pkCol];
            if (!delId) return { needsRefetch: true };
            rowsMap.delete(delId);
            changed = true;
            continue;
        }

        const rowId = payload.new?.[info.pkCol];
        if (!rowId || !isPlainObject(payload.new?.data) || hasWindowConstraint) {
            return { needsRefetch: true };
        }
        rowsMap.set(rowId, { id: rowId, data: payload.new.data });
        changed = true;
    }

    return {
        needsRefetch: false,
        changed,
        rows: applyQueryConstraints(Array.from(rowsMap.values()), constraints)
    };
}

/**
 * Computes which General Unavailability (OD/DL/Leave) controls belong in the
 * sub-modal so scheduled slots aren't duplicated unless already advance-marked.
 */
export function getGeneralUnavailabilityOptions({
    hasScheduledFN = false,
    hasScheduledAN = false,
    fnUnavail = false,
    anUnavail = false,
    bothUnavail = false
} = {}) {
    const showFN = !hasScheduledFN || Boolean(fnUnavail);
    const showAN = !hasScheduledAN || Boolean(anUnavail);
    const showWholeDay = true;
    const activeCount = bothUnavail ? 2 : ((fnUnavail ? 1 : 0) + (anUnavail ? 1 : 0));
    let statusLabel = '';
    if (bothUnavail) statusLabel = 'Whole Day Marked';
    else if (fnUnavail && !hasScheduledFN) statusLabel = 'FN Marked';
    else if (anUnavail && !hasScheduledAN) statusLabel = 'AN Marked';
    else if (activeCount > 0) statusLabel = `${activeCount} Marked`;

    return { showFN, showAN, showWholeDay, activeCount, statusLabel };
}

/**
 * Decides which modal view opens when an invigilator clicks a date:
 * - `'general_unavail'` when there are no scheduled slots and editing is allowed
 * - `'locked_empty'` when there are no scheduled slots on a locked date
 * - `'picker'` when 2+ slots exist on the date and none is selected yet
 * - `'slot_detail'` when 1 slot exists or a specific slot key was chosen
 */
export function resolveDayClickTarget({ sessionKeys = [], selectedSlotKey = null, isRestricted = false } = {}) {
    const keys = Array.isArray(sessionKeys) ? [...sessionKeys] : [];
    const isAfternoon = (key) => {
        const timePart = String(key || '').split('|')[1] || '';
        const t = timePart.trim().toUpperCase();
        return t.includes('PM') || t.startsWith('12:') || t.startsWith('12.');
    };
    const sortedKeys = keys.sort((a, b) => {
        const aAn = isAfternoon(a) ? 1 : 0;
        const bAn = isAfternoon(b) ? 1 : 0;
        if (aAn !== bAn) return aAn - bAn;
        return String(a).localeCompare(String(b));
    });

    if (sortedKeys.length === 0) {
        return {
            view: isRestricted ? 'locked_empty' : 'general_unavail',
            sortedKeys,
            targetKey: null
        };
    }

    if (sortedKeys.length > 1 && (!selectedSlotKey || !sortedKeys.includes(selectedSlotKey))) {
        return {
            view: 'picker',
            sortedKeys,
            targetKey: null
        };
    }

    const targetKey = (selectedSlotKey && sortedKeys.includes(selectedSlotKey))
        ? selectedSlotKey
        : sortedKeys[0];

    return {
        view: 'slot_detail',
        sortedKeys,
        targetKey
    };
}

// ============================================================================
// ATOMIC INVIGILATION SLOT OPERATIONS
// Client mirror of public.invig_apply_ops_to_slot (supabase/migrations/001).
// Slot changes are sent to the server as small "ops" (add me / remove me /
// set field) instead of rewriting the whole day shard, so concurrent faculty
// actions merge instead of overwriting each other.
// ============================================================================

/** Identity of a slot array element: an email string or an object's `email` (case-insensitive). */
export function invigItemId(item) {
    if (typeof item === 'string') return item.trim().toLowerCase();
    if (isPlainObject(item) && typeof item.email === 'string') return item.email.trim().toLowerCase();
    return null;
}

/** JSON.stringify with sorted object keys, so equal objects compare equal. */
export function stableStringify(val) {
    if (Array.isArray(val)) return `[${val.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
    if (val && typeof val === 'object') {
        const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
    }
    return JSON.stringify(val === undefined ? null : val);
}

function itemMatchesOp(elem, op) {
    if (typeof op.id === 'string') return invigItemId(elem) === op.id.trim().toLowerCase();
    return stableStringify(elem) === stableStringify(op.value);
}

/** Builders for the op format understood by invig_apply_slot_ops. */
export const slotOp = {
    set: (field, value) => ({ op: 'set', field, value }),
    unset: (field) => ({ op: 'unset', field }),
    arrAdd: (field, value) => {
        const id = invigItemId(value);
        return id !== null ? { op: 'arr_add', field, id, value } : { op: 'arr_add', field, value };
    },
    arrRemove: (field, itemOrEmail) => {
        const id = invigItemId(itemOrEmail);
        return id !== null ? { op: 'arr_remove', field, id } : { op: 'arr_remove', field, value: itemOrEmail };
    },
    mapSet: (field, key, value) => ({ op: 'map_set', field, key, value }),
    mapUnset: (field, key) => ({ op: 'map_unset', field, key }),
    deleteSlot: () => ({ op: 'delete_slot' })
};

function cloneJson(val) {
    return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
}

/**
 * Applies ops to a slot (returns a new object; `null` when the slot is deleted).
 * Same semantics as the SQL function, used for optimistic UI updates.
 */
export function applySlotOps(slot, ops = []) {
    let s = isPlainObject(slot) ? cloneJson(slot) : {};
    for (const op of ops || []) {
        if (!op) continue;
        const f = op.field;
        switch (op.op) {
            case 'delete_slot':
                return null;
            case 'set':
                s[f] = cloneJson(op.value);
                break;
            case 'unset':
                delete s[f];
                break;
            case 'arr_add':
            case 'arr_remove': {
                const arr = Array.isArray(s[f]) ? s[f].filter((e) => !itemMatchesOp(e, op)) : [];
                if (op.op === 'arr_add') arr.push(cloneJson(op.value));
                s[f] = arr;
                break;
            }
            case 'map_set': {
                const obj = isPlainObject(s[f]) ? { ...s[f] } : {};
                obj[op.key] = cloneJson(op.value);
                s[f] = obj;
                break;
            }
            case 'map_unset': {
                const obj = isPlainObject(s[f]) ? { ...s[f] } : {};
                delete obj[op.key];
                s[f] = obj;
                break;
            }
            default:
                throw new Error(`Unknown slot op: ${op.op}`);
        }
    }
    return s;
}

function arrayItemKey(item) {
    const id = invigItemId(item);
    return id !== null ? `id:${id}` : `v:${stableStringify(item)}`;
}

/**
 * Computes the minimal ops that turn `base` (the slot as last seen from the
 * cloud) into `local` (the slot as edited on this device).
 * Arrays are diffed by element identity (email), maps key by key, other fields
 * as whole values. Missing vs. empty array/object is treated as "no change".
 */
export function computeSlotOps(base, local) {
    const hasBase = isPlainObject(base);
    if (local === undefined || local === null) {
        return hasBase ? [slotOp.deleteSlot()] : [];
    }
    if (!isPlainObject(local)) return [];
    const b = hasBase ? base : {};
    const ops = [];
    const fields = new Set([...Object.keys(b), ...Object.keys(local)]);
    for (const f of fields) {
        const bv = b[f];
        const lv = local[f];
        if (lv === undefined) {
            if (bv !== undefined) ops.push(slotOp.unset(f));
            continue;
        }
        if (Array.isArray(lv) && (Array.isArray(bv) || bv === undefined || bv === null)) {
            const bArr = Array.isArray(bv) ? bv : [];
            const bMap = new Map(bArr.map((it) => [arrayItemKey(it), it]));
            const lMap = new Map(lv.map((it) => [arrayItemKey(it), it]));
            for (const [k, it] of bMap) {
                if (!lMap.has(k)) ops.push(slotOp.arrRemove(f, it));
            }
            for (const [k, it] of lMap) {
                if (!bMap.has(k) || stableStringify(bMap.get(k)) !== stableStringify(it)) {
                    ops.push(slotOp.arrAdd(f, it));
                }
            }
            continue;
        }
        if (isPlainObject(lv) && (isPlainObject(bv) || bv === undefined || bv === null)) {
            const bObj = isPlainObject(bv) ? bv : {};
            for (const k of Object.keys(bObj)) {
                if (!(k in lv) || lv[k] === undefined) ops.push(slotOp.mapUnset(f, k));
            }
            for (const k of Object.keys(lv)) {
                if (lv[k] === undefined) continue;
                if (!(k in bObj) || stableStringify(bObj[k]) !== stableStringify(lv[k])) {
                    ops.push(slotOp.mapSet(f, k, lv[k]));
                }
            }
            continue;
        }
        if (stableStringify(bv) !== stableStringify(lv)) ops.push(slotOp.set(f, lv));
    }
    return ops;
}

/**
 * Ops for invig_apply_advance_unav_ops: diff of one date's { FN: [], AN: [] }
 * entry, keyed by email. Entries without an email cannot be addressed and are skipped.
 */
export function computeAdvanceUnavOps(date, baseEntry, localEntry) {
    const ops = [];
    for (const session of ['FN', 'AN']) {
        const bArr = Array.isArray(baseEntry?.[session]) ? baseEntry[session] : [];
        const lArr = Array.isArray(localEntry?.[session]) ? localEntry[session] : [];
        const bMap = new Map();
        bArr.forEach((it) => { const id = invigItemId(it); if (id) bMap.set(id, it); });
        const lMap = new Map();
        lArr.forEach((it) => { const id = invigItemId(it); if (id) lMap.set(id, it); });
        for (const id of bMap.keys()) {
            if (!lMap.has(id)) ops.push({ op: 'remove', date, session, id });
        }
        for (const [id, it] of lMap) {
            if (!bMap.has(id) || stableStringify(bMap.get(id)) !== stableStringify(it)) {
                ops.push({ op: 'add', date, session, id, value: it });
            }
        }
    }
    return ops;
}

const SLOT_REJECTION_MESSAGES = {
    SLOT_FULL: 'This slot just filled up — someone else confirmed before you. Please pick another slot.',
    LOCKED: '🚫 Slot Locked! Contact Admin.',
    ADMIN_LOCKED: '🛡️ The Admin has locked this slot for manual assignment. This change is not allowed right now.',
    ADMIN_POSTED: '🚫 This duty was assigned by the Admin and cannot be cancelled. Please use the \'Exchange\' option.',
    EXCHANGE_GONE: '⚠️ This exchange is no longer available — another faculty member accepted it first, or it was withdrawn.',
    NOT_ASSIGNED: '⚠️ You are no longer assigned to this duty.',
    SLOT_GONE: '⚠️ This slot no longer exists. It may have been removed by the Admin.',
    FORBIDDEN: '🚫 You are not allowed to make this change.'
};

export function describeSlotRejection(code) {
    return SLOT_REJECTION_MESSAGES[code] || `⚠️ The change could not be saved (${code || 'unknown reason'}).`;
}

// ---------------------------------------------------------------------------
// Server-side merge support (migration 003: bridge_merge_doc)
// ---------------------------------------------------------------------------

/**
 * Compiles a Firestore-style setDoc(..., {merge:true}) / updateDoc() patch into
 * the op list understood by public.bridge_apply_merge_ops(). Applying the ops on
 * the server gives the same document as applySentinelsAndMerge() in the browser,
 * without downloading the record first.
 */
export function compileMergeOps(patchData, { isUpdate = false, nowIso = new Date().toISOString() } = {}) {
    const ops = [];
    const walk = (obj, prefix, ciInherit) => {
        for (const [k, v] of Object.entries(obj || {})) {
            const path = [...prefix, k];
            const ci = Boolean(ciInherit || CASE_INSENSITIVE_ARRAY_KEYS.has(k));
            if (isSentinel(v, 'deleteField')) {
                ops.push({ o: 'unset', p: path });
            } else if (isSentinel(v, 'serverTimestamp')) {
                ops.push({ o: 'set', p: path, v: nowIso });
            } else if (isSentinel(v, 'arrayUnion')) {
                ops.push({ o: 'union', p: path, v: v.values.map((x) => deepResolveValue(x, nowIso)), ...(ci ? { ci: true } : {}) });
            } else if (isSentinel(v, 'arrayRemove')) {
                ops.push({ o: 'remove', p: path, v: v.values.map((x) => deepResolveValue(x, nowIso)), ...(ci ? { ci: true } : {}) });
            } else if (isPlainObject(v)) {
                ops.push({ o: 'obj', p: path });
                walk(v, path, ci);
            } else {
                const resolved = deepResolveValue(v, nowIso);
                if (resolved !== undefined) ops.push({ o: 'set', p: path, v: resolved });
            }
        }
    };
    for (const [k, v] of Object.entries(patchData || {})) {
        if (isUpdate && k.includes('.')) {
            const parts = k.split('.').filter(Boolean);
            if (parts.length > 1) {
                walk({ [parts[parts.length - 1]]: v }, parts.slice(0, -1), false);
                continue;
            }
        }
        walk({ [k]: v }, [], false);
    }
    return ops;
}

/** Cache key for a conditional read (per signed-in user, table, row and field projection). */
export function docCacheKey(userKey, info, fields = null) {
    const f = Array.isArray(fields) && fields.length ? [...fields].sort().join(',') : '';
    return [userKey || '', info.table, info.collegeId && info.table !== 'colleges' ? info.collegeId : '', info.docId, f].join('|');
}

/** Picks top-level fields from a document (used when the server cannot project). */
export function pickFields(data, fields) {
    if (!data || typeof data !== 'object' || !Array.isArray(fields)) return data;
    const out = {};
    for (const f of fields) if (Object.prototype.hasOwnProperty.call(data, f)) out[f] = data[f];
    return out;
}

/**
 * PostgREST filter for public_seating "collegeId ==" queries, so a cleanup scan
 * downloads one college's rows instead of every row the user can see.
 * Returns null when the value is not safe to embed in an or=() filter.
 */
export function publicSeatingCollegeFilter(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_.@-]{1,200}$/.test(value)) return null;
    return `college_id.eq.${value},data->>collegeId.eq.${value}`;
}

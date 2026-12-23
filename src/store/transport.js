// @ts-check
/**
 * HTTP transport — the ONLY module that talks to SillyTavern's two file
 * surfaces (design: docs/design/2026-12-23-storage-unification-design.md §3):
 *
 *   POST /api/files/list    { prefix }               → string[]   (SillyTavern ≥ 1.20)
 *   GET  /user/files/<name>                          → text       (404 → null)
 *   POST /api/files/upload  { name, data: base64 }   → atomic whole-file write
 *   POST /api/files/delete  { path }                 → unlink
 *   POST /api/files/verify  { urls: [] }             → probe of the user-files surface
 *   POST /api/images/upload / list / delete / folders → the native ST gallery
 *
 * The server offers no conditional write and no folders: names are
 * `[A-Za-z0-9_-.]` only, and every upload blind-overwrites its target.
 */
import { getCtx, fetchWithTimeout } from '../core.js';

/** Below this body size an unload keepalive flush is attempted (fetch keepalive cap ≈64KB). */
export const KEEPALIVE_BODY_LIMIT = 60 * 1024;

const LIST_URL = '/api/files/list';
const UPLOAD_URL = '/api/files/upload';
const DELETE_URL = '/api/files/delete';
const VERIFY_URL = '/api/files/verify';
const IMAGE_UPLOAD_URL = '/api/images/upload';
const IMAGE_LIST_URL = '/api/images/list';
const IMAGE_DELETE_URL = '/api/images/delete';
const IMAGE_FOLDERS_URL = '/api/images/folders';

const uploadedListeners = new Set();

/**
 * Be told the name of every file that reached the server (not of a failed
 * upload). The Data Maid shield subscribes: a file written mid-session must be
 * protected without waiting for the next page load.
 */
export function onUploaded(listener) {
    uploadedListeners.add(listener);
    return () => uploadedListeners.delete(listener);
}

export function notifyUploaded(name) {
    for (const listener of uploadedListeners) {
        try { listener(name); } catch { /* a listener must never break an upload */ }
    }
}

export function stHeaders() {
    const h = getCtx()?.getRequestHeaders?.();
    return { ...(h && typeof h === 'object' ? h : {}), 'Content-Type': 'application/json' };
}

/** UTF-8-safe base64 (stored values are user text, not Latin1). */
export function textToBase64(text) {
    const bytes = new TextEncoder().encode(String(text));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

/**
 * Names of the server files carrying `prefix`, sorted.
 * @returns {Promise<string[]|null>} null when the route does not exist
 *   (SillyTavern < 1.20). A network failure or a non-list answer throws —
 *   the latter with `code: 'malformed'`, so the caller can tell "old tavern"
 *   from "tavern not answering".
 */
export async function listFiles(prefix = '') {
    let res;
    try {
        res = await fetch(LIST_URL, { method: 'POST', headers: stHeaders(), body: JSON.stringify({ prefix }) });
    } catch (cause) {
        throw new Error(`list failed: network (${cause?.message || cause})`, { cause });
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`list failed: ${res.status}`);
    let names;
    try { names = await res.json(); } catch { names = null; }
    if (!Array.isArray(names)) {
        const err = new Error('list failed: the server did not answer with a list of names');
        err.code = 'malformed';
        throw err;
    }
    return names.filter(name => typeof name === 'string');
}

/** Server file text; null when the file does not exist. Other failures throw. */
export async function readFile(name) {
    const res = await fetch(`/user/files/${encodeURIComponent(name)}`, { method: 'GET', cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`read failed: ${res.status}`);
    const text = await res.text();
    return text || null;
}

/**
 * Whole-file atomic upload. Throws on a refused upload unless `keepalive`
 * (the unload path cannot observe the outcome anyway).
 * @returns {Promise<Response>} the server answer
 */
export async function uploadFile(name, base64, { keepalive = false, signal } = {}) {
    const res = await fetch(UPLOAD_URL, {
        method: 'POST',
        headers: stHeaders(),
        body: JSON.stringify({ name, data: base64 }),
        ...(keepalive ? { keepalive: true } : {}),
        ...(signal === undefined ? {} : { signal }),
    });
    if (!res.ok && !keepalive) {
        const detail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        let serverError = '';
        try { serverError = JSON.parse(detail)?.error || ''; } catch { /* not JSON */ }
        if (!serverError && typeof res.json === 'function') {
            try { serverError = (await res.json())?.error || ''; } catch { /* not JSON */ }
        }
        throw new Error(serverError || `upload failed: ${res.status} ${detail}`);
    }
    if (res.ok) notifyUploaded(name);
    return res;
}

/**
 * Delete a server file. A missing file is the target state already (404 →
 * true). Any other refusal answers false; a network failure throws.
 */
export async function deleteFile(name, { signal } = {}) {
    const res = await fetch(DELETE_URL, {
        method: 'POST',
        headers: stHeaders(),
        body: JSON.stringify({ path: `user/files/${name}` }),
        ...(signal === undefined ? {} : { signal }),
    });
    return res.ok || res.status === 404;
}

/** Probe the user-files surface (`POST /api/files/verify`); the bare Response is returned. */
export function probeUserFiles() {
    return fetch(VERIFY_URL, { method: 'POST', headers: stHeaders(), body: JSON.stringify({ urls: [] }) });
}

/** Immediate sub-folder names of SillyTavern's native image gallery. */
export async function listNativeImageFolders() {
    const res = await fetch(IMAGE_FOLDERS_URL, { method: 'POST', headers: stHeaders() });
    if (!res.ok) throw new Error(`folders list failed: ${res.status}`);
    const list = await res.json().catch(() => []);
    return Array.isArray(list) ? list : [];
}

/** `POST /api/images/upload` — the native gallery upload; the bare Response is returned. */
export function uploadNativeImage(body, { signal, timeoutMs, diagnostic } = {}) {
    return fetchWithTimeout(IMAGE_UPLOAD_URL, {
        method: 'POST',
        headers: stHeaders(),
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
        ...(diagnostic ? { __urisDiagnostic: { ...diagnostic, role: 'native-upload' } } : {}),
    }, timeoutMs);
}

/** `POST /api/images/list` — one gallery folder's file names; the bare Response is returned. */
export function listNativeImageFiles(body, { signal } = {}) {
    return fetch(IMAGE_LIST_URL, {
        method: 'POST',
        headers: stHeaders(),
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
    });
}

/** `POST /api/images/delete` — the bare Response is returned (callers decide about 404). */
export function deleteNativeImage(path, { signal } = {}) {
    return fetch(IMAGE_DELETE_URL, {
        method: 'POST',
        headers: stHeaders(),
        body: JSON.stringify({ path }),
        ...(signal === undefined ? {} : { signal }),
    });
}

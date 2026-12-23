// @ts-check
/**
 * Data care: the orphan-file sweep (Settings), the daily silent care and the
 * removal hook's (manifest `clean`) server-file inventory. All touch only
 * URIS-owned surfaces: the URIS_Refs / URIS_Thumbs image folders and the
 * uris_* user files. Gallery images in character folders belong to ST's
 * native gallery and are deliberately never touched here.
 */
import { listNativeImages, THUMBNAIL_FOLDER } from './native-image-storage.js';
import { canonicalizeUserFilePath, canonicalizeStoredPath } from './native-image-path.js';
import { listRefs } from './refs-library.js';
import { listCards } from './gallery-index.js';
import { suspendAllStoresForClean } from './file-store.js';
import { deleteStoredServerFile } from './user-files-storage.js';
import { listFiles, deleteFile } from './store/transport.js';
import { PREFIX, classify } from './store/names.js';
import { clearShield, isReferencedBlob, recordsLoaded } from './store/shield.js';
import { warn } from './core.js';

const REFS_FOLDER = 'URIS_Refs';

/** Daily care state: last-run clock and the previous run's candidates. */
const CARE_AT_KEY = 'uris_care_at';
const CARE_SEEN_KEY = 'uris_care_seen';
const CARE_GAP_MS = 24 * 60 * 60 * 1000;

/** ST-relative paths that live records still point at. */
async function referencedPaths(deps) {
    const refs = deps.refs ? await deps.refs() : await listRefs();
    const cards = deps.cards ? await deps.cards() : await listCards({ reconcile: false });
    const used = new Set();
    for (const ref of refs) {
        for (const p of [ref.imagePath, ref.thumbPath]) {
            if (p) used.add(canonicalizeStoredPath(p) || p);
        }
    }
    for (const card of cards) {
        // Карточка может ссылаться и на файл в URIS-папках (референс, поднятый
        // в галерею) — иначе свип удалит бинарник из-под живой карточки.
        for (const p of [card.thumbPath, card.imagePath]) {
            if (p) used.add(canonicalizeStoredPath(p) || p);
        }
    }
    return used;
}

/**
 * Files in the URIS image folders and in user/files that no live record
 * points at. Report-only: the caller renders the list and asks for a
 * confirmation before deleting. The user/files side comes from the directory
 * listing (the registry is gone — the listing IS the inventory), filtered to
 * known blob kinds, so only real URIS binaries are ever offered.
 * @param {{listFolder?:Function, listFiles?:Function, refs?:Function, cards?:Function}} [deps] - injection for tests
 * @returns {Promise<string[]>} canonical paths, sorted
 */
export async function findOrphanRefFiles(deps = {}) {
    const listFolder = deps.listFolder || ((folder) => listNativeImages({ folder }));
    const used = await referencedPaths(deps);
    const [refFiles, thumbFiles, urisNames] = await Promise.all([
        listFolder(REFS_FOLDER),
        listFolder(THUMBNAIL_FOLDER),
        deps.listFiles ? deps.listFiles(PREFIX) : listFiles(PREFIX),
    ]);
    const blobPaths = (Array.isArray(urisNames) ? urisNames : [])
        .filter(name => classify(name).type === 'blob')
        .map(name => canonicalizeUserFilePath(`user/files/${name}`))
        .filter(Boolean);
    return [...new Set([...refFiles, ...thumbFiles, ...blobPaths])]
        .filter(path => !used.has(canonicalizeStoredPath(path) || path))
        .sort();
}

/**
 * Delete image files by ST-relative path. A 404 counts as success: the file
 * is already in the target state (gone). Returns how many deletes succeeded.
 */
export async function deleteOrphanFiles(paths, { signal } = {}) {
    let deleted = 0;
    for (const path of paths) {
        // deleteStoredServerFile routes by path shape (user/files vs
        // user/images) and treats 404 as success.
        if (await deleteStoredServerFile(path, { signal })) deleted++;
    }
    return deleted;
}

function localGet(key) {
    try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}

function localSet(key, value) {
    // Quota / private-mode failures cost nothing: the next run re-learns.
    try { globalThis.localStorage?.setItem(key, value); } catch { /* ignore */ }
}

function readPreviousCandidates() {
    try { return JSON.parse(localGet(CARE_SEEN_KEY) || '[]'); } catch { return []; }
}

/**
 * The daily silent care (design §5.5): at most one run per 24 h per browser.
 * Candidates are blobs (`uris_thumb_*`, `uris_ref_*`) that no live record
 * points at — under the same rule the shield uses. A candidate is deleted
 * only when it was already a candidate at the previous run and ≥ 24 h have
 * passed since then; names `classify` sorts as anything other than `blob`
 * are never deleted here. A failed delete is not retried in this run and
 * simply stays a candidate for the next one.
 * @param {{now?: number}} [options] - `now` is a point in time, not a clock function
 * @param {{listFiles?: Function, refs?: Function, cards?: Function, deleteFile?: Function}} [deps] - injection for tests
 * @returns {Promise<{ran: boolean, deleted: string[], candidates: number}>}
 */
export async function runDailyCare({ now = Date.now() } = {}, deps = {}) {
    const storedAt = localGet(CARE_AT_KEY);
    const lastAt = storedAt ? Number(storedAt) : NaN;
    if (Number.isFinite(lastAt) && now - lastAt < CARE_GAP_MS) {
        return { ran: false, deleted: [], candidates: 0 };
    }
    // The records decide what is an orphan. Until both record stores have
    // loaded nothing is recorded or deleted, and the clock stays put.
    if (!recordsLoaded(deps)) {
        return { ran: false, deleted: [], candidates: 0 };
    }
    const names = deps.listFiles ? await deps.listFiles(PREFIX) : await listFiles(PREFIX);
    if (!Array.isArray(names)) {
        // Old tavern or a broken route — read-only, the clock stays put.
        return { ran: false, deleted: [], candidates: 0 };
    }
    // One snapshot of the live records; the shield's reference rule awaits
    // exactly these promises for each candidate.
    const refsPromise = deps.refs ? deps.refs() : listRefs();
    const cardsPromise = deps.cards ? deps.cards() : listCards({ reconcile: false });
    const recordDeps = { refs: () => refsPromise, cards: () => cardsPromise };
    const candidates = [];
    for (const name of names) {
        if (classify(name).type !== 'blob') continue;
        if (await isReferencedBlob(name, recordDeps)) continue;
        candidates.push(name);
    }
    const previous = new Set(readPreviousCandidates());
    const deleted = [];
    const del = deps.deleteFile || deleteFile;
    for (const name of candidates) {
        if (!previous.has(name)) continue;
        try { if (await del(name)) deleted.push(name); } catch { /* stays a candidate */ }
    }
    localSet(CARE_SEEN_KEY, JSON.stringify(candidates));
    localSet(CARE_AT_KEY, String(now));
    return { ran: true, deleted, candidates: candidates.length };
}

/** Delete every image in the two URIS folders. Returns the deleted count. */
export async function deleteOwnedImageFolders(deps = {}) {
    const listFolder = deps.listFolder || ((folder) => listNativeImages({ folder }));
    const files = [...await listFolder(REFS_FOLDER), ...await listFolder(THUMBNAIL_FOLDER)];
    return deleteOrphanFiles(files);
}

/**
 * The uninstall sequence (design §5.5): freeze every store FIRST — the
 * extension is still live when ST runs the clean hook, and any later flush
 * would resurrect the files deleted below (proven live 2026-11-01) — then
 * delete every `uris_*` user file straight from the directory listing (the
 * prefix is ours by ST's naming convention; no blind name probing), then the
 * two legacy image folders, then the shield key.
 * @returns {Promise<{files: number, images: number}>}
 */
export async function uninstallData() {
    suspendAllStoresForClean();
    let files = 0;
    const names = await listFiles(PREFIX);
    if (!Array.isArray(names)) {
        warn('uninstallData: the file listing is unavailable — URIS user files were not deleted');
    } else {
        for (const name of names) {
            if (typeof name !== 'string' || !name.startsWith(PREFIX)) continue;
            try { if (await deleteFile(name)) files++; } catch { /* uninstall race */ }
        }
    }
    const images = await deleteOwnedImageFolders();
    // Nothing is owned after this point — drop the shield key entirely
    // instead of editing names one by one (shards the listing never showed
    // would leak otherwise).
    clearShield();
    return { files, images };
}

/**
 * The clean-hook entry point. Historical name kept for the caller; the work
 * and ordering live in uninstallData.
 */
export async function cleanAllData() {
    return uninstallData();
}

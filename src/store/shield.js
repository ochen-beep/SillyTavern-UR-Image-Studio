// @ts-check
/**
 * The Data Maid shield as a derivative of data (storage unification design
 * §5.3). SillyTavern's Data Maid scans user/files (flat) and offers for
 * deletion every file not registered in
 * `extension_settings.character_attachments` (verified live 2026-11-06:
 * src/endpoints/data-maid.js #collectFiles reads it, #collectImages does not;
 * a registered `user/files/...` URL disappears from the report). The
 * pseudo-character key below is never rendered by the attachments UI
 * (its readers key off the CURRENT character's avatar — public/script.js
 * chats.js), so entries are invisible yet keep Data Maid away.
 *
 * Nobody maintains the list by hand anymore: after the stores are ready the
 * shield is REBUILT from the directory listing — every name the name table
 * knows goes in (packs, single-document stores, shard files, legacy sources
 * and their `.corrupt` copies), except blobs (`uris_thumb_*`, `uris_ref_*`),
 * which enter only while at least one live record — a card or a reference —
 * still points at them. A `uris_*` name `classify` does not know comes back
 * as `unknown` and is never touched. An unchanged set writes nothing;
 * a changed one replaces the array and costs a single debounced settings
 * save.
 */
import { getCtx, saveSettings, warn } from '../core.js';
import { canonicalizeUserFilePath, canonicalizeStoredPath } from '../native-image-path.js';
import { listFiles } from './transport.js';
import { PREFIX, classify } from './names.js';
import { listCards, galleryStoreMode } from '../gallery-index.js';
import { listRefs, refsStoreMode } from '../refs-library.js';

const SHIELD_KEY = 'URIS Storage';

/**
 * Whether the live records may be trusted to say what is referenced. A store
 * that did not load reads as "no records", and under that every blob looks
 * unreferenced — so the shield and the cleanup both wait until both record
 * stores are in file mode. Readers injected by a test vouch for themselves.
 */
export function recordsLoaded(deps = {}) {
    if (deps.refs && deps.cards) return true;
    return refsStoreMode() === 'file' && galleryStoreMode() === 'file';
}

function attachmentsMap() {
    const ctx = getCtx();
    if (!ctx?.extensionSettings) return null;
    if (typeof ctx.extensionSettings.character_attachments !== 'object' || ctx.extensionSettings.character_attachments === null) {
        ctx.extensionSettings.character_attachments = {};
    }
    return ctx.extensionSettings.character_attachments;
}

/**
 * Canonical paths at least one live record points at. Blobs are protected
 * under the same rule the cleanup uses: a file lives while a record needs it
 * (cards: thumbPath/imagePath; refs: imagePath/thumbPath).
 */
async function liveRecordPaths(deps) {
    const refs = deps.refs ? deps.refs() : listRefs();
    const cards = deps.cards ? deps.cards() : listCards({ reconcile: false });
    const used = new Set();
    for (const ref of await refs) {
        for (const p of [ref?.imagePath, ref?.thumbPath]) {
            const canonical = canonicalizeStoredPath(p);
            if (canonical) used.add(canonical);
        }
    }
    for (const card of await cards) {
        for (const p of [card?.imagePath, card?.thumbPath]) {
            const canonical = canonicalizeStoredPath(p);
            if (canonical) used.add(canonical);
        }
    }
    return used;
}

/**
 * The one "is this blob referenced by a live record" rule (design §5.4): a
 * blob lives while at least one live record — a card or a reference — points
 * at it. The daily care asks the same question as rebuildShield, so the rule
 * is shared here instead of copied.
 * @param {string} name - bare user/files name (`uris_ref_…`)
 * @param {{refs?: Function, cards?: Function}} [deps] - same shape liveRecordPaths takes
 * @returns {Promise<boolean>}
 */
export async function isReferencedBlob(name, deps = {}) {
    const canonical = canonicalizeUserFilePath(`user/files/${name}`);
    if (!canonical) return false;
    return (await liveRecordPaths(deps)).has(canonical);
}

/** True when the stored list already holds exactly the wanted `{url}` entries. */
function sameShield(current, wanted) {
    if (!Array.isArray(current) || current.length !== wanted.length) return false;
    const seen = new Set();
    for (const entry of current) {
        // Anything but a bare `{ url }` counts as a difference: the next write
        // replaces the array wholesale and drops legacy shape/junk entries.
        if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 1 || typeof entry.url !== 'string') return false;
        seen.add(entry.url);
    }
    return wanted.every(url => seen.has(url));
}

/**
 * Rebuild the shield from the server listing and the live records. A listing
 * that is unavailable (old tavern, network failure) leaves the previous
 * shield untouched — protection must not collapse with the route.
 * @param {{listFiles?:Function, refs?:Function, cards?:Function}} [deps] - injection for tests
 * @returns {Promise<{changed: boolean, entries: number}>}
 */
export async function rebuildShield(deps = {}) {
    if (!recordsLoaded(deps)) return { changed: false, entries: 0 };
    const names = deps.listFiles ? await deps.listFiles(PREFIX) : await listFiles(PREFIX);
    if (!Array.isArray(names)) return { changed: false, entries: 0 };
    const used = await liveRecordPaths(deps);
    const urls = [];
    for (const name of names) {
        const kind = classify(name);
        if (kind.type === 'unknown') continue;
        const url = canonicalizeUserFilePath(`user/files/${name}`);
        if (!url) continue;
        if (kind.type === 'blob' && !used.has(url)) continue;
        urls.push(url);
    }
    const wanted = [...new Set(urls)].sort();
    const map = attachmentsMap();
    if (!map) return { changed: false, entries: 0 };
    if (sameShield(map[SHIELD_KEY], wanted)) return { changed: false, entries: wanted.length };
    map[SHIELD_KEY] = wanted.map(url => ({ url }));
    try { saveSettings(); } catch { /* in-memory until the next successful save */ }
    return { changed: true, entries: wanted.length };
}

/** A burst of uploads (one generation, an import) collapses into one rebuild. */
const SHIELD_REBUILD_DELAY_MS = 2000;
let rebuildTimer = null;

/**
 * Rebuild the shield soon: every upload of a URIS file calls this, so a file
 * written mid-session is protected without waiting for the next page load.
 * Debounced — a burst costs one listing and at most one settings save.
 */
export function scheduleShieldRebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
        rebuildTimer = null;
        rebuildShield().catch(cause => warn('shield rebuild:', cause?.message || cause));
    }, SHIELD_REBUILD_DELAY_MS);
}

/** Remove the whole shield key (clean hook — nothing is owned anymore). */
export function clearShield() {
    const map = attachmentsMap();
    if (!map || !Object.hasOwn(map, SHIELD_KEY)) return false;
    delete map[SHIELD_KEY];
    try { saveSettings(); } catch { /* in-memory until the next successful save */ }
    return true;
}

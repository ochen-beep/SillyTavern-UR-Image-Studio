// @ts-check
/**
 * Wire-canvas evidence: what a gateway did to canvases it silently downgraded.
 *
 * Manifest-less GPT-image gateways accept arbitrary WxH per the OpenAI
 * reference, but relays clamp canvases through their own internal quality
 * modes — silently. Live 2026-12-17 (elysium flare vs ddtnew, same canvas):
 *   - elysium returned 1536x1024 for a requested 3248x2160 (3:2@4K), while
 *     ddtnew returned 3248x2160 verbatim;
 *   - elysium halved 3840x1648 (21:9@4K) to 1916x821;
 *   - the accepted set is NOT derivable from dimensions (2160x2160 passed on
 *     elysium while 3248x2160 fell back), so no universal table can predict
 *     it — the knowledge has to be per-connection, learned from experience.
 *
 * Without this memory the user pays the full 4K price for a canvas the
 * gateway will downgrade again, and learns about it only from the post-check
 * shortfall warning (image-api.js resolution-shortfall). With it, the adapter
 * warns BEFORE the paid POST on the next request for the same canvas.
 *
 * The pattern mirrors delivery-evidence.js: browser-local localforage with a
 * synchronous memory mirror (the pre-send read cannot await), TTL-bounded,
 * best-effort writes that never throw into the generation flow.
 */
import { serialize } from './serialize.js';

/** A downgrade verdict steers pre-send warnings for 30 days, then expires. */
export const CANVAS_DOWNGRADE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Bounded per connection: one entry per distinct requested canvas. */
const MAX_CANVAS_ENTRIES = 16;

const STORE_KEY = 'uris_wire_canvas_evidence';
const memory = new Map(); // connId -> { [canvas]: { at, expectedMegapixels, actualMegapixels } }

function localforageStore() {
    return globalThis.SillyTavern?.libs?.localforage || null;
}

let loadPromise = null;
function ensureStoreLoaded() {
    if (!loadPromise) {
        const store = localforageStore();
        loadPromise = Promise.resolve(store?.getItem?.(STORE_KEY) ?? null)
            .then(raw => {
                for (const [connId, entry] of Object.entries(raw || {})) {
                    if (entry && typeof entry === 'object') memory.set(connId, entry);
                }
            })
            .catch(() => { /* telemetry storage is best-effort */ });
    }
    return loadPromise;
}
// Warm the mirror once per page load (browser); node tests stub the store
// before import, non-SillyTavern environments skip silently.
ensureStoreLoaded();

async function persist(connId) {
    const store = localforageStore();
    if (!store) return;
    try {
        const raw = { ...(await store.getItem(STORE_KEY).catch(() => null) || {}) };
        if (memory.has(connId)) raw[connId] = memory.get(connId);
        else delete raw[connId];
        await store.setItem(STORE_KEY, raw);
    } catch { /* best-effort */ }
}

/** Requested canvas identity, e.g. "3248x2160". */
function canvasKey(width, height) {
    return `${width}x${height}`;
}

/**
 * Remember that this connection silently downgraded a requested canvas.
 * Best-effort telemetry: never throws, unknown ids stay memory-only.
 * @param {{connId: string, canvas: {width: number, height: number}, expectedMegapixels: number, actualMegapixels: number}} input
 * @param {{now?: () => number}} [options]
 */
export async function noteCanvasDowngrade(input, options = {}) {
    const { connId, canvas, expectedMegapixels, actualMegapixels } = input || {};
    if (!connId || !canvas?.width || !canvas?.height) return;
    const now = new Date((options.now || Date.now)()).toISOString();
    const entry = memory.get(connId) || {};
    const keys = Object.keys(entry);
    if (keys.length >= MAX_CANVAS_ENTRIES && !entry[canvasKey(canvas.width, canvas.height)]) {
        // Evict the oldest verdict when the map is full.
        const oldest = keys.sort((a, b) => (entry[a]?.at || '').localeCompare(entry[b]?.at || ''))[0];
        delete entry[oldest];
    }
    entry[canvasKey(canvas.width, canvas.height)] = { at: now, expectedMegapixels, actualMegapixels };
    memory.set(connId, entry);
    await serialize(`canvas-evidence:${connId}`, () => persist(connId));
}

/**
 * The stored downgrade verdict for a canvas, or null when none is fresh.
 * SYNC (the pre-send warning is built with the payload).
 * @param {string|undefined} connId
 * @param {{width: number, height: number}|null|undefined} canvas
 * @param {{now?: () => number}} [options]
 * @returns {{at: string, expectedMegapixels: number, actualMegapixels: number}|null}
 */
export function canvasDowngradeHint(connId, canvas, options = {}) {
    if (!connId || !canvas?.width || !canvas?.height) return null;
    const entry = memory.get(connId)?.[canvasKey(canvas.width, canvas.height)];
    if (!entry) return null;
    const nowMs = (options.now || Date.now)();
    const atMs = Date.parse(entry.at || '');
    if (!Number.isFinite(atMs) || nowMs - atMs > CANVAS_DOWNGRADE_TTL_MS) return null;
    return entry;
}

/** Test seam: reset the mirror and reload it from the store on next read. */
export function resetCanvasEvidenceForTests() {
    memory.clear();
    loadPromise = null;
}

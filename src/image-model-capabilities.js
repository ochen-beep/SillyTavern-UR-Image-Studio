// @ts-check
/**
 * Per-model image-geometry capabilities for the Google image family.
 *
 * A model id is not a capability manifest, but the resolution tiers ARE
 * documented per model, and getting this wrong is not cosmetic: an unsupported
 * `imageSize` can hard-fail the whole request, taking the aspect ratio down
 * with it. Two independent confirmations:
 *   - Google's model pages: "Gemini 3.1 Flash Lite Image only supports 1K
 *     resolution. (Note: 2K and 4K are unsupported)."
 *     (ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite-image)
 *   - new-api relay software clears `imageSize` for `nano-banana` and
 *     `gemini-2.5-flash-image` precisely because the upstream answered with an
 *     internal error instead of ignoring the field.
 * Live probe 2026-09-16 (new-api relay): lite + `image_size: "2K"` → HTTP 502
 * from the gateway, while the same request without the size returned an image.
 *
 * `null` means "no per-model knowledge" and must never gate a request: unknown
 * (custom, renamed, future) models keep the previous permissive behaviour.
 */
import { VALID_ASPECT_RATIOS } from './core.js';

/** Resolution tiers the Gemini image API accepts, in ascending cost order. */
export const IMAGE_SIZE_TIERS = Object.freeze(['512', '1K', '2K', '4K', '8K']);

// Ordered: first match wins, so the more specific rules (lite, pro, alias with
// a generation suffix) must precede the catch-all "bare nano-banana" rule —
// otherwise `nano-banana-pro` is classified as the 2.x generation.
const GEMINI_IMAGE_SIZE_TABLE = [
    // Lite tier: 1K only, documented.
    [/flash[^/\s]*lite[^/\s]*image|image[^/\s]*lite/i, ['1K']],
    // Nano Banana 3 (gemini-nano-banana-3, 2026-12): 1K/2K/4K/8K — первый
    // тир 8K в семействе (ai.google.dev/gemini-nano-banana-3 + живой
    // манифест OpenRouter). Правило стоит ВЫШЕ 2.x catch-all.
    [/nano[-_. ]?banana[-_. ]?3/i, ['1K', '2K', '4K', '8K']],
    // 3.x pro: 1K/2K/4K.
    [/3[^/\s]*pro[^/\s]*image|nano[-_. ]?banana[-_. ]?pro/i, ['1K', '2K', '4K']],
    // Nano Banana 2.1 (gemini-nano-banana-2.1, relay alias nano-banana-2.1):
    // 1K/2K/4K — 512 остался эксклюзивом 3.1-flash (ai.google.dev, 2026-10).
    // Правило стоит ВЫШЕ nano-banana-2: суффикс ".1" обязан матчиться раньше,
    // иначе 2.1 унаследует несуществующий тир 512.
    [/nano[-_. ]?banana[-_. ]?2[._-]?\d/i, ['1K', '2K', '4K']],
    // 3.x flash image (incl. the "nano banana 2" aliases): 512/1K/2K/4K.
    [/3[^/\s]*flash[^/\s]*image|nano[-_. ]?banana[-_. ]?2/i, ['512', '1K', '2K', '4K']],
    // 2.x generation: aspectRatio exists, imageSize does not (the tier was
    // introduced with the 3.x models).
    [/(?:^|[\w-]+\/)gemini-2[._-]?\d[^/\s]*image|nano[-_. ]?banana(?![_. ]?(?:pro|2))/i, []],
];

/**
 * Resolution tiers a model accepts, or null when URIS has no knowledge of it.
 * `[]` is a real answer: the model has no size parameter at all.
 * @param {string} modelId
 * @returns {string[]|null}
 */
export function supportedImageSizesFor(modelId) {
    const model = String(modelId || '');
    if (!model) return null;
    for (const [pattern, tiers] of GEMINI_IMAGE_SIZE_TABLE) {
        if (pattern.test(model)) return [...tiers];
    }
    return null;
}

/**
 * Whether a requested resolution tier is supported by the model.
 * @param {string} modelId
 * @param {string} size requested tier, e.g. "2K"
 * @returns {true|false|null} null = unknown, do not gate
 */
export function imageSizeSupported(modelId, size) {
    const tiers = supportedImageSizesFor(modelId);
    if (tiers === null) return null;
    return tiers.includes(String(size || '').trim());
}

// ── Aspect vocabulary (URIS's 14, core.js VALID_ASPECT_RATIOS) ──
//
// The ultra extremes (1:4/4:1/1:8/8:1) are a Nano Banana 2.1/3 specialty:
// vendor docs agree with the live NanoGpt manifests (2026-12-16, 287 models —
// 51 publish an aspect enum; 21 share the "modern 15" that contains every
// core aspect plus vendor extras outside the URIS vocabulary). Statics are
// the fallback for manifest-less gateways; a manifest aspectRatios list
// always wins. UNKNOWN models fall back to the core ten — the ultras stay a
// banana-only offer instead of tempting users into upstream clamp buckets.
// This is DISPLAY filtering only (the dropdown); it never gates a request,
// and the wire-side warning remains the backstop for what it cannot know.

const ASPECT_CORE_TEN = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const ASPECT_ULTRA_FOURTEEN = [...ASPECT_CORE_TEN, '1:4', '4:1', '1:8', '8:1'];
// Flux Kontext has no 4:5/5:4 in its enum (docs.bfl.ai).
const ASPECT_KONTEXT_EIGHT = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'];
// Grok Imagine: confirmed ratios only; 1:2/2:1 sit outside the URIS vocabulary.
const ASPECT_GROK_SEVEN = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'];
// Seedream v5.0-flash is a trimmed generation (no 21:9/4:5/5:4 — live manifest).
const ASPECT_FLASH_SEVEN = ['1:1', '3:2', '2:3', '3:4', '4:3', '9:16', '16:9'];

// Ordered: first match wins. Rules are aspect-specific and deliberately do
// not reuse dispatch-plan families (seedream/qwen/flux-3 never become routing
// families — this is display filtering, not dialect selection).
const ASPECT_RATIO_TABLE = [
    [/nano[-_. ]?banana[-_. ]?3/i, ASPECT_ULTRA_FOURTEEN],
    [/nano[-_. ]?banana[-_. ]?2[._-]?\d/i, ASPECT_ULTRA_FOURTEEN],
    [/gemini-3[._-]1[^/\s]*image/i, ASPECT_ULTRA_FOURTEEN],
    [/nano[-_. ]?banana|gemini-\d[^/\s]*image/i, ASPECT_CORE_TEN],
    [/gpt-image/i, ASPECT_CORE_TEN],
    [/dall[-_. ]?e/i, ASPECT_CORE_TEN],
    [/flux[^/\s]*3/i, ASPECT_CORE_TEN],
    [/flux[^/\s]*kontext/i, ASPECT_KONTEXT_EIGHT],
    [/grok[^/\s]*(?:imagine|image)/i, ASPECT_GROK_SEVEN],
    [/seedream-v5\.0-flash/i, ASPECT_FLASH_SEVEN],
    [/seedream/i, ASPECT_CORE_TEN],
    [/qwen-image/i, ASPECT_CORE_TEN],
];

/**
 * The aspect ratios a model supports, in URIS canonical (square-first) order.
 * A manifest enum wins over the family table; a manifest speaking only values
 * outside the URIS vocabulary and unknown models both fall back to the core
 * ten — the ultra extremes are offered only where they actually work.
 * @param {string} modelId
 * @param {string[]|null} [manifestRatios] route.capabilities.aspectRatios
 * @returns {string[]}
 */
export function supportedAspectRatiosFor(modelId, manifestRatios = null) {
    if (Array.isArray(manifestRatios) && manifestRatios.length) {
        const filtered = VALID_ASPECT_RATIOS.filter(value => manifestRatios.includes(value));
        if (filtered.length) return filtered;
        return VALID_ASPECT_RATIOS.filter(value => ASPECT_CORE_TEN.includes(value));
    }
    const model = String(modelId || '');
    for (const [pattern, set] of ASPECT_RATIO_TABLE) {
        if (pattern.test(model)) {
            // Membership lives in the table, ORDER lives in the core vocabulary:
            // every source renders the dropdown in one canonical sequence.
            return VALID_ASPECT_RATIOS.filter(value => set.includes(value));
        }
    }
    return VALID_ASPECT_RATIOS.filter(value => ASPECT_CORE_TEN.includes(value));
}

/**
 * Human-readable reason for a dropped size, or null when nothing was dropped.
 * Callers use it to build their own warning entry.
 * @param {string} modelId
 * @param {string} size
 * @returns {string|null}
 */
export function unsupportedImageSizeReason(modelId, size) {
    const tiers = supportedImageSizesFor(modelId);
    if (tiers === null) return null;
    const wanted = String(size || '').trim();
    if (!wanted || tiers.includes(wanted)) return null;
    return tiers.length
        ? `модель ${modelId} поддерживает только ${tiers.join('/')}`
        : `модель ${modelId} не имеет параметра размера`;
}

// ── Seed field gating ──
//
// The UI offers the seed input only where the wire can carry it. One function,
// three sources, manifest first (the same precedence the aspect/size dropdowns
// follow):
//   1. A non-empty manifest supportedParameters enum decides per-model —
//      NanoGpt declares seed for banana-2.1/3 only (4 of 287 live models,
//      tmp/nano-full.json), OpenRouter for the flux/qwen/seedream families
//      (16 of 68, tmp/or-images-models.json).
//   2. Without a manifest the CONTRACT decides. Documented for every model:
//      pollinations (seed -1..2147483647), naistera (NovelAI tuning,
//      -1..4294967295), comfyui (%seed% in the workflow). Documented absent:
//      openai-images (no seed in the /images/generations API reference),
//      chat-completions (no dialect carries one), gemini (no parameter on any
//      image surface).
//   3. Unknown contracts expose nothing — absence of knowledge is not an offer.

const SEED_CONTRACTS = new Set(['pollinations-images', 'naistera', 'comfyui']);

/**
 * Whether the seed input makes sense for this model on this contract.
 * @param {string} modelId
 * @param {string} contract route.generationContract
 * @param {string[]|null|undefined} [manifestParams] route.capabilities.supportedParameters
 * @returns {boolean}
 */
export function seedFieldFor(modelId, contract, manifestParams = null) {
    const declared = Array.isArray(manifestParams) ? manifestParams : null;
    if (declared && declared.length > 0) return declared.includes('seed');
    return SEED_CONTRACTS.has(String(contract || ''));
}

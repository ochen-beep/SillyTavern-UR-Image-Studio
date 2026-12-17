// @ts-check
/** Provider-neutral, bounded model catalog normalization. */

const MAX_MODELS = 500;
const MAX_STRING = 256;
const MAX_LIST = 64;
const MAX_LIST_STRING = 128;
const SECRET_KEY = /(?:api[_-]?key|authorization|token|secret|password|credential|private[_-]?key)/i;

function text(value, max = MAX_STRING) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function list(value) {
    return Array.isArray(value)
        ? value.slice(0, MAX_LIST).map(item => text(item, MAX_LIST_STRING)).filter(Boolean)
        : [];
}

function supportedParameters(item) {
    const raw = item.supported_parameters || item.supportedParameters;
    if (Array.isArray(raw)) return list(raw);
    const object = safeObject(raw);
    const keys = Object.keys(object).filter(key => !SECRET_KEY.test(key));
    return keys.slice(0, MAX_LIST).map(key => text(key, MAX_LIST_STRING)).filter(Boolean);
}

function parameterValues(item, key, fallback = []) {
    const raw = item.supported_parameters || item.supportedParameters;
    const source = safeObject(raw);
    // Request-field names arrive in both spellings (resolutions/resolution),
    // values as flat arrays or typed {values:[…]} descriptors (NanoGpt live
    // 2026-12, OpenRouter image catalog).
    const singular = key.replace(/s$/, '');
    const nested = source[key] ?? source[singular] ?? source[`${key}s`];
    const values = Array.isArray(nested)
        ? nested
        : (safeObject(nested).values && Array.isArray(nested.values) ? nested.values : null);
    return list(item[key] || item[key === 'resolutions' ? 'imageSizes' : 'qualityValues'] || values);
}


function safeObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function modelList(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.data)) return payload.data;
    if (Array.isArray(payload?.models)) return payload.models;
    return null;
}

function rawModelId(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
    return text(item.id || item.name).replace(/^models\//, '');
}

function outputModalities(item) {
    const architecture = safeObject(item.architecture);
    // OpenRouter's image catalog (2026-12) lists per-modality OBJECTS at the
    // top level ({type:'image', supported_parameters:{…}}) while plain
    // strings live in architecture — merge every source's types, deduped.
    const sources = [item.output_modalities, item.outputModalities, architecture.output_modalities, architecture.outputModalities]
        .filter(Array.isArray)
        .flat();
    const types = [];
    for (const value of sources) {
        const type = typeof value === 'string' ? value : safeObject(value).type;
        if (typeof type === 'string' && type && !types.includes(type)) types.push(type);
        if (types.length >= MAX_LIST) break;
    }
    return types.map(value => value.toLowerCase());
}

function mediaKind(item) {
    const value = text(item.mediaKind || item.media_kind || item.category || item.kind).toLowerCase();
    if (value === 'image' || value === 'video' || value === 'text' || value === 'chat' || value === 'audio' || value === 'embedding') return value;
    return null;
}

function imageGeneration(item) {
    const capabilities = safeObject(item.capabilities);
    const value = item.imageGeneration ?? item.image_generation ?? capabilities.imageGeneration ?? capabilities.image_generation;
    return typeof value === 'boolean' ? value : null;
}

function referenceState(item) {
    const capabilities = safeObject(item.capabilities);
    const parameters = safeObject(item.supported_parameters || item.supportedParameters);
    const imageToImage = item.imageToImage ?? item.image_to_image ?? capabilities.imageToImage ?? capabilities.image_to_image;
    const value = item.references ?? item.supports_references ?? item.supportsReferences
        ?? item.reference_images_supported ?? item.referenceImagesSupported
        ?? item.references_supported ?? item.referencesSupported;
    if (value === true || value === 'supported') return 'supported';
    if (value === false || value === 'unsupported' || imageToImage === false) return 'unsupported';
    // A declared ceiling of 0 means the model cannot take references at all —
    // same contract the connection card and reference policy treat as
    // 'unsupported' downstream.
    if (maxReferences(item) === 0) return 'unsupported';
    if (Number.isSafeInteger(parameters.max_input_images) && parameters.max_input_images > 0) return 'supported';
    return 'unknown';
}

function maxReferences(item) {
    const parameters = safeObject(item.supported_parameters || item.supportedParameters);
    const value = item.maxReferences ?? item.max_reference_images ?? parameters.max_input_images;
    return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 64) : null;
}

function imageDeclared(item) {
    const input = safeObject(item);
    const kind = mediaKind(input);
    const modalities = outputModalities(input);
    const generated = imageGeneration(input);
    return kind === 'image' || modalities.includes('image') || modalities.includes('images') || generated === true;
}

function boundedEntry(item, { source = 'generic-models', provider = 'generic', forceImage = false } = {}) {
    const input = safeObject(item);
    const modelId = rawModelId(input);
    if (!modelId) return null;
    const modalities = outputModalities(input);
    const kind = forceImage ? 'image' : mediaKind(input);
    const generated = forceImage ? true : imageGeneration(input);
    const capabilities = safeObject(input.capabilities);
    const entry = {
        modelId,
        ...(text(input.displayName || input.title || input.label) ? { label: text(input.displayName || input.title || input.label) } : {}),
        ...(kind ? { mediaKind: kind } : {}),
        ...(modalities.length ? { outputModalities: modalities } : {}),
        ...(generated !== null ? { imageGeneration: generated } : {}),
        references: referenceState(input),
        ...(maxReferences(input) !== null ? { maxReferences: maxReferences(input) } : {}),
        ...(supportedParameters(input).length ? { supportedParameters: supportedParameters(input) } : {}),
        ...(list(input.aliases).length ? { aliases: list(input.aliases) } : {}),
        ...(parameterValues(input, 'resolutions').length ? { imageSizes: parameterValues(input, 'resolutions').map(value => value.toLowerCase()) } : {}),
        ...(parameterValues(input, 'aspect_ratio').length ? { aspectRatios: parameterValues(input, 'aspect_ratio') } : {}),
        ...(parameterValues(input, 'quality').length ? { qualityValues: parameterValues(input, 'quality').map(value => value.toLowerCase()) } : {}),
        source: text(source, 96),
        provider: text(provider, 64),
    };
    // Never copy arbitrary provider fields: this is the persistence boundary.
    for (const key of Object.keys(entry)) {
        if (SECRET_KEY.test(key)) delete entry[key];
    }
    // Keep explicit capability hints that the classifier understands.
    if (Object.hasOwn(capabilities, 'image_generation') && typeof capabilities.image_generation === 'boolean') entry.imageGeneration = capabilities.image_generation;
    return entry;
}

/**
 * Normalize a provider response while retaining every valid model entry.
 * `imageOnly` is reserved for a provider endpoint whose contract guarantees
 * image models, not for generic model-list discovery.
 */
export function normalizeModelCatalog(payload, options = {}) {
    const values = modelList(payload);
    if (!values) return { shape: null, entries: [], modelIds: [] };
    const { imageOnly = false, excludeVideo = false, source, provider } = options;
    const entries = [];
    const seen = new Set();
    for (const item of values) {
        const id = rawModelId(item);
        if (!id || seen.has(id.toLowerCase())) continue;
        const metadata = boundedEntry(item, { source, provider, forceImage: imageOnly });
        if (!metadata) continue;
        if (imageOnly && !imageDeclared(item)) continue;
        if (excludeVideo && metadata.mediaKind === 'video') continue;
        if (seen.has(metadata.modelId.toLowerCase())) continue;
        seen.add(metadata.modelId.toLowerCase());
        entries.push(metadata);
        if (entries.length >= MAX_MODELS) break;
    }
    const shape = Array.isArray(payload) ? 'pollinations' : Array.isArray(payload?.models) ? 'gemini' : 'openai';
    return { shape, entries, modelIds: entries.map(entry => entry.modelId) };
}


/**
 * Find a catalog entry by canonical modelId OR by one of its aliases.
 * Pollinations renamed entries to publisher/model ids while keeping the old
 * short ids as aliases — selections saved under 'flux' must keep resolving
 * against 'black-forest-labs/flux.1-schnell'. Case-insensitive on both
 * levels, exact wins over case-folded (mirrors the old two-pass lookup).
 * @param {string|undefined} modelId saved selection
 * @param {Array<{modelId:string, aliases?:string[]}|object>|null|undefined} metadata catalog entries
 * @returns {object|null} the matched entry or null
 */
export function matchCatalogModel(modelId, metadata) {
    if (!modelId) return null;
    if (!Array.isArray(metadata)) return null;
    const wanted = String(modelId).trim();
    if (!wanted) return null;
    const wantedLower = wanted.toLowerCase();
    let folded = null;
    for (const item of metadata) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.modelId || '').trim();
        if (id === wanted) return item;
        if (!folded && id.toLowerCase() === wantedLower) folded = item;
        if (Array.isArray(item.aliases)) {
            if (item.aliases.includes(wanted)) return item;
            if (!folded && item.aliases.some(alias => String(alias || '').trim().toLowerCase() === wantedLower)) folded = item;
        }
    }
    return folded;
}

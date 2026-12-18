// @ts-check
import { trace, VALID_ASPECT_RATIOS } from '../core.js';
import { summarizeReference } from '../references.js';
import { imageResultFromValue, providerError, readJsonResponse, authProfileFor, referencesFor, requireInvocation, assertEncodedReferenceCount, diagnosticRequestOptions, mergeWhitelistedExtraBody, ASPECT_SIZES } from './image-base.js';
import { resolveEndpoint } from '../endpoint-utils.js';
import { getProviderDescriptor } from '../provider-descriptors.js';
import { resolveWireGeometry, resolveWireQuality } from '../wire-params.js';
import { isCorsProxyAvailable } from '../proxy.js';
import { probePreflightDelivery } from '../image-transport.js';
import { editDialectHintFor, noteEditDialectOutcome } from '../delivery-evidence.js';
import { canvasDowngradeHint } from '../wire-canvas-evidence.js';

const DESCRIPTOR = getProviderDescriptor('openai-images');

// extraBody keys accepted by the AniworldAI ImagesRequest schema (NovelAI
// tuning); other gateways see them only when a connection opts in.
// complexity is the documented gpt-image-2.6 control (OpenAI API reference).
const EXTRA_BODY_KEYS = ['negative_prompt', 'seed', 'steps', 'guidance_scale', 'complexity'];

// Map all VALID_ASPECT_RATIOS (core.js) to OpenAI-compatible image sizes. The
// shared table lives in image-base.js (same vocabulary as Pollinations). The
// previous table only covered 5 ratios; selecting 3:4, 4:3, 4:5, 5:4 or 21:9
// used to omit `size` entirely, so the provider picked an aspect freely
// (often 9:16) and the user's choice was silently ignored.
//
// This table is now only the FALLBACK for gateways that publish no per-model
// manifest. When the route carries the model's own vocabulary
// (route.capabilities.imageSizes / supportedParameters — NanoGpt, OpenRouter),
// resolveWireGeometry (wire-params.js) picks the wire parameter from the
// manifest instead: model-specific WxH resolutions for Seedream, literal
// aspect strings for seedream-v5.0-pro, `aspect_ratio` for nano-banana. A new
// gateway that publishes a manifest therefore needs no code change here.
//
// Two size taxonomies exist and are NOT interchangeable:
//   - gpt-image-*: 1024x1024 | 1536x1024 | 1024x1536 (+ auto). 1792x1024 is
//     rejected by strict gateways.
//   - dall-e-3:    1024x1024 | 1792x1024 | 1024x1792. 1536x1024 does not
//     exist → HTTP 400 "invalid size".
// The family is derived from the model id; unknown families use the
// gpt-image table (the current gateway mainstream).
const ASPECT_SIZES_DALLE = new Map([
  ['1:1', '1024x1024'],
  // Landscape (dall-e-3's only wide slot)
  ['3:2', '1792x1024'], ['4:3', '1792x1024'], ['5:4', '1792x1024'], ['16:9', '1792x1024'], ['21:9', '1792x1024'],
  // Portrait
  ['2:3', '1024x1792'], ['3:4', '1024x1792'], ['4:5', '1024x1792'], ['9:16', '1024x1792'],
]);
const QUALITY_VALUES = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
// dall-e speaks the legacy quality scale (standard/hd) and REJECTS the
// gpt-image values with HTTP 400. Both vocabularies are accepted as INPUT: the
// value is persisted per chat (and the external bridge only ever sends the
// intent scale), so it outlives a model switch, and mapping low/medium→standard
// + high→hd keeps a deliberate choice from being silently replaced by the
// provider default. 'auto' has no dall-e spelling — omitting the parameter IS
// "standard" — so it resolves to undefined instead of a warning.
// The list OFFERED per family lives in dispatch-plan VALID_PARAMS and is tied
// to this table by a contract test (tests/image-provider-adapters.test.js), so
// the two sides cannot drift apart again.
const DALLE_QUALITY_MAP = new Map([
  ['low', 'standard'], ['medium', 'standard'], ['high', 'hd'],
  ['standard', 'standard'], ['hd', 'hd'],
]);

/** dall-e family: its own size table and legacy quality vocabulary. */
function isDalleModel(route) {
  return /dall[-_. ]?e/i.test(String(route?.modelId || ''));
}

// gpt-image-2 and newer accept arbitrary WIDTHxHEIGHT strings (multiples of
// 16, aspect 1:3..3:1, up to 3840x2160) — a range the fixed 3-slot taxonomy
// cannot express. When no manifest narrows the geometry further, compute the
// exact canvas for the requested aspect: live probes 2026-12-16 returned
// pixel-exact canvases for 864x1536 / 1536x864 / 1152x1536 / 1536x1152 /
// 1536x656 / 1536x1536 on elysium (2.6-flare) and ddtnew (gpt-image-2);
// 4:5/5:4 came back resampled but ratio-true. Aspects beyond 1:3..3:1 stay on
// the static slot — upstream clamps those extremes into shapeless buckets.
const ARBITRARY_IMAGE_MODEL = /(^|\/)gpt-image-[2-9]/i;
// Ultra aspects sit outside 1:3..3:1 — the static portrait/landscape slot
// beats sending nothing (the shared ASPECT_SIZES has no keys for them).
const ULTRA_STATIC_SLOT = { '1:4': '1024x1536', '1:8': '1024x1536', '4:1': '1536x1024', '8:1': '1536x1024' };

// Resolution tier («Размер» preset) for gateways without a manifest: scale the
// arithmetic long side instead of dropping the tier silently (handoff §5.1 —
// "16:9+4K" on elysium/DDT must not stay 1K-class). The canvas box is
// ≤3840×2160 (OpenAI reference, 2026-12), so the 4K long side is width-limited
// in landscape and height-limited (2160) in portrait. 512 is expressible too
// (live elysium probe 2026-12-17: 512x512 and 512x288 canvases returned
// verbatim); 8K and unknown tiers are not expressible without a manifest →
// 1K-class canvas + paramWarning.
const TIER_LONG_SIDE = new Map([['512', 512], ['1K', 1536], ['2K', 2048], ['4K', 3840]]);
const TIER_BOX_MAX_HEIGHT = 2160;

function requestedTier(request) {
  const tier = typeof request?.imageSize === 'string' ? request.imageSize.trim().toUpperCase() : '';
  return TIER_LONG_SIDE.has(tier) ? tier : null;
}

/** Whether the tier can reach the wire for this model without a manifest. */
function tierExpressible(route, tier) {
  const upper = String(tier || '').trim().toUpperCase();
  if (!upper || upper === '1K') return true;
  return ARBITRARY_IMAGE_MODEL.test(String(route?.modelId || '')) && TIER_LONG_SIDE.has(upper);
}

function exactWxHSize(aspect, tier = null) {
  const match = /^(\d{1,4}):(\d{1,4})$/.exec(String(aspect || '').trim());
  if (!match) return null;
  const ratio = Number(match[1]) / Number(match[2]);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 3 || ratio < 1 / 3) return null;
  const quantize = value => Math.round(value / 16) * 16;
  // 1K (and no tier) keeps the shipped square baseline 1024x1024; higher
  // tiers scale it, clamped by the canvas box (2160 = 135×16).
  if (ratio === 1) {
    if (!tier || tier === '1K') return '1024x1024';
    const side = quantize(Math.min(TIER_LONG_SIDE.get(tier), TIER_BOX_MAX_HEIGHT));
    return `${side}x${side}`;
  }
  const longSide = tier ? TIER_LONG_SIDE.get(tier) : 1536;
  if (ratio > 1) {
    let width = longSide;
    let height = quantize(longSide / ratio);
    if (height > TIER_BOX_MAX_HEIGHT) {
      height = TIER_BOX_MAX_HEIGHT;
      width = quantize(TIER_BOX_MAX_HEIGHT * ratio);
    }
    return `${width}x${height}`;
  }
  const height = Math.min(longSide, TIER_BOX_MAX_HEIGHT);
  return `${quantize(height * ratio)}x${height}`;
}

/**
 * The `quality` value that goes on the wire, or undefined to omit the
 * parameter. Unknown values are omitted, never guessed; paramWarnings reports
 * them to the user.
 *
 * @param {{modelId?: string}} route
 * @param {unknown} quality
 * @returns {string|undefined}
 */
function wireQuality(route, quality) {
  if (typeof quality !== 'string' || !quality) return undefined;
  if (!isDalleModel(route)) {
    // 'auto' is deliberately omitted (resolveWireQuality): it IS the provider
    // default, and gateways exist that reject the explicit value outright
    // (apihub 400 "quality is not supported", observed 2026-09).
    return resolveWireQuality(route, quality, QUALITY_VALUES);
  }
  if (quality === 'auto') return undefined;
  return DALLE_QUALITY_MAP.get(quality);
}

function generationUrl(endpoint) { return `${resolveEndpoint(DESCRIPTOR, endpoint)}${DESCRIPTOR.endpoint.generationPath}`; }
function editUrl(endpoint) { return `${resolveEndpoint(DESCRIPTOR, endpoint)}${DESCRIPTOR.endpoint.editPath}`; }
function modelsUrl(endpoint) { return `${resolveEndpoint(DESCRIPTOR, endpoint)}${DESCRIPTOR.endpoint.modelsPath}`; }

function sizesForRoute(route, request = null) {
  if (isDalleModel(route)) return ASPECT_SIZES_DALLE;
  if (ARBITRARY_IMAGE_MODEL.test(String(route?.modelId || ''))) {
    const table = new Map();
    const tier = requestedTier(request);
    for (const aspect of VALID_ASPECT_RATIOS) table.set(aspect, exactWxHSize(aspect, tier) ?? ASPECT_SIZES.get(aspect) ?? ULTRA_STATIC_SLOT[aspect]);
    return table;
  }
  return ASPECT_SIZES;
}

/** Manifest-first wire geometry for the requested aspect ratio. */
function wireGeometry(route, request) {
  return resolveWireGeometry({ route, aspectRatio: request?.aspectRatio, fallbackTable: sizesForRoute(route, request) });
}

/**
 * The seed that goes on the wire, or undefined to omit the parameter.
 * OpenAI documents NO seed for /images/generations, so without a manifest
 * declaring 'seed' a requested seed is dropped (paramWarnings reports it)
 * instead of risking a strict-gateway 400. null/absent = random, never sent.
 */
function wireSeed(route, request) {
  const seed = request?.seed;
  if (!Number.isSafeInteger(seed) || seed < 0) return undefined;
  if (isDalleModel(route)) return undefined;
  // OpenAI documents NO seed for /images/generations: seed rides only when a
  // manifest explicitly declares it (NanoGpt banana-2.1/3 do). No manifest or
  // one without 'seed' → drop, paramWarnings reports it.
  const declared = route?.capabilities?.supportedParameters;
  if (!Array.isArray(declared) || !declared.includes('seed')) return undefined;
  return seed;
}

// Resolution tier («Размер» preset: 512/1K/2K/4K/8K) travels only when the
// manifest says the model speaks tiers — NanoGpt publishes `resolutions`
// ([1k,2k,4k]) and accepts a `resolution` request field (probe 2026-12-16:
// nano-banana-3 16:9 + resolution 2K → 2720x1530). Gateways without a
// vocabulary keep the old silent behavior; a tier the manifest declares for
// the family but not for this model is dropped with a warning.
function resolutionTier(route, request) {
  const tier = typeof request?.imageSize === 'string' ? request.imageSize.trim() : '';
  if (!tier) return undefined;
  const capabilities = route?.capabilities || {};
  const params = Array.isArray(capabilities.supportedParameters) ? capabilities.supportedParameters : [];
  const declared = Array.isArray(capabilities.imageSizes) ? capabilities.imageSizes.map(value => String(value).toLowerCase()) : null;
  const speaks = params.includes('resolution') || params.includes('resolutions')
    || (declared && declared.some(value => /^\d+(\.\d+)?k$/.test(value)));
  if (!speaks) return undefined;
  const lower = tier.toLowerCase();
  return declared && !declared.includes(lower) ? undefined : lower;
}

function manifestSpeaksResolution(route) {
  const capabilities = route?.capabilities || {};
  const params = Array.isArray(capabilities.supportedParameters) ? capabilities.supportedParameters : [];
  const declared = Array.isArray(capabilities.imageSizes) ? capabilities.imageSizes : [];
  return params.includes('resolution') || params.includes('resolutions')
    || declared.some(value => /^\d+(\.\d+)?k$/i.test(String(value)));
}

/** Whether the route carries ANY geometry manifest (capable of governing tiers). */
function hasGeometryManifest(route) {
  const capabilities = route?.capabilities || {};
  return (Array.isArray(capabilities.supportedParameters) && capabilities.supportedParameters.length > 0)
    || (Array.isArray(capabilities.imageSizes) && capabilities.imageSizes.length > 0);
}

/**
 * Megapixels the manifest-less tier arithmetic promises (null otherwise).
 * image-api.js feeds it into resolutionShortfall so a 4K portrait
 * (1216x2160 = 2.63 МП, below the legacy static 6.0 МП bar) is judged against
 * what the arithmetic actually sent instead of a landscape-shaped prior.
 */
function expectedCanvasFor(route, request) {
  if (!ARBITRARY_IMAGE_MODEL.test(String(route?.modelId || ''))) return null;
  if (manifestSpeaksResolution(route)) return null;
  const geometry = wireGeometry(route, request);
  if (geometry.param !== 'size') return null;
  const [width, height] = String(geometry.value || '').split('x').map(Number);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

function expectedMegapixelsFor(route, request) {
  const canvas = expectedCanvasFor(route, request);
  return canvas ? (canvas.width * canvas.height) / 1_000_000 : null;
}

function generationBody(route, request, geometry = wireGeometry(route, request), extraBody = null) {
  const size = geometry.param === 'size' ? geometry.value : undefined;
  const aspectRatio = geometry.param === 'aspect_ratio' ? geometry.value : undefined;
  const quality = wireQuality(route, request?.quality);
  const resolution = resolutionTier(route, request);
  const seed = wireSeed(route, request);
  // output_format is intentionally omitted: gpt-image-1 defaults to PNG on
  // OpenAI, and other providers (Imagen proxies, etc.) may reject or ignore
  // the parameter. The response-side parser sniffs the actual format from
  // magic bytes, so whatever the provider returns is handled correctly.
  // response_format is deliberately NOT sent. It is a DALL-E compatibility
  // parameter that GPT Image models reject outright ("Unknown parameter:
  // 'response_format'" on strict gateways). GPT Image always
  // returns base64 anyway, and `parse` below accepts both b64_json and url, so
  // omitting it is strictly safer across providers.
  return mergeWhitelistedExtraBody({
    model: route.modelId,
    prompt: String(request?.prompt || ''),
    n: 1,
    ...(size ? { size } : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(quality ? { quality } : {}),
    ...(seed !== undefined ? { seed } : {}),
  }, extraBody, EXTRA_BODY_KEYS);
}

// input_fidelity rides every gpt-image-N edit. History: a 2026-08-06 probe
// saw one gateway reject `gpt-image-2` with HTTP 400 "does not support the
// 'input_fidelity' parameter", so the match was pinned to gpt-image-1 — which
// was retired 2026-10-23, leaving edits without fidelity control entirely.
// Live re-test 2026-12-17 (elysium 2.6-flare AND ddtnew gpt-image-2, the same
// model/gateway pair that rejected it): both accept input_fidelity=high with
// HTTP 200 — the docs were right, the observation is stale. Aggregator
// namespace prefixes ("openai/gpt-image-2.5-sunburst") still match; dall-e
// does not.
//
// NOTE: this pattern gates input_fidelity ONLY. It must never decide the wire
// protocol - see `editProtocol` below for why.
const GPT_IMAGE_MODEL = /(^|\/)gpt-image-\d/i;

/**
 * Choose the /images/edits dialect.
 *
 * A model ID does not describe a wire protocol. The same `gpt-image-2` wants
 * JSON on one gateway and multipart on another, so inferring the dialect from
 * the model name is guaranteed to be wrong for some provider. The dialect is a
 * property of the CONNECTION and must be stated explicitly.
 *
 * `multipart` is the baseline because it is what the OpenAI Images API has
 * always accepted and what actually returned HTTP 200 on the providers we have
 * observed. `json` is opt-in per connection (`editProtocol: 'json'`), which is
 * also the only dialect able to traverse the JSON-only ST /proxy/.
 *
 * @param {{ editProtocol?: string }} connection
 * @returns {'multipart'|'json'}
 */
function editProtocol(connection) {
  return connection?.editProtocol === 'json' ? 'json' : 'multipart';
}

// Multipart filenames must carry an extension consistent with the declared
// MIME: relay upstreams derive the expected file type from the filename, and a
// bare "image" name fails validation with "Image edit file content does not
// match its declared MIME type" even for perfectly valid bytes (observed
// 2026-09-09: same jpeg bytes → 400 as "image", 200 as "ref.jpg").
const FILE_EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

function formData(route, request, references) {
  const form = new FormData();
  form.append('model', route.modelId);
  form.append('prompt', String(request?.prompt || ''));
  form.append('n', '1');
  // No response_format: GPT Image rejects it (see generationBody).
  // Edits stay on the `size` parameter only: `aspect_ratio` is verified for
  // the generations path (NanoGpt 2026-09), unverified for /images/edits, and
  // strict gateways reject unknown members on edits — so the geometry reaches
  // the wire as a size whenever the model speaks one.
  const geometry = wireGeometry(route, request);
  if (geometry.param === 'size') form.append('size', geometry.value);
  const quality = wireQuality(route, request?.quality);
  if (quality) form.append('quality', quality);
  if (GPT_IMAGE_MODEL.test(String(route.modelId || ''))) form.append('input_fidelity', 'high');
  references.forEach((reference, index) => form.append('image', new Blob([Uint8Array.from(atob(reference.data), c => c.charCodeAt(0))], { type: reference.mimeType }), `image_${index + 1}.${FILE_EXT_BY_MIME[reference.mimeType] || 'bin'}`));
  return form;
}

// JSON edit body for the OpenAI /v1/images/edits application/json variant.
// References are passed as images[].image_url data URLs, which the OpenAI spec
// explicitly accepts. Unlike multipart, this JSON body can traverse the ST CORS
// proxy, so it is the dialect to pick for providers that send no CORS headers.
// Selected per connection via `editProtocol: 'json'`.
function editJsonBody(route, request, references) {
  const geometry = wireGeometry(route, request);
  const quality = wireQuality(route, request?.quality);
  const body = {
    model: route.modelId,
    prompt: String(request?.prompt || ''),
    n: 1,
    images: references.map(ref => ({ image_url: ref.dataUrl })),
  };
  if (geometry.param === 'size') body.size = geometry.value;
  if (quality) body.quality = quality;
  if (GPT_IMAGE_MODEL.test(String(route.modelId || ''))) body.input_fidelity = 'high';
  return body;
}

function parse(payload) {
  const first = Array.isArray(payload?.data) ? payload.data[0] : null;
  // Use the provider's declared content_type when present (some proxies add
  // it); otherwise let imageResultFromValue sniff the format from magic bytes.
  if (typeof first?.b64_json === 'string' && first.b64_json) return imageResultFromValue(first.b64_json, first?.content_type ?? first?.mime_type ?? null);
  if (typeof first?.url === 'string' && first.url) return imageResultFromValue(first.url);
  throw providerError('UPSTREAM_RESPONSE_INVALID', 'OpenAI Images returned a successful response without an image.');
}

/**
 * Dispatch a JSON /v1/images/edits edit. Used both for the explicit
 * `editProtocol:'json'` connection and for the multipart→JSON proxy fallback
 * (when a multipart edit dies on the browser preflight and the connection
 * opted into the ST CORS proxy). The only difference between the two paths is
 * `proxyFirst`: a fallback retry must go through /proxy/ immediately — there
 * is no point re-trying the direct delivery that just failed — while an
 * explicit JSON edit keeps the user-chosen initial delivery.
 *
 * @param {object} args
 * @param {boolean} [args.proxyFirst=false] — force `initialDelivery:'proxy'`
 *   on the retried route so the paid POST cannot reach the provider directly.
 */
function sendJsonEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic, proxyFirst = false }) {
  // Stamp the wire dialect so the capability observer reports what actually
  // went out (also covers the multipart→JSON proxy fallback, which re-stamps
  // delivery to 'proxy' in the caller).
  if (request && typeof request === 'object') request.editDialect = 'json';
  const payload = editJsonBody(route, request, references);
  assertEncodedReferenceCount(references.length, payload.images.length, 'openai-images');
  const proxyRoute = proxyFirst
    ? {
        ...route,
        transport: { ...route.transport, initialDelivery: 'proxy' },
      }
    : route;
  return transport.requestJson(
    editUrl(endpoint),
    diagnosticRequestOptions(
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal },
      diagnostic,
      { bodyKind: 'json', ...(proxyFirst ? { attempt: 'proxy-fallback' } : {}), wireFields: ['model', 'prompt', 'n', 'images', ...(payload.size ? ['size'] : []), ...(payload.quality ? ['quality'] : []), ...(payload.input_fidelity ? ['input_fidelity'] : [])] },
    ),
    proxyRoute,
    connection.timeoutMs,
  );
}

/**
 * Whether a failed multipart edit may be retried as JSON through the ST CORS
 * proxy. This must stay strictly limited to a provably pre-flight failure:
 * `MULTIPART_CORS_REQUIRED` is raised only when the direct multipart POST never
 * reached the provider (the Authorization header forces a CORS preflight; on a
 * failed preflight the browser does not send the body, so nothing was billed).
 * Any HTTP response — even a 5xx — proves the POST arrived and may have been
 * paid for, and an abort/timeout means the outcome is unknown, so neither may
 * ever trigger a second attempt. The connection must have opted into the proxy
 * (useCorsProxy), because the JSON retry is only useful if it can actually
 * traverse the JSON-only ST /proxy/.
 */
function shouldFallbackToProxyJson(error, connection) {
  return error?.code === 'MULTIPART_CORS_REQUIRED' && connection?.useCorsProxy === true;
}

// ── Edit dialect chain (2026-09-28) ─────────────────────────────────────────
//
// References on openai-images travel over /v1/images/edits, and multipart —
// the classic dialect — is the one wire shape the ST /proxy/ cannot carry.
// Under the 'auto' delivery policy the adapter walks three dialects and
// remembers the winner per connection (editDialectEvidence, 30-min window):
//   1. multipart /edits directly (OpenAI classic);
//   2. JSON /edits through /proxy/ — for gateways implementing the
//      application/json variant;
//   3. /generations + image[] (img2img) through /proxy/ — pure JSON, observed
//      working on apihub.agnes-ai.com (i2i tasks, 2026-09-28) for gateways
//      whose /edits is multipart-only server-side.
// Safety of each hop: 1→2 fires only on a preflight-proven unsent request
// (OPTIONS oracle); 2→3 fires only after an HTTP response proved the gateway
// REJECTED the JSON dialect rather than rendering it (auth/quota statuses are
// not dialect facts and never fall through). A proxied 400 is status-ambiguous
// — ST /proxy/ remaps upstream 401/403 to 400 (see capability-observer), so a
// broken key arrives indistinguishable from a dialect rejection — so it first
// passes a free GET /models auth check (proxiedAuthBroken): a failing probe
// proves auth and stops the chain, a passing probe proves the dialect was
// really rejected. Explicit orders are never second-guessed: a pinned
// editProtocol or an explicit delivery keeps the shipped single-dialect behavior.

/**
 * Only a client-class rejection (4xx, minus auth/quota statuses) proves the
 * gateway refused the JSON dialect itself. A 5xx means the gateway or its
 * upstream broke after possibly accepting the request — the outcome is
 * ambiguous and the paid img2img leg must not fire on top of it.
 */
function isDialectCandidate(error) {
  const status = error?.httpStatus;
  if (!Number.isSafeInteger(status)) return false;
  if (status < 400 || status > 499) return false;
  return !(status === 401 || status === 402 || status === 403 || status === 429);
}

function editsExhaustedError(jsonError, imgError) {
  const describe = (e) => Number.isSafeInteger(e?.httpStatus)
    ? `HTTP ${e.httpStatus}${e?.message ? ` — ${String(e.message).slice(0, 180)}` : ''}`
    : String(e?.message || e).slice(0, 180);
  return providerError(
    'EDITS_DIALECT_EXHAUSTED',
    'Референсы на этом шлюзе недоступны из браузера: multipart-редактирование блокирует CORS, ' +
    `JSON-диалект отвергнут (${describe(jsonError)}), img2img через generations отвергнут (${describe(imgError)}). ` +
    'Варианты: сгенерировать без референсов, включить CORS у провайдера или использовать шлюз, ' +
    'принимающий JSON/img2img-редактирование.',
  );
}

/**
 * img2img dialect: /v1/images/generations with the references as a JSON
 * `image` array of data URLs. Not an OpenAI-standard member — it is the
 * extension observed on apihub.agnes-ai.com (2026-09-28, i2i tasks) — so it
 * only ever fires as the last rung of the auto chain, never as a first
 * attempt.
 */
function generationsImageBody(route, request, references, extraBody = null) {
  const body = generationBody(route, request, wireGeometry(route, request), extraBody);
  body.image = references.map(ref => ref.dataUrl);
  return body;
}

function sendGenerationsImageEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic }) {
  if (request && typeof request === 'object') {
    request.editDialect = 'img2img';
    request.delivery = 'proxy';
  }
  const geometry = wireGeometry(route, request);
  const quality = wireQuality(route, request?.quality);
  const payload = generationsImageBody(route, request, references, connection?.extraBody);
  const proxyRoute = {
    ...route,
    transport: { ...route.transport, initialDelivery: 'proxy' },
  };
  return transport.requestJson(
    generationUrl(endpoint),
    diagnosticRequestOptions(
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal },
      diagnostic,
      { bodyKind: 'json', attempt: 'img2img-fallback', wireFields: ['model', 'prompt', 'n', 'image', ...(payload.size ? ['size'] : []), ...(payload.quality ? ['quality'] : [])] },
    ),
    proxyRoute,
    connection.timeoutMs,
  );
}

function ambiguousMultipartEditError() {
  return providerError(
    'IMAGE_DELIVERY_AMBIGUOUS',
    'Прямой multipart-запрос редактирования не получил ответа (CORS или обрыв связи), и его исход неизвестен — ' +
    'возможно, запрос уже обработан и будет оплачен, поэтому автоматически он не повторяется. ' +
    'Повторите генерацию или выберите «Редактирование: JSON» на карточке подключения.',
  );
}

/**
 * Run one openai-images edit with references through the dialect chain.
 * Returns the parsed provider payload; throws when every allowed dialect is
 * exhausted (EDITS_DIALECT_EXHAUSTED) or on the first non-dialect error.
 */
async function dispatchEditWithDialectChain({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic }) {
  const auto = route?.transport?.deliveryPolicy === 'auto';
  const note = (dialect, ok, rejectKind = null) => {
    if (!diagnostic?.connId) return;
    noteEditDialectOutcome({ connId: diagnostic.connId, endpoint, dialect, ok, rejectKind }).catch(() => {});
  };
  // seedDroppedOnEdit: the two /images/edits legs (multipart, JSON) carry no
  // seed; the img2img generations leg does (generationBody builds it).
  const readParsed = async (response, { seedDroppedOnEdit = true } = {}) => {
    const expectedCanvas = expectedCanvasFor(route, request);
    const expectedMegapixels = expectedCanvas ? (expectedCanvas.width * expectedCanvas.height) / 1_000_000 : null;
    return {
      ...parse(await readJsonResponse(response, 'OpenAI Images', authProfileFor(route?.generationContract))),
      warnings: paramWarnings(route, request, diagnostic, { seedDroppedOnEdit }),
      ...(expectedMegapixels ? { expectedMegapixels } : {}),
      ...(expectedCanvas ? { expectedCanvas } : {}),
    };
  };
  // Free key check: GET /models through the same proxy delivery. Needed only
  // for a 400 on the proxied leg: direct 401/403 are filtered by
  // isDialectCandidate, while a 400 under the proxy is either an honest
  // dialect rejection or a remapped auth error. A broken key fails the probe
  // too → the paid img2img leg is skipped and the original error surfaces. A
  // live key gets the catalog → the 400 was a dialect rejection → the chain
  // proceeds. A network failure of the probe leaves the outcome undecided —
  // do not interfere (behavior unchanged).
  const proxiedAuthBroken = async () => {
    try {
      const proxyRoute = { ...route, transport: { ...route.transport, initialDelivery: 'proxy' } };
      const response = await transport.requestJson(
        modelsUrl(endpoint),
        diagnosticRequestOptions({ method: 'GET', headers, signal }, diagnostic, { bodyKind: 'json' }),
        proxyRoute,
        connection.timeoutMs,
      );
      return response.ok === false && [400, 401, 402, 403, 429].includes(response.status);
    } catch {
      return false;
    }
  };
  const runJsonLeg = async () => {
    const parsed = await readParsed(await sendJsonEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic, proxyFirst: true }));
    note('json', true);
    return parsed;
  };
  const runImg2imgLeg = async previousError => {
    try {
      const parsed = await readParsed(
        await sendGenerationsImageEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic }),
        { seedDroppedOnEdit: false });
      note('img2img', true);
      return parsed;
    } catch (imgError) {
      // Wrap only an HTTP rejection (dialect refused). A network failure or a
      // "200 without an image" is an honest img2img error, not "dialects
      // exhausted".
      if (!Number.isSafeInteger(imgError?.httpStatus)) throw imgError;
      throw editsExhaustedError(previousError, imgError);
    }
  };

  // Explicit JSON pin — shipped behavior, no chain.
  if (editProtocol(connection) === 'json') {
    return await readParsed(await sendJsonEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic }));
  }

  const hint = auto ? editDialectHintFor(connection) : null;
  // Experience: img2img is accepted — go straight to it, without revisiting dead dialects.
  if (hint === 'img2img-proxy') {
    return await readParsed(
      await sendGenerationsImageEdit({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic }),
      { seedDroppedOnEdit: false })
      .then(parsed => { note('img2img', true); return parsed; });
  }
  // Experience: JSON is accepted — go straight to JSON proxy-first; rejected → img2img.
  if (hint === 'json-proxy') {
    try {
      return await runJsonLeg();
    } catch (jsonError) {
      if (!isDialectCandidate(jsonError)) throw jsonError;
      if (jsonError.httpStatus === 400 && await proxiedAuthBroken()) throw jsonError;
      return await runImg2imgLeg(jsonError);
    }
  }

  // (1) multipart directly — the OpenAI classic.
  if (request && typeof request === 'object') request.editDialect = 'multipart';
  const form = formData(route, request, references);
  const encodedReferences = typeof form.getAll === 'function' ? form.getAll('image').length : references.length;
  assertEncodedReferenceCount(references.length, encodedReferences, 'openai-multipart-images');
  let multipartResponse;
  try {
    multipartResponse = await transport.requestMultipart(editUrl(endpoint), diagnosticRequestOptions({ method: 'POST', headers, body: form, signal }, diagnostic, { bodyKind: 'multipart', wireFields: ['model', 'prompt', 'n', 'image', ...(form.get('size') ? ['size'] : []), ...(form.get('quality') ? ['quality'] : []), ...(form.get('input_fidelity') ? ['input_fidelity'] : [])] }), route, connection.timeoutMs);
  } catch (error) {
    // Shipped path: explicit proxy consent → JSON proxy-first. Since
    // 2026-09-28 through the same oracle as the auto chain: one standard of
    // proof for "multipart never left" instead of the historical assumption.
    if (shouldFallbackToProxyJson(error, connection)) {
      const verdict = await probePreflightDelivery(editUrl(endpoint), signal, connection.timeoutMs ?? 120000);
      if (verdict !== 'dead' || isCorsProxyAvailable() === false) throw ambiguousMultipartEditError();
      if (request && typeof request === 'object') request.delivery = 'proxy';
      trace('openai-images: multipart blocked by preflight, retrying as JSON via proxy', {
        rid: String(request?.requestId || '').slice(0, 8),
        model: route.modelId,
        op: 'edit-json-fallback',
        refs: (request?.references || []).map(summarizeReference),
      });
      return await runJsonLeg();
    }
    if (error?.code !== 'MULTIPART_CORS_REQUIRED') throw error;
    if (!auto) {
      // Explicit-direct without proxy consent: a bare TypeError does not prove
      // "the body never left" — a mid-flight drop looks identical, and the
      // same multipart route can succeed on the next attempt. Run the same
      // free OPTIONS oracle the consent path uses before blaming the
      // provider's CORS: a live preflight means the POST may have reached
      // the provider and been billed, so the outcome is ambiguous, not a
      // config directive.
      const verdict = await probePreflightDelivery(editUrl(endpoint), signal, connection.timeoutMs ?? 120000);
      if (verdict !== 'dead') throw ambiguousMultipartEditError();
      throw error;
    }
    // auto: prove "the request never left" before switching dialects.
    const verdict = await probePreflightDelivery(editUrl(endpoint), signal, connection.timeoutMs ?? 120000);
    if (verdict === 'alive') {
      // Preflight alive: the POST may have reached the provider and rendered — outcome unknown.
      throw ambiguousMultipartEditError();
    }
    if (verdict !== 'dead' || isCorsProxyAvailable() === false) throw error;
    note('multipart', false, 'preflight');
    // (2) JSON /edits through the proxy.
    try {
      return await runJsonLeg();
    } catch (jsonError) {
      if (!isDialectCandidate(jsonError)) throw jsonError;
      // A 400 under the proxy may be a remapped auth error: a cheap key check
      // before spending the img2img leg.
      if (jsonError.httpStatus === 400 && await proxiedAuthBroken()) throw jsonError;
      // (3) generations + image through the proxy.
      return await runImg2imgLeg(jsonError);
    }
  }
  note('multipart', true);
  return await readParsed(multipartResponse);
}

/**
 * Warnings for parameters this API cannot carry: an aspect ratio the manifest
 * and the static table both refuse, or a quality value the model does not
 * know, is dropped from the body today — surface that as a warning instead of
 * letting the user's selection silently vanish. 'auto' is not a dropped
 * value: it resolves to "omit the parameter", which the provider then fills
 * with its own default, so it never warns.
 */
function paramWarnings(route, request, diagnostic = null, { seedDroppedOnEdit = false } = {}) {
  const warnings = [];
  if (request?.aspectRatio && wireGeometry(route, request).param === null) {
    warnings.push({ feature: 'Стороны', details: `соотношение ${request.aspectRatio} не поддерживается ни манифестом модели, ни таблицей шлюза — геометрия не передана, размер выберет провайдер` });
  }
  // The dropdown filters ultra aspects out for gpt-image, but paths the filter
  // cannot see (bridge calls, manual model ids, unknown families) still reach
  // the static ultra slot — say so BEFORE the paid POST, not in the post-check.
  const geometry = request?.aspectRatio ? wireGeometry(route, request) : null;
  if (geometry && geometry.param === 'size' && geometry.source === 'static-table'
    && ARBITRARY_IMAGE_MODEL.test(String(route?.modelId || ''))
    && exactWxHSize(request.aspectRatio) === null) {
    warnings.push({ feature: 'Стороны', details: `аспект ${request.aspectRatio} для gpt-image недоступен (лимит пропорций 1:3…3:1) — будет ближайший статичный слот ${geometry.value}` });
  }
  if (request?.imageSize && resolutionTier(route, request) === undefined && manifestSpeaksResolution(route)) {
    warnings.push({ feature: 'Размер', details: `размер ${request.imageSize} не поддерживается этой моделью — параметр опущен.` });
  }
  if (request?.imageSize && !manifestSpeaksResolution(route) && !hasGeometryManifest(route) && !tierExpressible(route, request.imageSize)) {
    warnings.push({ feature: 'Размер', details: `тир ${request.imageSize} без манифеста не выражается (арифметика поддерживает 1K/2K/4K) — геометрия осталась в классе 1K` });
  }
  if (request?.quality && request.quality !== 'auto' && wireQuality(route, request.quality) === undefined) {
    warnings.push({ feature: 'Quality', details: `значение «${request.quality}» не поддерживается этой моделью — параметр опущен` });
  }
  // A requested seed the adapter will not send: say so BEFORE the paid POST.
  // Only fires for a valid seed (null = random, never warns).
  // Gateway memory: this connection already silently downgraded exactly this
  // canvas — say so BEFORE the user pays again (the post-check shortfall still
  // fires as the factual verdict).
  const canvas = expectedCanvasFor(route, request);
  const hint = canvas && canvasDowngradeHint(diagnostic?.connId, canvas);
  if (hint) {
    warnings.push({ feature: 'Размер', details: `канвас ${canvas.width}×${canvas.height} на этом шлюзе уже откатывался (~${hint.actualMegapixels.toFixed(2)} МП вместо ожидаемых ${hint.expectedMegapixels.toFixed(2)}) — повторите с другим тиром/аспектом или примите результат` });
  }
  // Edits with references: the multipart and JSON /images/edits legs carry no
  // seed (unverified on that endpoint — strict gateways reject unknown members
  // on edits), so a seed the manifest accepts on generations is dropped here.
  if (seedDroppedOnEdit && request?.seed != null && wireSeed(route, request) !== undefined) {
    warnings.push({ feature: 'Seed', details: `seed ${request.seed} не передаётся при редактировании с референсами — параметр не подтверждён для /images/edits, сид будет случайным` });
  }
  if (request?.seed != null && wireSeed(route, request) === undefined) {
    const reason = isDalleModel(route)
      ? 'у dall-e нет параметра seed'
      : 'модель не объявляет seed в манифесте (OpenAI API не документирует seed для /images/generations)';
    warnings.push({ feature: 'Seed', details: `seed ${request.seed} не передаётся: ${reason} — сид будет случайным` });
  }
  return warnings;
}

export async function generateOpenAIImage(input) {
  const { endpoint, apiKey, route, request, transport, signal, connection = {}, diagnostic = null, parsedReferences } = requireInvocation(input);
  const references = parsedReferences ?? referencesFor(request);
  if (references.length && route?.capabilities?.references === 'unsupported') {
    throw providerError('REFERENCES_UNSUPPORTED', 'Selected OpenAI Images route does not support references.');
  }
  const maxReferences = route?.capabilities?.maxReferences;
  if (Number.isSafeInteger(maxReferences) && references.length > maxReferences) {
    throw providerError('TOO_MANY_REFERENCES', 'Too many reference images for the selected OpenAI Images route.');
  }
  // Diagnostic: what physically leaves the browser. The per-ref summary
  // (name/MIME/KB) proves the multipart/JSON body actually carries the images;
  // a bare count cannot distinguish "2 refs sent" from "2 empty blobs sent".
  trace('openai-images: outgoing payload', {
    rid: String(request?.requestId || '').slice(0, 8),
    model: route.modelId,
    op: references.length ? (editProtocol(connection) === 'json' ? 'edit-json' : 'edit-multipart') : 'generate',
    refs: (request?.references || []).map(summarizeReference),
  });
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (references.length) {
    // The edit dialect chain (multipart → JSON → img2img) already returns
    // the parsed payload with warnings.
    return await dispatchEditWithDialectChain({ endpoint, route, request, references, transport, headers, signal, connection, diagnostic });
  }
  const geometry = wireGeometry(route, request);
  const payload = generationBody(route, request, geometry, connection?.extraBody);
  const response = await transport.requestJson(generationUrl(endpoint), diagnosticRequestOptions({ method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal }, diagnostic, { bodyKind: 'json', parameterSource: geometry.source, wireFields: ['model', 'prompt', 'n', ...(payload.size ? ['size'] : []), ...(payload.aspect_ratio ? ['aspect_ratio'] : []), ...(payload.resolution ? ['resolution'] : []), ...(payload.quality ? ['quality'] : []), ...(payload.seed !== undefined ? ['seed'] : [])] }), route, connection.timeoutMs);
  const expectedCanvas = expectedCanvasFor(route, request);
  const expectedMegapixels = expectedCanvas ? (expectedCanvas.width * expectedCanvas.height) / 1_000_000 : null;
  return {
    ...parse(await readJsonResponse(response, 'OpenAI Images', authProfileFor(route?.generationContract))),
    warnings: paramWarnings(route, request, diagnostic),
    ...(expectedMegapixels ? { expectedMegapixels } : {}),
    ...(expectedCanvas ? { expectedCanvas } : {}),
  };
}

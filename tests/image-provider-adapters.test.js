// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from './_helpers.js';

import { invokeImageProvider } from '../src/image-provider-registry.js';
import { VALID_PARAMS, MODEL_FAMILIES } from '../src/dispatch-plan.js';

const PNG = 'data:image/png;base64,cG5n';
const JPEG = 'data:image/jpeg;base64,anBlZw==';

function route(generationContract, modelId, extra = {}) {
  return {
    contractVersion: 1,
    generationContract,
    modelId,
    transport: { bodyKind: 'json', proxyEligible: true, directCors: 'preferred' },
    ...extra,
  };
}

function makeTransport(response) {
  const calls = [];
  return {
    calls,
    requestJson: async (url, options, savedRoute, timeoutMs) => {
      calls.push({ kind: 'json', url, options, route: savedRoute, timeoutMs });
      return response;
    },
    requestMultipart: async (url, options, savedRoute, timeoutMs) => {
      calls.push({ kind: 'multipart', url, options, route: savedRoute, timeoutMs });
      return response;
    },
    downloadResult: async (url, options) => {
      calls.push({ kind: 'download', url, options });
      return response;
    },
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
}

test('openai-images sends JSON generations and normalizes URL results', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/result.png' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-1'),
    request: { prompt: 'A lighthouse', aspectRatio: '16:9', imageSize: '1K', quality: 'high', references: [] }, transport,
  });

  assert.deepEqual(result, { kind: 'url', value: 'https://cdn.example/result.png', mimeType: null, warnings: [] });
  assert.equal(transport.calls[0].kind, 'json');
  assert.equal(transport.calls[0].url, 'https://api.example/v1/images/generations');
  // No response_format: it is a DALL-E compatibility parameter that GPT Image
  // models reject outright ("Unknown parameter: 'response_format'"), and
  // sending it broke a provider that had previously returned HTTP 200.
  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'gpt-image-1', prompt: 'A lighthouse', n: 1, size: '1536x1024', quality: 'high',
  });
  assert.equal(transport.calls[0].options.headers.Authorization, 'Bearer secret');
  assert.equal(transport.calls[0].timeoutMs, 4100);
});

// ── Resolution tier arithmetic on manifest-less GPT gateways (handoff §5.1) ──
// Manifest-less gpt-image-2+: the tier scales the ÷16 arithmetic long side
// (1K→1536, 2K→2048, 4K→the ≤3840×2160 box, 512→512 — live-proven); 8K is not expressible
// without a manifest — the canvas stays 1K-class with a pre-send warning.

test('openai-images scales the manifest-less gpt-image-2 canvas by the resolution tier', async () => {
  const gen = request => {
    const transport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/r.png' }] }));
    const promise = invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
      route: route('openai-images', 'gpt-image-2'),
      request: { prompt: 'x', quality: 'auto', references: [], ...request }, transport,
    });
    return { transport, promise };
  };
  // [aspect, tier] → ожидаемый ÷16-канвас (бокс ≤3840×2160) и его МП.
  const cases = [
    [{ aspectRatio: '16:9', imageSize: '1K' }, '1536x864', 1.327104],
    [{ aspectRatio: '16:9', imageSize: '2K' }, '2048x1152', 2.359296],
    [{ aspectRatio: '16:9', imageSize: '4K' }, '3840x2160', 8.2944],
    [{ aspectRatio: '9:16', imageSize: '2K' }, '1152x2048', 2.359296],
    [{ aspectRatio: '9:16', imageSize: '4K' }, '1216x2160', 2.62656],
    [{ aspectRatio: '1:1', imageSize: '4K' }, '2160x2160', 4.6656],
    [{ aspectRatio: '1:1', imageSize: '1K' }, '1024x1024', 1.048576],
  ];
  for (const [request, expectedSize, expectedMp] of cases) {
    const { transport, promise } = gen(request);
    const result = await promise;
    const payload = JSON.parse(transport.calls[0].options.body);
    const label = `${request.aspectRatio}@${request.imageSize}`;
    assert.equal(payload.size, expectedSize, label);
    assert.equal(payload.resolution, undefined, `${label}: arithmetic must not send the resolution field`);
    assert.equal(result.expectedMegapixels, expectedMp, label);
    assert.deepEqual(result.warnings, [], label);
  }
  // 8K without a manifest: 1K-class canvas plus a pre-send warning.
  for (const imageSize of ['8K']) {
    const { transport, promise } = gen({ aspectRatio: '16:9', imageSize });
    const result = await promise;
    assert.equal(JSON.parse(transport.calls[0].options.body).size, '1536x864', imageSize);
    assert.ok(result.warnings.some(w => w.feature === 'Размер' && w.details.includes(imageSize)), imageSize);
  }
  // 512 IS expressible: live elysium probe 2026-12-17 accepted 512x512 and
  // 512x288 canvases verbatim — the tier scales the arithmetic like 2K/4K.
  {
    const { transport, promise } = gen({ aspectRatio: '16:9', imageSize: '512' });
    const result = await promise;
    assert.equal(JSON.parse(transport.calls[0].options.body).size, '512x288');
    assert.deepEqual(result.warnings, []);
    assert.equal(result.expectedMegapixels, (512 * 288) / 1_000_000);
  }
  // Non-arbitrary model without a manifest: tier not expressible — static slot plus warning.
  const legacyTransport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/r.png' }] }));
  const legacyResult = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-1.5'),
    request: { prompt: 'x', aspectRatio: '16:9', imageSize: '2K', quality: 'auto', references: [] }, transport: legacyTransport,
  });
  assert.equal(JSON.parse(legacyTransport.calls[0].options.body).size, '1536x1024');
  assert.ok(legacyResult.warnings.some(w => w.feature === 'Размер'));
});

test('openai-images warns pre-send when an ultra aspect lands on the static slot', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/r.png' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-2'),
    request: { prompt: 'x', aspectRatio: '1:8', imageSize: '1K', quality: 'auto', references: [] }, transport,
  });
  assert.equal(JSON.parse(transport.calls[0].options.body).size, '1024x1536');
  const warning = result.warnings.find(w => w.feature === 'Стороны');
  assert.ok(warning, 'pre-send warning missing');
  assert.match(warning.details, /1:3…3:1/);
  assert.match(warning.details, /1024x1536/);
  // A manifest listing the ultra ratio governs the wire — no warning.
  const manifestTransport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/r.png' }] }));
  const manifestResult = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-2', {
      capabilities: { supportedParameters: ['aspect_ratio'], aspectRatios: ['1:1', '16:9', '1:8'] },
    }),
    request: { prompt: 'x', aspectRatio: '1:8', imageSize: '1K', quality: 'auto', references: [] }, transport: manifestTransport,
  });
  assert.equal(JSON.parse(manifestTransport.calls[0].options.body).aspect_ratio, '1:8');
  assert.deepEqual(manifestResult.warnings, []);
});

test('openai-images keeps the manifest in charge: NanoGpt gpt-image tier rides the resolution field', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/r.png' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-2', {
      capabilities: { supportedParameters: ['resolution'], imageSizes: ['1k', '2k', '4k'] },
    }),
    request: { prompt: 'x', aspectRatio: '16:9', imageSize: '2K', quality: 'auto', references: [] }, transport,
  });
  const payload = JSON.parse(transport.calls[0].options.body);
  // The manifest drives the tier field (resolution:'2k'); no WxH list in the
  // manifest — the arithmetic yields a tier-coherent canvas, not a 1K one.
  assert.equal(payload.resolution, '2k');
  assert.equal(payload.size, '2048x1152');
  assert.equal(result.expectedMegapixels, undefined);
  assert.deepEqual(result.warnings, []);
});

test('openai-images merges whitelisted extraBody tuning keys into generations', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ url: 'https://cdn.example/result.png' }] }));
  await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    connection: { timeoutMs: 4100, extraBody: { negative_prompt: 'blurry', seed: 7, steps: 28, guidance_scale: 5, bogus: 'nope', model: 'hijack' } },
    route: route('openai-images', 'nai-v4.5-full-image'),
    request: { prompt: 'A lighthouse', references: [] }, transport,
  });
  const wire = JSON.parse(transport.calls[0].options.body);
  assert.equal(wire.negative_prompt, 'blurry');
  assert.equal(wire.seed, 7);
  assert.equal(wire.steps, 28);
  assert.equal(wire.guidance_scale, 5);
  assert.equal(wire.bogus, undefined);
  assert.equal(wire.model, 'nai-v4.5-full-image');
});

test('openai-images sends edits as JSON with images[].image_url data URLs when the connection opts in', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret',
    connection: { timeoutMs: 4200, editProtocol: 'json' },
    route: route('openai-images', 'gpt-image-1'),
    request: { prompt: 'Edit this', references: [{ dataUrl: PNG }, { dataUrl: JPEG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/png;base64,cmVzdWx0', mimeType: 'image/png', warnings: [] });
  assert.equal(transport.calls[0].kind, 'json');
  assert.equal(transport.calls[0].url, 'https://api.example/v1/images/edits');
  assert.equal(transport.calls[0].options.headers.Authorization, 'Bearer secret');
  assert.equal(transport.calls[0].options.headers['Content-Type'], 'application/json');
  // input_fidelity stays: unlike response_format, it is a documented GPT Image
  // edits parameter, and the model-name check gates only this parameter - never
  // the wire protocol, which comes from connection.editProtocol.
  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'gpt-image-1', prompt: 'Edit this', n: 1,
    images: [{ image_url: PNG }, { image_url: JPEG }],
    input_fidelity: 'high',
  });
  assert.equal(transport.calls[0].timeoutMs, 4200);
});

test('openai-images sends edits as multipart with repeated image fields by default', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret',
    connection: { timeoutMs: 4200 },
    route: route('openai-images', 'dall-e-2'),
    request: { prompt: 'Edit this', references: [{ dataUrl: PNG }, { dataUrl: JPEG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/png;base64,cmVzdWx0', mimeType: 'image/png', warnings: [] });
  assert.equal(transport.calls[0].kind, 'multipart');
  assert.equal(transport.calls[0].url, 'https://api.example/v1/images/edits');
  assert.equal(transport.calls[0].options.headers.Authorization, 'Bearer secret');
  assert.equal(transport.calls[0].options.headers['Content-Type'], undefined);
  assert.equal(transport.calls[0].options.body.getAll('image').length, 2);
  assert.equal(transport.calls[0].timeoutMs, 4200);
});

test('openai-images multipart edit: reference filenames carry a proper extension', async () => {
  // Relay upstreams derive the expected file type from the multipart filename:
  // a bare "image" name fails with "Image edit file content does not match its
  // declared MIME type" even for perfectly valid bytes (one relay,
  // incident 2026-09-09: same jpeg bytes → 400 as "image", 200 as "ref.jpg").
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret',
    connection: { timeoutMs: 4200 },
    route: route('openai-images', 'dall-e-2'),
    request: { prompt: 'Edit this', references: [{ dataUrl: PNG }, { dataUrl: JPEG }] }, transport,
  });
  const files = transport.calls[0].options.body.getAll('image');
  assert.deepEqual(files.map(file => file.name), ['image_1.png', 'image_2.jpg']);
  assert.deepEqual(files.map(file => file.type), ['image/png', 'image/jpeg']);
});

test('openai-images sends input_fidelity on every gpt-image-N edit, never dall-e', async () => {
  // Family-wide since 2026-12-17 (live: elysium 2.6-flare and ddtnew
  // gpt-image-2 — the pair that rejected it in 2026-08 — both accept
  // input_fidelity=high). Aggregator prefixes still match.
  for (const modelId of ['gpt-image-1', 'openai/gpt-image-1', 'gpt-image-2', 'openai/gpt-image-2', 'gpt-image-2-c', 'gpt-image-10']) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'secret', connection: {},
      route: route('openai-images', modelId),
      request: { prompt: 'Edit', references: [{ dataUrl: PNG }] }, transport,
    });
    assert.equal(transport.calls[0].options.body.get('input_fidelity'), 'high', modelId);
  }
  // dall-e has no fidelity knob — the parameter stays off.
  for (const modelId of ['dall-e-3', 'dall-e-2']) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'secret', connection: {},
      route: route('openai-images', modelId),
      request: { prompt: 'Edit', references: [{ dataUrl: PNG }] }, transport,
    });
    assert.equal(transport.calls[0].options.body.get('input_fidelity'), null, modelId);
  }
});

test('openai-images JSON edits omit input_fidelity for non-gpt-image families', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret',
    connection: { editProtocol: 'json' },
    route: route('openai-images', 'dall-e-3'),
    request: { prompt: 'Edit', references: [{ dataUrl: PNG }] }, transport,
  });
  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal('input_fidelity' in body, false);
  assert.equal(body.model, 'dall-e-3');
});

test('openai-images preserves captured no-resubmit metadata for JSON edits', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  const savedRoute = route('openai-images', 'gpt-image-1', {
    noResubmit: true,
    transport: { bodyKind: 'multipart', proxyEligible: false, directCors: 'required', noResubmit: true },
  });

  await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret', route: savedRoute,
    connection: { editProtocol: 'json' },
    request: { prompt: 'Edit this', references: [{ dataUrl: PNG }] }, transport,
  });

  // The connection's editProtocol picks JSON regardless of the route's declared
  // bodyKind; the route metadata (noResubmit, proxyEligible, directCors) is
  // still forwarded to the transport for delivery decisions.
  assert.equal(transport.calls[0].kind, 'json');
  assert.equal(transport.calls[0].route.noResubmit, true);
  assert.equal(transport.calls[0].route.transport.noResubmit, true);
  assert.equal(transport.calls[0].route.transport.proxyEligible, false);
  assert.equal(transport.calls[0].route.transport.directCors, 'required');
});

// ── multipart → JSON proxy fallback ─────────────────────────────────────────
//
// A multipart edit dies on the browser preflight (provider sends no CORS
// headers). When the connection opted into the ST CORS proxy, the adapter
// retries ONCE as JSON through /proxy/. Safe by construction: the multipart
// POST never reached the provider (preflight failure => body never sent =>
// nothing billed), and the retry goes proxy-first with noResubmit.

function multipartCorsError() {
  const error = new Error('Multipart image requests require direct CORS. Enable CORS on the image provider or use a JSON image route.');
  error.code = 'MULTIPART_CORS_REQUIRED';
  return error;
}

// Local variant of makeTransport: requestMultipart throws `multipartError`,
// requestJson resolves with `jsonResponse`. Shared makeTransport stays untouched.
function makeFallbackTransport({ multipartError, jsonResponse }) {
  const calls = [];
  return {
    calls,
    requestJson: async (url, options, savedRoute, timeoutMs) => {
      calls.push({ kind: 'json', url, options, route: savedRoute, timeoutMs });
      return jsonResponse;
    },
    requestMultipart: async (url, options, savedRoute, timeoutMs) => {
      calls.push({ kind: 'multipart', url, options, route: savedRoute, timeoutMs });
      throw multipartError;
    },
    downloadResult: async (url, options) => {
      calls.push({ kind: 'download', url, options });
      return jsonResponse;
    },
  };
}

const REFS = [{ dataUrl: PNG }, { dataUrl: JPEG }];

// OPTIONS-оракул (2026-09-28) ходит в сеть через fetchWithTimeout — в тестах
// префлайт шлюза мёртв, чтобы фолбэк имел право состояться.
function mockDeadPreflight() {
  return mockFetch((_url, options) => {
    if (options?.method === 'OPTIONS') throw new TypeError('Failed to fetch');
    throw new Error(`unexpected direct fetch ${options?.method || 'GET'}`);
  });
}

test('openai-images retries a CORS-blocked multipart edit as JSON through the proxy', async () => {
  const transport = makeFallbackTransport({ multipartError: multipartCorsError(), jsonResponse: jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }) });
  const req = { prompt: 'Edit this', references: REFS };
  const restoreFetch = mockDeadPreflight();
  const result = await invokeImageProvider({
    endpoint: 'https://api.example', apiKey: 'secret',
    connection: { timeoutMs: 4300, useCorsProxy: true },
    route: route('openai-images', 'gpt-image-1'),
    request: req, transport,
  });

  // Two wire attempts: multipart first, then the JSON retry.
  assert.equal(transport.calls.length, 2);
  assert.equal(transport.calls[0].kind, 'multipart');
  assert.equal(transport.calls[1].kind, 'json');
  assert.equal(transport.calls[1].url, 'https://api.example/v1/images/edits');
  assert.equal(transport.calls[1].options.headers.Authorization, 'Bearer secret');
  assert.equal(transport.calls[1].options.headers['Content-Type'], 'application/json');
  // The retry goes through /proxy/ immediately (proxy-first, no direct re-try):
  // exactly one paid attempt total, behind the proven preflight oracle.
  assert.equal(transport.calls[1].route.transport.initialDelivery, 'proxy');
  // Fallback diagnostic marker.
  assert.equal(transport.calls[1].options.__urisDiagnostic.attempt, 'proxy-fallback');
  // Same JSON body as an explicit editProtocol:'json' edit.
  assert.deepEqual(JSON.parse(transport.calls[1].options.body), {
    model: 'gpt-image-1', prompt: 'Edit this', n: 1,
    images: [{ image_url: PNG }, { image_url: JPEG }],
    input_fidelity: 'high',
  });
  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/png;base64,cmVzdWx0', mimeType: 'image/png', warnings: [] });
  // The provider stamps the actual wire dialect and delivery so the capability
  // observer logs the fallback truth (edit-json / proxy), not the plan.
  assert.equal(req.editDialect, 'json');
  assert.equal(req.delivery, 'proxy');
  restoreFetch();
});

test('openai-images never falls back to JSON without the CORS proxy opt-in', async () => {
  const transport = makeFallbackTransport({ multipartError: multipartCorsError(), jsonResponse: jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }) });
  const req = { prompt: 'Edit this', references: REFS };
  // The non-auto path verifies the CORS claim with the free OPTIONS oracle
  // before surfacing it; a dead preflight keeps the historical typed error.
  const restoreFetch = mockDeadPreflight();
  try {
    await assert.rejects(
      invokeImageProvider({
        endpoint: 'https://api.example', apiKey: 'secret',
        connection: { useCorsProxy: false },
        route: route('openai-images', 'gpt-image-1'),
        request: req, transport,
      }),
      error => error?.code === 'MULTIPART_CORS_REQUIRED',
    );
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].kind, 'multipart');
    // The dialect stamp records the attempted multipart; delivery stays untouched
    // (no fallback happened).
    assert.equal(req.editDialect, 'multipart');
    assert.equal(req.delivery, undefined);
  } finally { restoreFetch(); }
});

test('openai-images never falls back after an HTTP response (double-billing guard)', async () => {
  // An upstream 5xx proves the POST arrived and may have been billed — the
  // multipart failure is NOT a preflight rejection, so no JSON retry.
  const upstream = new Error('OpenAI Images returned HTTP 500');
  upstream.code = 'UPSTREAM_HTTP_ERROR';
  upstream.httpStatus = 500;
  const transport = makeFallbackTransport({ multipartError: upstream, jsonResponse: jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }) });
  await assert.rejects(
    invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'secret',
      connection: { useCorsProxy: true },
      route: route('openai-images', 'gpt-image-1'),
      request: { prompt: 'Edit this', references: REFS }, transport,
    }),
    error => error?.code === 'UPSTREAM_HTTP_ERROR',
  );
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].kind, 'multipart');
});

test('openai-images never falls back on user abort', async () => {
  const transport = makeFallbackTransport({ multipartError: new DOMException('Aborted', 'AbortError'), jsonResponse: jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }) });
  await assert.rejects(
    invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'secret',
      connection: { useCorsProxy: true },
      route: route('openai-images', 'gpt-image-1'),
      request: { prompt: 'Edit this', references: REFS }, transport,
    }),
    error => error?.name === 'AbortError',
  );
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].kind, 'multipart');
});

test('openai-images preserves the final upstream 524 after the safe CORS fallback', async () => {
  const upstream = jsonResponse({ error: { message: 'Gateway timeout while contacting the provider' } }, 524);
  const transport = makeFallbackTransport({ multipartError: multipartCorsError(), jsonResponse: upstream });
  const req = { prompt: 'Edit this', references: REFS };
  const restoreFetch = mockDeadPreflight();

  await assert.rejects(
    invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'secret',
      connection: { useCorsProxy: true },
      route: route('openai-images', 'gpt-image-1'),
      request: req, transport,
    }),
    error => error?.code === 'UPSTREAM_HTTP_ERROR'
      && error.httpStatus === 524
      && /HTTP 524/.test(error.message)
      && /Gateway timeout/.test(error.message),
  );
  restoreFetch();
  assert.deepEqual(transport.calls.map(call => call.kind), ['multipart', 'json']);
});

test('openai-images sniffs JPEG MIME from b64_json when no content_type is provided', async () => {
  // Real JPEG SOI+JFIF magic bytes, base64-encoded.
  const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: jpegB64 }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    route: route('openai-images', 'imagen-4.0-generate-001'),
    request: { prompt: 'Photo', references: [] }, transport,
  });
  assert.equal(result.kind, 'dataUrl');
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(result.value, `data:image/jpeg;base64,${jpegB64}`);
});

test('openai-images uses provider-declared content_type when present', async () => {
  // JPEG bytes but provider explicitly declares image/webp -> explicit wins.
  const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: jpegB64, content_type: 'image/webp' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    route: route('openai-images', 'gpt-image-1'),
    request: { prompt: 'Photo', references: [] }, transport,
  });
  assert.equal(result.mimeType, 'image/webp');
  assert.equal(result.value, `data:image/webp;base64,${jpegB64}`);
});

test('gemini-native keeps references ordered and parses inline image data', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/webp', data: 'd2VicA==' } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    connection: { timeoutMs: 4300 },
    // 3.x pro: 2K is a real tier for this model, so the test keeps covering
    // reference ordering and inline parsing without tripping the size guard.
    // (2.5 has no size parameter at all — covered by the guard tests below.)
    route: route('gemini-native', 'gemini-3-pro-image-preview'),
    request: { prompt: 'Combine', aspectRatio: '1:1', imageSize: '2K', references: [{ dataUrl: PNG }, { dataUrl: JPEG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/webp;base64,d2VicA==', mimeType: 'image/webp', warnings: [] });
  assert.equal(transport.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image-preview:generateContent');
  assert.equal(transport.calls[0].options.headers['x-goog-api-key'], 'gem-key');
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).contents[0].parts, [
    { inlineData: { mimeType: 'image/png', data: 'cG5n' } },
    { inlineData: { mimeType: 'image/jpeg', data: 'anBlZw==' } },
    { text: 'Combine' },
  ]);
  assert.equal(transport.calls[0].timeoutMs, 4300);
});

test('gemini-native 200 OK without an image is a parse failure, whatever the shape', async () => {
  // Text-only answer (model talked instead of drawing), safety refusal and a
  // rewriting proxy answering in an OpenAI envelope all surface the same way:
  // the provider must throw UPSTREAM_RESPONSE_INVALID so the capability
  // observer classifies it as a parser gap, not a capability statement.
  const shapes = [
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'I cannot draw that.' }] } }] },
    { promptFeedback: { blockReason: 'IMAGE_SAFETY' }, candidates: [] },
    { data: [{ b64_json: 'cmVzdWx0' }] },
  ];
  for (const payload of shapes) {
    const transport = makeTransport(jsonResponse(payload));
    await assert.rejects(
      invokeImageProvider({
        endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
        connection: {}, route: route('gemini-native', 'gemini-image'),
        request: { prompt: 'Draw', references: [] }, transport,
      }),
      err => err.code === 'UPSTREAM_RESPONSE_INVALID' && /without an image/.test(err.message),
    );
  }
});

test('gemini-interactions: input[] + response_format, refs in order, output_image parsed', async () => {
  const transport = makeTransport(jsonResponse({ id: 'int_1', output_image: { mime_type: 'image/png', data: 'cG5n' } }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    connection: { timeoutMs: 4300 },
    route: route('gemini-interactions', 'gemini-nano-banana-2.1'),
    request: { prompt: 'Combine', aspectRatio: '16:9', imageSize: '2K', references: [{ dataUrl: PNG }, { dataUrl: JPEG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/png;base64,cG5n', mimeType: 'image/png', warnings: [] });
  assert.equal(transport.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(transport.calls[0].options.headers['x-goog-api-key'], 'gem-key');
  // Майская схема 2026: модель в теле, store:false (латентность/приватность),
  // геометрия в response_format — не в generationConfig.
  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'gemini-nano-banana-2.1',
    store: false,
    input: [
      { type: 'image', mime_type: 'image/png', data: 'cG5n' },
      { type: 'image', mime_type: 'image/jpeg', data: 'anBlZw==' },
      { type: 'text', text: 'Combine' },
    ],
    response_format: { type: 'image', aspect_ratio: '16:9', image_size: '2K' },
  });
  assert.equal(transport.calls[0].timeoutMs, 4300);
});

test('gemini-interactions: unsupported size dropped with warning; image found via steps', async () => {
  // 2.1 знает 1K/2K/4K; 512 — эксклюзив 3.1-flash → параметр опускается.
  const transport = makeTransport(jsonResponse({
    id: 'int_2',
    steps: [
      { type: 'thought', summary: [{ type: 'text', text: 'thinking' }] },
      { type: 'model_output', content: [{ type: 'image', mime_type: 'image/jpeg', data: 'anBlZw==' }] },
    ],
  }));
  const result = await invokeImageProvider({
    endpoint: 'https://relay.example', apiKey: 'k',
    route: route('gemini-interactions', 'nano-banana-2.1'),
    request: { prompt: 'Draw', imageSize: '512', references: [] }, transport,
  });

  assert.deepEqual(result, {
    kind: 'dataUrl', value: 'data:image/jpeg;base64,anBlZw==', mimeType: 'image/jpeg',
    warnings: [{ feature: 'Размер', details: 'размер 512 не поддерживается: модель nano-banana-2.1 поддерживает только 1K/2K/4K — параметр опущен.' }],
  });
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).response_format, { type: 'image' });
  // Базовый URL без /v1beta дополняется дескриптором.
  assert.equal(transport.calls[0].url, 'https://relay.example/v1beta/interactions');
});

test('gemini-interactions: 200 OK without an image is a parse failure', async () => {
  const transport = makeTransport(jsonResponse({ id: 'int_3', output_text: 'I cannot draw that.' }));
  await assert.rejects(
    invokeImageProvider({
      endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
      connection: {}, route: route('gemini-interactions', 'gemini-nano-banana-2.1'),
      request: { prompt: 'Draw', references: [] }, transport,
    }),
    err => err.code === 'UPSTREAM_RESPONSE_INVALID' && /without an image/.test(err.message),
  );
});

test('chat-completions sends multimodal content and parses message images', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://compat.example/v1', apiKey: 'key', connection: { timeoutMs: 4400 }, route: route('chat-completions', 'image-model'),
    request: { prompt: 'Restyle', references: [{ dataUrl: JPEG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: PNG, mimeType: 'image/png', warnings: [] });
  assert.equal(transport.calls[0].url, 'https://compat.example/v1/chat/completions');
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).messages, [{ role: 'user', content: [
    { type: 'text', text: 'Restyle' }, { type: 'image_url', image_url: { url: JPEG } },
  ] }]);
  assert.equal(transport.calls[0].timeoutMs, 4400);
});

test('chat-completions conditionally sends OpenRouter-compatible image_config', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  await invokeImageProvider({
    endpoint: 'https://relay.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'openrouter' },
    }),
    request: { prompt: 'Wide scene', aspectRatio: '16:9', imageSize: '1K', quality: 'high', references: [] }, transport,
  });

  assert.equal(transport.calls.length, 1);
  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'gemini-3.1-flash-image-preview',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Wide scene' }] }],
    stream: false,
    // OpenRouter returns image output on chat/completions only with an
    // explicit modalities opt-in (gated to the openrouter capability).
    modalities: ['image', 'text'],
    image_config: { aspect_ratio: '16:9', image_size: '1K' },
  });
});

test('generic chat-completions keeps image controls off the wire', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  await invokeImageProvider({
    endpoint: 'https://compat.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview'),
    request: { prompt: 'Wide scene', aspectRatio: '16:9', imageSize: '1K', quality: 'high', references: [] }, transport,
  });

  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal(body.image_config, undefined);
  assert.equal(body.quality, undefined);
  assert.equal(body.modalities, undefined, 'modalities is an openrouter-capability-only field');
});

test('chat-completions image_config supports partial values without quality', async () => {
  for (const [request, expected] of [
    [{ aspectRatio: '16:9' }, { aspect_ratio: '16:9' }],
    [{ imageSize: '2K' }, { image_size: '2K' }],
  ]) {
    const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
    await invokeImageProvider({
      endpoint: 'https://compat.example/v1', apiKey: 'key',
      route: route('chat-completions', 'image-model', {
        capabilities: { chatCompletionsImageConfig: 'openrouter' },
      }),
      request: { prompt: 'Scene', quality: 'high', references: [], ...request }, transport,
    });
    const body = JSON.parse(transport.calls[0].options.body);
    assert.deepEqual(body.image_config, expected);
    assert.equal(body.quality, undefined);
    assert.equal(body.image_config.quality, undefined);
  }
});

test('chat-completions new-api: geometry travels in extra_body.google.image_config (snake_case), no modalities', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '2K', quality: 'high', references: [] }, transport,
  });

  // Geometry rode the parameter dialect, but quality has no member on either
  // chat-completions dialect — it warns even here.
  assert.deepEqual(result.warnings, [
    { feature: 'Quality', details: 'значение «high» не передаётся: у контракта Chat Completions нет параметра quality.' },
  ]);
  // Live-verified shape (2026-09-16): the new-api converter forwards
  // extra_body.google.image_config to generationConfig.imageConfig and
  // silently ignores the OpenRouter-style top-level image_config.
  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'gemini-3.1-flash-image-preview',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Apple' }] }],
    stream: false,
    extra_body: { google: { image_config: { aspect_ratio: '9:16', image_size: '2K' } } },
  });
});

test('chat-completions new-api with no geometry sends no extra_body at all', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Scene', references: [] }, transport,
  });
  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal(body.extra_body, undefined);
  assert.equal(body.modalities, undefined);
  assert.equal(body.image_config, undefined);
});

test('chat-completions without a gateway dialect warns about dropped aspect/size instead of silence', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://compat.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview'),
    request: { prompt: 'Scene', aspectRatio: '9:16', imageSize: '2K', quality: 'high', references: [] }, transport,
  });

  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal(body.image_config, undefined);
  assert.equal(body.extra_body, undefined);
  assert.equal(result.warnings.length, 3);
  assert.ok(result.warnings.some(w => w.feature === 'Стороны' && /9:16 не передаётся/.test(w.details)));
  assert.ok(result.warnings.some(w => w.feature === 'Размер' && /2K не передаётся/.test(w.details)));
  assert.ok(result.warnings.some(w => w.feature === 'Quality'));
});

test('chat-completions: auto quality never warns, geometry via dialect never warns', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Scene', aspectRatio: '9:16', quality: 'auto', references: [] }, transport,
  });
  assert.deepEqual(result.warnings, []);
});

test('chat-completions: prompt aspect conflicting with settings warns, prompt is never rewritten', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Wide 16:9 establishing shot', aspectRatio: '9:16', references: [] }, transport,
  });

  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].feature, 'Стороны');
  assert.match(result.warnings[0].details, /в промпте указано 16:9, а в настройках 9:16/);
  // The wire prompt stays byte-identical: detection only warns.
  const content = JSON.parse(transport.calls[0].options.body).messages[0].content;
  assert.equal(content[0].text, 'Wide 16:9 establishing shot');
  // conflicting prompt without a dialect does not double-warn
  const plain = await invokeImageProvider({
    endpoint: 'https://compat.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-image-preview'),
    request: { prompt: 'Wide 16:9 establishing shot', aspectRatio: '9:16', references: [] }, transport,
  });
  assert.equal(plain.warnings.filter(w => w.feature === 'Стороны').length, 1);
});

test('chat-completions: connection extraBody merges deep, reserved keys stay untouchable', async () => {  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    connection: {
      timeoutMs: 4600,
      extraBody: {
        model: 'evil-override',
        stream: true,
        messages: [{ role: 'user', content: 'evil' }],
        temperature: 0.7,
        extra_body: { google: { image_config: { image_size: '4K' }, safety: 'off' } },
      },
    },
    route: route('chat-completions', 'gemini-3.1-flash-image-preview', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Scene', aspectRatio: '9:16', references: [] }, transport,
  });

  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal(body.model, 'gemini-3.1-flash-image-preview', 'model is adapter-owned');
  assert.equal(body.stream, false, 'stream is adapter-owned');
  assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Scene' }] }], 'messages are adapter-owned');
  assert.equal(body.temperature, 0.7);
  assert.deepEqual(body.extra_body.google.image_config, { aspect_ratio: '9:16', image_size: '4K' }, 'deep merge keeps both sources');
  assert.equal(body.extra_body.google.safety, 'off');
});



test('openrouter-images uses its explicit route and input references', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0', media_type: 'image/webp' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://openrouter.ai', apiKey: 'or-key', connection: { timeoutMs: 4500 },
    route: route('openrouter-images', 'black-forest-labs/flux-1.1-pro', { remoteMetadata: { providerTag: 'fal' } }),
    request: { prompt: 'Poster', aspectRatio: '16:9', imageSize: '2K', quality: 'high', references: [{ dataUrl: PNG }] }, transport,
  });

  assert.deepEqual(result, { kind: 'dataUrl', value: 'data:image/webp;base64,cmVzdWx0', mimeType: 'image/webp', warnings: [] });
  assert.equal(transport.calls[0].url, 'https://openrouter.ai/api/v1/images');
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).input_references, [{ type: 'image_url', image_url: { url: PNG } }]);
  assert.equal(transport.calls[0].timeoutMs, 4500);
});

test('openrouter-images uses capability parameter metadata when remote metadata is absent', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  await invokeImageProvider({
    endpoint: 'https://openrouter.ai', apiKey: 'or-key',
    route: route('openrouter-images', 'author/model', {
      capabilities: {
        references: 'unknown', supportedParameters: ['resolution', 'aspect_ratio', 'quality'],
        imageSizes: ['2K'], aspectRatios: ['16:9'], qualityValues: ['high'],
      },
    }),
    request: { prompt: 'Poster', aspectRatio: '16:9', imageSize: '2K', quality: 'high', references: [] }, transport,
  });

  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'author/model', prompt: 'Poster', n: 1, resolution: '2K', aspect_ratio: '16:9', quality: 'high',
  });
});

test('openrouter-images filters optional fields using persisted supported parameters', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  await invokeImageProvider({
    endpoint: 'https://openrouter.ai', apiKey: 'or-key',
    route: route('openrouter-images', 'author/model', {
      remoteMetadata: { supportedParameters: ['aspect_ratio'] },
      capabilities: { references: 'unknown' },
    }),
    request: { prompt: 'Poster', aspectRatio: '16:9', imageSize: '2K', quality: 'high', references: [] }, transport,
  });

  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'author/model', prompt: 'Poster', n: 1, aspect_ratio: '16:9',
  });
});

test('openrouter-images omits optional values outside persisted route capabilities', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
  await invokeImageProvider({
    endpoint: 'https://openrouter.ai', apiKey: 'or-key',
    route: route('openrouter-images', 'author/model', {
      remoteMetadata: { supportedParameters: ['resolution', 'aspect_ratio', 'quality'] },
      capabilities: { references: 'unknown', imageSizes: ['1K'], aspectRatios: ['1:1'], qualityValues: ['standard'] },
    }),
    request: { prompt: 'Poster', aspectRatio: '16:9', imageSize: '2K', quality: 'high', references: [] }, transport,
  });

  assert.deepEqual(JSON.parse(transport.calls[0].options.body), {
    model: 'author/model', prompt: 'Poster', n: 1,
  });
});

test('gemini-native uses persisted version and auth metadata when available', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cmVzdWx0' } }] } }] }));
  await invokeImageProvider({
    endpoint: 'https://legacy.example', apiKey: 'gem-key',
    route: route('gemini-native', 'gemini-image', {
      remoteMetadata: { versionedBase: 'https://gateway.example/v1', authStrategy: 'bearer' },
    }),
    request: { prompt: 'Generate', references: [] }, transport,
  });

  assert.equal(transport.calls[0].url, 'https://gateway.example/v1/models/gemini-image:generateContent');
  assert.equal(transport.calls[0].options.headers.Authorization, 'Bearer gem-key');
  assert.equal(transport.calls[0].options.headers['x-goog-api-key'], undefined);
});

test('all provider contracts reject unsupported or excess references before dispatch', async () => {
  for (const contract of ['openai-images', 'gemini-native', 'chat-completions', 'openrouter-images']) {
    for (const [capabilities, references, code] of [
      [{ references: 'unsupported' }, [{ dataUrl: PNG }], 'REFERENCES_UNSUPPORTED'],
      [{ references: 'supported', maxReferences: 1 }, [{ dataUrl: PNG }, { dataUrl: JPEG }], 'TOO_MANY_REFERENCES'],
    ]) {
      const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cmVzdWx0' }] }));
      await assert.rejects(() => invokeImageProvider({
        endpoint: 'https://api.example', apiKey: 'secret',
        route: route(contract, 'image-model', { capabilities }),
        request: { prompt: 'Edit', references }, transport,
      }), error => error?.code === code, `${contract} should reject ${code}`);
      assert.equal(transport.calls.length, 0, `${contract} must not dispatch`);
    }
  }
});

test('rejects malformed successful provider responses without resubmission', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { content: 'text only' } }] }));
  await assert.rejects(() => invokeImageProvider({
    endpoint: 'https://compat.example', apiKey: 'key', route: route('chat-completions', 'image-model'),
    request: { prompt: 'Image please', references: [] }, transport,
  }), error => error?.code === 'UPSTREAM_RESPONSE_INVALID' && /image/i.test(error.message));
  assert.equal(transport.calls.length, 1);
});

test('fails unknown contracts before dispatch and never infers from endpoint or model', async () => {
  const transport = makeTransport(jsonResponse({}));
  await assert.rejects(() => invokeImageProvider({
    endpoint: 'https://openrouter.ai', apiKey: 'key', route: route('unknown-contract', 'gpt-image-1'),
    request: { prompt: 'No dispatch' }, transport,
  }), error => error?.code === 'UNSUPPORTED_GENERATION_CONTRACT');
  assert.equal(transport.calls.length, 0);
});

test('rejects absent, malformed, and future route contract versions before dispatch', async () => {
  for (const contractVersion of [undefined, '1', 1.1, 2]) {
    const transport = makeTransport(jsonResponse({}));
    await assert.rejects(() => invokeImageProvider({
      endpoint: 'https://api.example', apiKey: 'key',
      route: route('openai-images', 'gpt-image-1', { contractVersion }),
      request: { prompt: 'No dispatch' }, transport,
    }), error => error?.code === 'UNSUPPORTED_CONTRACT_VERSION' && /contract version/i.test(error.message));
    assert.equal(transport.calls.length, 0);
  }
});

test('openai-images warns about dropped size/quality instead of dropping them silently', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-1'),
    request: { prompt: 'A lighthouse', aspectRatio: '5:7', quality: 'hd', references: [] }, transport,
  });

  const body = JSON.parse(transport.calls[0].options.body);
  assert.equal(body.size, undefined, 'unmapped aspect ratio must not produce a size');
  assert.equal(body.quality, undefined, 'unknown quality value must be omitted');
  assert.deepEqual(result.warnings.map(w => w.feature), ['Стороны', 'Quality']);
  assert.match(result.warnings[0].details, /5:7/);
  assert.match(result.warnings[1].details, /hd/);
});

test('openai-images maps the gpt-image quality scale onto dall-e-3 (low/medium→standard, high→hd)', async () => {
  // dall-e-3 rejects low/medium/high on the wire; the user-facing scale is
  // translated instead of dropped, so intent survives the family switch.
  for (const [requested, wire] of [['low', 'standard'], ['medium', 'standard'], ['high', 'hd']]) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', 'dall-e-3'),
      request: { prompt: 'A lighthouse', aspectRatio: '1:1', quality: requested, references: [] }, transport,
    });
    assert.equal(JSON.parse(transport.calls[0].options.body).quality, wire);
    assert.deepEqual(result.warnings, [], `${requested} maps cleanly — no warning`);
  }
});

test('openai-images keeps dall-e quality in its own vocabulary (standard/hd, auto = omit)', async () => {
  // The Select shows dall-e's own list (dispatch-plan VALID_PARAMS), so both of
  // its values must reach the wire verbatim. 'auto' means "omit the parameter":
  // dall-e then defaults to standard, so it is not a dropped value and must not
  // be reported as one.
  for (const [requested, wire] of [['standard', 'standard'], ['hd', 'hd'], ['auto', undefined]]) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', 'dall-e-3'),
      request: { prompt: 'A lighthouse', aspectRatio: '1:1', quality: requested, references: [] }, transport,
    });
    assert.equal(JSON.parse(transport.calls[0].options.body).quality, wire, `${requested} → ${wire}`);
    assert.deepEqual(result.warnings, [], `${requested} is a legitimate choice — no warning`);
  }
});

test('openai-images omits quality values no dall-e vocabulary knows, with a warning', async () => {
  for (const requested of ['ultra', '4k']) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', 'dall-e-3'),
      request: { prompt: 'A lighthouse', aspectRatio: '1:1', quality: requested, references: [] }, transport,
    });
    assert.equal(JSON.parse(transport.calls[0].options.body).quality, undefined, `${requested} is unknown`);
    assert.match(result.warnings.map(w => w.feature).join(','), /Quality/);
  }
});

test('every quality value the UI declares per family survives the wire', async () => {
  // Contract test for the drift that made two dall-e options dead: the Select
  // offered standard/hd while the adapter accepted only low/medium/high, so the
  // chosen value was dropped with a warning. VALID_PARAMS is the single source
  // both sides read now — anything declared for a family must be accepted, and
  // never reported as unsupported.
  const familyModel = { [MODEL_FAMILIES.DALL_E]: 'dall-e-3', [MODEL_FAMILIES.GPT_IMAGE]: 'gpt-image-1' };
  for (const [family, model] of Object.entries(familyModel)) {
    const declared = VALID_PARAMS.quality[family];
    assert.ok(declared?.length, `${family} declares quality values`);
    for (const requested of declared) {
      const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
      const result = await invokeImageProvider({
        endpoint: 'https://api.example/v1', apiKey: 'secret',
        connection: { timeoutMs: 4100 },
        route: route('openai-images', model),
        request: { prompt: 'A lighthouse', aspectRatio: '1:1', quality: requested, references: [] }, transport,
      });
      assert.deepEqual(result.warnings, [], `${model}: «${requested}» must not be reported as unsupported`);
      // Either the value travels, or 'auto' deliberately omits it.
      const sent = JSON.parse(transport.calls[0].options.body).quality;
      assert.ok(sent === undefined ? requested === 'auto' : typeof sent === 'string',
        `${model}: «${requested}» resolved to ${JSON.stringify(sent)}`);
    }
  }
});

test('openai-images uses the dall-e-3 size table (16:9 → 1792x1024, gpt-image → 1536x1024)', async () => {
  // 1536x1024 does not exist for dall-e-3 (HTTP 400), 1792x1024 does not
  // exist for gpt-image — same aspect, different wire size per family.
  for (const [model, expectedSize] of [['dall-e-3', '1792x1024'], ['gpt-image-1', '1536x1024']]) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', model),
      request: { prompt: 'A lighthouse', aspectRatio: '16:9', references: [] }, transport,
    });
    assert.equal(JSON.parse(transport.calls[0].options.body).size, expectedSize);
  }
  // Portrait: 9:16 → 1024x1792 on dall-e-3, 1024x1536 on gpt-image.
  for (const [model, expectedSize] of [['dall-e-3', '1024x1792'], ['gpt-image-1', '1024x1536']]) {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', model),
      request: { prompt: 'A lighthouse', aspectRatio: '9:16', references: [] }, transport,
    });
    assert.equal(JSON.parse(transport.calls[0].options.body).size, expectedSize);
  }
});

// ── Per-model resolution guard ──
//
// An unsupported imageSize can fail the whole request on this model family
// (new-api clears it for nano-banana for exactly that reason), which would cost
// the user the aspect ratio too. The tier is therefore dropped on the wire and
// reported, while aspect_ratio keeps travelling.

test('chat-completions: unsupported imageSize is dropped from the wire, aspect ratio survives', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-lite-image', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '2K', references: [] }, transport,
  });

  assert.deepEqual(JSON.parse(transport.calls[0].options.body).extra_body, {
    google: { image_config: { aspect_ratio: '9:16' } },
  });
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].feature, 'Размер');
  assert.match(result.warnings[0].details, /2K не поддерживается.*только 1K/);
});

test('chat-completions: lite with its own 1K tier warns about nothing', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-3.1-flash-lite-image', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '1K', references: [] }, transport,
  });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).extra_body.google.image_config, { aspect_ratio: '9:16', image_size: '1K' });
});

test('chat-completions: a model with no size parameter at all drops imageSize with its own reason', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'gemini-2.5-flash-image', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Apple', aspectRatio: '16:9', imageSize: '1K', references: [] }, transport,
  });
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).extra_body.google.image_config, { aspect_ratio: '16:9' });
  assert.match(result.warnings[0].details, /не имеет параметра размера/);
});

test('chat-completions: unknown models keep the permissive path (no false guard)', async () => {
  const transport = makeTransport(jsonResponse({ choices: [{ message: { images: [{ image_url: { url: PNG } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://ddt.example/v1', apiKey: 'key',
    route: route('chat-completions', 'brand-new-image-model', {
      capabilities: { chatCompletionsImageConfig: 'new-api' },
    }),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '4K', references: [] }, transport,
  });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).extra_body.google.image_config, { aspect_ratio: '9:16', image_size: '4K' });
});

test('gemini-native: unsupported imageSize is dropped, aspectRatio still sent, warning returned', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cG5n' } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    connection: { timeoutMs: 4200 },
    route: route('gemini-native', 'gemini-3.1-flash-lite-image'),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '4K', references: [] }, transport,
  });

  assert.deepEqual(JSON.parse(transport.calls[0].options.body).generationConfig.imageConfig, { aspectRatio: '9:16' });
  assert.deepEqual(result.warnings, [{ feature: 'Размер', details: 'размер 4K не поддерживается: модель gemini-3.1-flash-lite-image поддерживает только 1K — параметр опущен.' }]);
});

test('gemini-native: 2K on a 3.x pro model stays on the wire without warnings', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cG5n' } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    route: route('gemini-native', 'gemini-3-pro-image-preview'),
    request: { prompt: 'Apple', aspectRatio: '16:9', imageSize: '2K', references: [] }, transport,
  });
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
  assert.deepEqual(result.warnings, []);
});

test('gemini-native: 2.5 generation has no size parameter, so imageSize is dropped with its reason', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cG5n' } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    route: route('gemini-native', 'gemini-2.5-flash-image'),
    request: { prompt: 'Apple', aspectRatio: '9:16', imageSize: '2K', references: [] }, transport,
  });
  assert.deepEqual(JSON.parse(transport.calls[0].options.body).generationConfig.imageConfig, { aspectRatio: '9:16' });
  assert.match(result.warnings[0].details, /не имеет параметра размера/);
});

// Edits with references: the multipart and JSON /images/edits legs do not
// carry seed (unverified on that endpoint — strict gateways reject unknown
// members on edits), so a seed the manifest would have accepted on generations
// is dropped. It used to vanish silently there; the warning names it.
test('openai-images edit legs warn when a manifest-valid seed cannot ride', async () => {
  const run = async connection => {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret', connection,
      route: route('openai-images', 'nano-banana-2.1', { capabilities: { supportedParameters: ['seed', 'aspect_ratio'], references: 'supported' } }),
      request: { prompt: 'Edit', seed: 42, references: [{ dataUrl: PNG }] }, transport,
    });
    return result.warnings.filter(w => w.feature === 'Seed');
  };
  for (const connection of [{ timeoutMs: 4100 }, { timeoutMs: 4100, editProtocol: 'json' }]) {
    const seedWarnings = await run(connection);
    assert.equal(seedWarnings.length, 1, JSON.stringify(connection));
    assert.match(seedWarnings[0].details, /редактирован/i);
  }
  // No seed requested — no warning at all on edits.
  const quiet = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret', connection: { timeoutMs: 4100 },
    route: route('openai-images', 'nano-banana-2.1', { capabilities: { supportedParameters: ['seed'], references: 'supported' } }),
    request: { prompt: 'Edit', references: [{ dataUrl: PNG }] }, transport: quiet,
  });
  assert.deepEqual(result.warnings, []);
});

// OpenRouter images: seed rides only when the model's manifest declares it
// (supportedParameters flag). The tier travels as `resolution` in the
// manifest's own casing: the catalog normalizer lowercases enums while URIS
// tiers arrive uppercase, and the old raw compare never matched — so the tier
// was silently dropped on every OpenRouter route (audit 2026-12-18). `size`
// is deliberately NOT used as a carrier: every live model that declares it
// also declares resolution, and size conflicts with aspect_ratio on some
// providers (HTTP 400).
test('openrouter-images sends the tier as resolution with a case-insensitive manifest match', async () => {
  const gen = async (capabilities, request) => {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n', media_type: 'image/png' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://openrouter.ai/api/v1', apiKey: 'or-key',
      connection: { timeoutMs: 4100 },
      route: route('openrouter-images', 'google/gemini-nano-banana-3', { capabilities }),
      request: { prompt: 'A lighthouse', aspectRatio: '1:1', ...request }, transport,
    });
    return { body: JSON.parse(transport.calls[0].options.body), warnings: result.warnings };
  };
  const cap = { supportedParameters: ['seed', 'resolution', 'size', 'aspect_ratio'], imageSizes: ['1k', '2k', '4k', '8k'], references: 'unsupported' };
  const tier = await gen(cap, { imageSize: '2K' });
  assert.equal(tier.body.resolution, '2K', 'lowercased catalog enum matches the uppercase URIS tier');
  assert.equal(tier.body.size, undefined, 'size is not a tier carrier');
  const seed = await gen(cap, { seed: 0 });
  assert.equal(seed.body.seed, 0, 'seed 0 is a real value');
  const outside = await gen(cap, { imageSize: '512' });
  assert.equal(outside.body.resolution, undefined, 'tier outside the manifest enum stays home');
  const noFlags = await gen({ supportedParameters: ['aspect_ratio'], references: 'unsupported' }, { seed: 5, imageSize: '2K' });
  assert.equal(noFlags.body.seed, undefined);
  assert.equal(noFlags.body.resolution, undefined);
});

// complexity is a documented gpt-image-2.6 parameter (OpenAI API reference;
// docs/providers/openai-images.md). It is opt-in via the connection card's
// extraBody: absent there, absent on the wire.
test('openai-images passes whitelisted extraBody complexity through to generations', async () => {
  const gen = async extraBody => {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100, ...(extraBody ? { extraBody } : {}) },
      route: route('openai-images', 'gpt-image-2'),
      request: { prompt: 'A lighthouse', references: [] }, transport,
    });
    return JSON.parse(transport.calls[0].options.body).complexity;
  };
  assert.equal(await gen({ complexity: 'high' }), 'high');
  assert.equal(await gen(undefined), undefined, 'no extraBody — no complexity on the wire');
});


// input_fidelity is family-wide for gpt-image (live 2026-12-17: accepted on
// elysium 2.6-flare AND ddtnew gpt-image-2 — the same model/gateway pair that
// rejected it with HTTP 400 in 2026-08; the observation is stale, the docs
// were right). dall-e keeps no fidelity knob.
test('input_fidelity rides every gpt-image-N edit, never dall-e', async () => {
  const gen = async model => {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100, editProtocol: 'json' },
      route: route('openai-images', model),
      request: { prompt: 'Edit this', references: [{ dataUrl: PNG }] }, transport,
    });
    return JSON.parse(transport.calls[0].options.body).input_fidelity;
  };
  assert.equal(await gen('gpt-image-2'), 'high');
  assert.equal(await gen('gpt-image-2.6-flare'), 'high');
  assert.equal(await gen('openai/gpt-image-2.5-sunburst'), 'high');
  assert.equal(await gen('dall-e-3'), undefined);
});

// ── request.seed (first-class, 2026-12-16) ──
// OpenAI documents NO seed for /images/generations: without a manifest
// declaring 'seed', a requested seed is dropped with a warning instead of
// risking a strict-gateway 400. A manifest that declares it lets it ride (0
// included). Gemini/Chat Completions have no parameter at all — honest warning.

test('openai-images drops a requested seed without a manifest declaring it, with a warning', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    connection: { timeoutMs: 4100 },
    route: route('openai-images', 'gpt-image-2'),
    request: { prompt: 'A lighthouse', aspectRatio: '1:1', seed: 42, references: [] }, transport,
  });
  assert.equal(JSON.parse(transport.calls[0].options.body).seed, undefined);
  assert.ok(result.warnings.some(w => w.feature === 'Seed' && /seed/i.test(w.details)));
});

test('openai-images sends request.seed when the manifest declares it (0 included)', async () => {
  const gen = async seed => {
    const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
    const result = await invokeImageProvider({
      endpoint: 'https://api.example/v1', apiKey: 'secret',
      connection: { timeoutMs: 4100 },
      route: route('openai-images', 'nano-banana-2.1', { capabilities: { supportedParameters: ['seed', 'aspect_ratio'], references: 'unsupported' } }),
      request: { prompt: 'A lighthouse', aspectRatio: '1:1', seed, references: [] }, transport,
    });
    return { seed: JSON.parse(transport.calls[0].options.body).seed, warnings: result.warnings };
  };
  assert.equal((await gen(42)).seed, 42);
  assert.equal((await gen(0)).seed, 0);
  assert.deepEqual((await gen(42)).warnings, []);
});

test('openai-images: dall-e drops a requested seed with the dall-e reason', async () => {
  const transport = makeTransport(jsonResponse({ data: [{ b64_json: 'cG5n' }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://api.example/v1', apiKey: 'secret',
    connection: { timeoutMs: 4100 },
    route: route('openai-images', 'dall-e-3'),
    request: { prompt: 'A lighthouse', aspectRatio: '1:1', seed: 42, references: [] }, transport,
  });
  assert.equal(JSON.parse(transport.calls[0].options.body).seed, undefined);
  assert.ok(result.warnings.some(w => w.feature === 'Seed'));
});

test('gemini-native warns that a requested seed cannot travel', async () => {
  const transport = makeTransport(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cG5n' } }] } }] }));
  const result = await invokeImageProvider({
    endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gem-key',
    route: route('gemini-native', 'gemini-3-pro-image-preview'),
    request: { prompt: 'Apple', aspectRatio: '1:1', seed: 42, references: [] }, transport,
  });
  const raw = JSON.parse(transport.calls[0].options.body);
  assert.equal(raw.seed, undefined);
  assert.equal(raw.generationConfig.seed, undefined);
  assert.ok(result.warnings.some(w => w.feature === 'Seed'));
});


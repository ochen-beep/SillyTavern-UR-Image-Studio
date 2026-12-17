import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enqueueBridgeTextLane } from '../src/autolane.js';
import {
    BRIDGE_API_VERSION,
    UrisBridgeError,
    bridgeError,
    normalizeBridgeRequest,
    validateBridgeCaller,
    activateBridge,
    deactivateBridge,
    getBridge,
    markBridgeFailed,
    markBridgeReady,
    bridgeCallerFromRequestId,
    classifyBridgeError,
    sanitizeBridgeCard,
    sanitizeBridgePendingRecord,
    normalizeGalleryQuery,
} from '../src/bridge.js';

function assertBridgeError(fn, code) {
    try {
        fn();
    } catch (e) {
        assert.ok(e instanceof UrisBridgeError, `expected UrisBridgeError, got ${e?.name}: ${e?.message}`);
        assert.equal(e.code, code);
        return;
    }
    assert.fail(`expected UrisBridgeError (${code}) but nothing was thrown`);
}

test('bridge: api version constant is exported', () => {
    assert.equal(typeof BRIDGE_API_VERSION, 'number');
    assert.ok(BRIDGE_API_VERSION >= 1);
});

test('bridge: caller validation', () => {
    assert.equal(validateBridgeCaller('offstage'), 'offstage');
    assert.equal(validateBridgeCaller('my-phone_ui-2'), 'my-phone_ui-2');
    assertBridgeError(() => validateBridgeCaller(undefined), 'INVALID_CALLER');
    assertBridgeError(() => validateBridgeCaller(''), 'INVALID_CALLER');
    assertBridgeError(() => validateBridgeCaller('_leading'), 'INVALID_CALLER');
    assertBridgeError(() => validateBridgeCaller('has space'), 'INVALID_CALLER');
    assertBridgeError(() => validateBridgeCaller('x'.repeat(65)), 'INVALID_CALLER');
});

test('bridge: request normalization applies defaults', () => {
    const norm = normalizeBridgeRequest({ prompt: '  a cat  ' });
    assert.deepEqual(norm, {
        prompt: 'a cat',
        aspectRatio: '1:1',
        imageSize: '1K',
        quality: 'auto',
        seed: null,
        references: [],
        connectionId: null,
        modelId: null,
        trigger: null,
        useSceneRefs: false,
        expandMacros: true,
    });
    // Explicit useSceneRefs always wins over the caller-supplied default.
    assert.equal(normalizeBridgeRequest({ prompt: 'p' }, true).useSceneRefs, true);
    assert.equal(normalizeBridgeRequest({ prompt: 'p', useSceneRefs: false }, true).useSceneRefs, false);
    assert.equal(normalizeBridgeRequest({ prompt: 'p', useSceneRefs: true }, false).useSceneRefs, true);
});

test('bridge: pool references carry refId without a payload', () => {
    const norm = normalizeBridgeRequest({
        prompt: 'p',
        references: [{ refId: '  ref-1 ' }, { refId: 'ref-2' }],
        useSceneRefs: true,
    });
    assert.deepEqual(norm.references, [
        { refId: 'ref-1', id: '', name: '', dataUrl: '' },
        { refId: 'ref-2', id: '', name: '', dataUrl: '' },
    ]);
    assert.equal(norm.useSceneRefs, true);
    // Пустой refId не спасает от валидации dataUrl.
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'p', references: [{ refId: '  ' }] }), 'INVALID_PARAMS');
    // expandMacros можно выключить.
    assert.equal(normalizeBridgeRequest({ prompt: 'p', expandMacros: false }).expandMacros, false);
});

test('bridge: request normalization accepts full payload', () => {
    const norm = normalizeBridgeRequest({
        prompt: 'p',
        aspectRatio: '9:16',
        imageSize: '2K',
        quality: 'high',
        references: [{ dataUrl: 'data:image/png;base64,AAAA', name: 'alice' }],
        connectionId: ' conn-1 ',
        modelId: 'model-x',
    });
    assert.equal(norm.aspectRatio, '9:16');
    assert.equal(norm.imageSize, '2K');
    assert.equal(norm.quality, 'high');
    assert.deepEqual(norm.references, [{ refId: '', id: '', name: 'alice', dataUrl: 'data:image/png;base64,AAAA' }]);
    assert.equal(norm.connectionId, 'conn-1');
    assert.equal(norm.modelId, 'model-x');
});

// Seed is a first-class request field: integer >= 0 rides, garbage is a coded
// INVALID_PARAMS (the caller's bug must be loud), absence stays null so old
// callers keep working and the adapter draws its own random.
test('bridge: seed normalization accepts integer, rejects garbage, defaults null', () => {
    assert.equal(normalizeBridgeRequest({ prompt: 'p', seed: 42 }).seed, 42);
    assert.equal(normalizeBridgeRequest({ prompt: 'p', seed: 0 }).seed, 0);
    assert.equal(normalizeBridgeRequest({ prompt: 'p', seed: '7' }).seed, 7);
    assert.equal(normalizeBridgeRequest({ prompt: 'p' }).seed, null);
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'p', seed: -1 }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'p', seed: 'abc' }), 'INVALID_PARAMS');
    // Numeric strings coerce ('7' -> 7); a fraction or out-of-range value is
    // the caller's bug and stays loud (normalizeSeed would silently floor).
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'p', seed: 1.5 }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'p', seed: 2 ** 53 }), 'INVALID_PARAMS');
});

test('bridge: invalid params produce coded errors', () => {
    assertBridgeError(() => normalizeBridgeRequest(null), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest('prompt'), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({}), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: '   ' }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', aspectRatio: '7:3' }), 'INVALID_PARAMS');
    // '16K' вне словаря тиров (8K валиден с NB3, 2026-12)
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', imageSize: '16K' }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', quality: 'ultra' }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', references: 'no' }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', references: [{ dataUrl: 'javascript:alert(1)' }] }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', references: [{}] }), 'INVALID_PARAMS');
    assertBridgeError(() => normalizeBridgeRequest({ prompt: 'x', references: new Array(15).fill({ dataUrl: 'data:image/png;base64,AA' }) }), 'INVALID_PARAMS');
});

test('bridge: http(s) reference URLs are accepted', () => {
    const norm = normalizeBridgeRequest({ prompt: 'p', references: [{ dataUrl: 'https://example.com/a.png' }] });
    assert.equal(norm.references[0].dataUrl, 'https://example.com/a.png');
});

test('bridge: bridgeError builds coded UrisBridgeError', () => {
    const err = bridgeError('NO_CONNECTION', 'msg');
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'NO_CONNECTION');
    assert.equal(err.name, 'UrisBridgeError');
});

test('bridge: activation publishes global and deactivate removes it', () => {
    const bridge = activateBridge();
    assert.ok(bridge);
    assert.equal(globalThis.URIS, bridge);
    assert.equal(typeof bridge.generate, 'function');
    assert.equal(typeof bridge.abort, 'function');
    assert.equal(typeof bridge.getStatus, 'function');
    assert.equal(typeof bridge.listConnections, 'function');
    assert.equal(typeof bridge.on, 'function');
    assert.equal(bridge.apiVersion, BRIDGE_API_VERSION);
    assert.ok(typeof bridge.ready?.then === 'function');

    // Frozen surface: consumers cannot monkey-patch the API unnoticed.
    assert.throws(() => { 'use strict'; globalThis.URIS.generate = () => {}; });

    markBridgeReady();
    deactivateBridge();
    assert.equal(globalThis.URIS, undefined);
    assert.equal(getBridge(), null);
});

test('bridge: an OFF bridge hides connection/template/ref metadata (EXT_DISABLED)', async () => {
    const { state } = await import('../src/core.js');
    const { mockFetch, installStGlobals } = await import('./_helpers.js');
    const savedSettings = state.settings;
    const savedST = globalThis.SillyTavern;
    const savedWindow = globalThis.window;
    const savedCustomEvent = globalThis.CustomEvent;
    installStGlobals();
    globalThis.CustomEvent = class CustomEvent extends Event {
        constructor(type, init) { super(type, init); this.detail = init?.detail; }
    };
    const restoreFetch = mockFetch(() => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }));
    const bridge = activateBridge();
    try {
        markBridgeReady();
        // Bridge explicitly off — the read surface must not leak metadata.
        state.settings = { enabled: true, bridgeEnabled: false };
        for (const method of ['listConnections', 'listTemplates', 'listRefs']) {
            await assert.rejects(
                () => bridge[method](),
                err => err.code === 'EXT_DISABLED',
                `${method} is gated when the bridge is off`,
            );
        }
        const status = await bridge.getStatus();
        assert.equal(status.accepting, false, 'status stays answerable');
        assert.equal(status.connection, null, 'status hides the active connection while gated');

        // Turning the bridge on re-opens the read surface (degenerate empty lists
        // are fine here — the point is the gate, not the data).
        state.settings = { enabled: true, bridgeEnabled: true };
        await bridge.listConnections();
        await bridge.listTemplates();
        await bridge.listRefs();
    } finally {
        state.settings = savedSettings;
        restoreFetch();
        globalThis.SillyTavern = savedST;
        globalThis.window = savedWindow;
        globalThis.CustomEvent = savedCustomEvent;
        deactivateBridge();
    }
});

test('bridge: buildPrompt surface rejects with structured codes (no ST needed)', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const bridge = activateBridge();
    try {
        // Валидация caller идёт ДО гейта: без caller — INVALID_CALLER даже при выключенном мосте.
        await assert.rejects(
            () => bridge.buildPrompt({ text: 'x' }, {}),
            e => e instanceof UrisBridgeError && e.code === 'INVALID_CALLER',
        );
        // Мост активен, но state.settings.enabled !== true (node) — EXT_DISABLED.
        await assert.rejects(
            () => bridge.buildPrompt({ text: 'x' }, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'EXT_DISABLED',
        );
        // Гейт пройден (фейковые настройки) — пустой текст ловит валидация.
        state.settings = { enabled: true, bridgeEnabled: true };
        await assert.rejects(
            () => bridge.buildPrompt({}, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'INVALID_PARAMS',
        );
    } finally {
        state.settings = savedSettings;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: activate is idempotent', () => {
    const first = activateBridge();
    const second = activateBridge();
    assert.equal(first, second);
    deactivateBridge();
    assert.equal(globalThis.URIS, undefined);
});

test('bridge: parseInline resolves profiles via trigger registry', async () => {
    const bridge = activateBridge();
    try {
        const markers = bridge.parseInline('смотри [[селфи: на пляже]] и [[img: чашка]]');
        assert.equal(markers.length, 2);
        assert.equal(markers[0].type, 'селфи');
        assert.equal(markers[0].profile?.id, 'selfie');
        assert.equal(markers[0].profile?.aspect, '9:16');
        assert.equal(markers[1].profile?.id, 'img');
        // неизвестный тип → profile null (хост решает: img-fallback или скрыть)
        const unknown = bridge.parseInline('[[бред: x]]');
        assert.equal(unknown[0].profile, null);
    } finally { deactivateBridge(); }
});

test('bridge: generate with unknown trigger → TRIGGER_NOT_FOUND', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const bridge = activateBridge();
    try {
        // В node нет ни настроек, ни дефолтного коннекта чата: включаем мост
        // и задаём connectionId явно, чтобы дойти до резолва триггера.
        state.settings = { enabled: true, bridgeEnabled: true };
        await assert.rejects(
            () => bridge.generate({ trigger: 'несуществует', prompt: 'x', connectionId: 'conn-x' }, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'TRIGGER_NOT_FOUND',
        );
    } finally {
        state.settings = savedSettings;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: generate trigger lookup is case/ё-insensitive (symmetric with parseInline)', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const bridge = activateBridge();
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        // Триггер матчится по id (не по алиасу), но без учёта регистра:
        // 'SELFIE' резолвится в профиль selfie → ошибка уже НЕ про триггер
        // (дальше конвейер падает на отсутствии соединения).
        await assert.rejects(
            () => bridge.generate({ trigger: 'SELFIE', prompt: 'x', connectionId: 'conn-x' }, { caller: 'lab' }),
            e => !(e instanceof UrisBridgeError && e.code === 'TRIGGER_NOT_FOUND'),
        );
        // Ё/е и регистр симметричны с parseInline: 'ЁЖИК' → id 'ежик'.
        state.settings = { enabled: true, bridgeEnabled: true, inlineTriggers: [{ id: 'ёжик', aliases: ['ёжик'] }] };
        await assert.rejects(
            () => bridge.generate({ trigger: 'ЁЖИК', prompt: 'x', connectionId: 'conn-x' }, { caller: 'lab' }),
            e => !(e instanceof UrisBridgeError && e.code === 'TRIGGER_NOT_FOUND'),
        );
    } finally {
        state.settings = savedSettings;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: unknown connectionId → coded NO_CONNECTION (never a bare Error)', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const savedST = globalThis.SillyTavern;
    const bridge = activateBridge();
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        // Минимальный ST-стаб: пустое хранилище соединений → resolveConnection null.
        globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
        await assert.rejects(
            () => bridge.generate({ prompt: 'x', connectionId: 'nope-404' }, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'NO_CONNECTION',
        );
        // Соединение не резолвится и при modelId — NO_ROUTE не должен маскировать
        // отсутствие соединения другим кодом.
        await assert.rejects(
            () => bridge.generate({ prompt: 'x', connectionId: 'nope-404', modelId: 'm' }, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'NO_CONNECTION',
        );
    } finally {
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        deactivateBridge();
    }
});

test('bridge: implicit chat connection dispatches the chat model override', async () => {
    const { state } = await import('../src/core.js');
    const { mockFetch, installStGlobals } = await import('./_helpers.js');
    const savedSettings = state.settings;
    const savedST = globalThis.SillyTavern;
    const savedWindow = globalThis.window;
    const savedCustomEvent = globalThis.CustomEvent;

    const lfStore = new Map();
    const extensionSettings = { ur_image_studio: { imageConnections: { schemaVersion: 1, connections: [], catalogs: {}, galleryIndex: [], templates: [], presets: [], refs: [], folders: [], selectedRouteId: null } } };
    const chatMetadata = {};
    installStGlobals();
    globalThis.SillyTavern.libs.localforage = {
        getItem: async (k) => (lfStore.has(k) ? lfStore.get(k) : null),
        setItem: async (k, v) => { lfStore.set(k, v); },
        removeItem: async (k) => { lfStore.delete(k); },
    };
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings,
        saveSettingsDebounced: () => {},
        saveMetadata: () => {},
        getRequestHeaders: () => ({}),
        chat: [],
        chatId: 'bridge-route-chat',
        get chatMetadata() { return chatMetadata; },
    });
    globalThis.CustomEvent = class CustomEvent extends Event {
        constructor(type, init) {
            super(type, init);
            this.detail = init?.detail;
        }
    };

    const baseRoute = {
        source: 'openai-models',
        modelId: 'gpt-image-1',
        generationContract: 'openai-images',
        contractVersion: 1,
        capabilities: { generate: 'supported', references: 'supported', edit: 'unknown', maxReferences: 5 },
        transport: { bodyKind: 'json', proxyEligible: true, directCors: 'preferred' },
    };
    const bodies = [];
    let restoreFetch = () => {};
    const bridge = activateBridge();
    try {
        state.settings = { enabled: true, bridgeEnabled: true, bridgeAutoRefs: false };
        const { createConnection } = await import('../src/connection-store.js');
        await createConnection({
            id: 'conn-route', kind: 'image', name: 'Route test',
            endpoint: 'https://api.openai.test/v1', selectedRoute: baseRoute,
        });
        await lfStore.set('uris_api_key:conn-route', 'test-key');
        // Chat binding: implicit connection + generationDefaults.modelId override.
        const chatBinding = await import('../src/chat-binding.js');
        const binding = await chatBinding.loadChatConfig();
        await chatBinding.saveChatConfig({
            ...binding,
            config: {
                ...binding.config,
                imageProfileId: 'conn-route',
                generationDefaults: { ...binding.config.generationDefaults, modelId: 'gpt-image-2' },
            },
        });

        // Capture the paid request body, then stop — no provider round-trip needed.
        restoreFetch = mockFetch((url, options) => {
            if (String(url).endsWith('/images/generations')) {
                bodies.push(JSON.parse(String(options?.body || '{}')));
                return { ok: false, status: 400, json: async () => ({ error: { message: 'captured' } }) };
            }
            throw new Error(`unexpected ${url}`);
        });
        await assert.rejects(() => bridge.generate({ prompt: 'x' }, { caller: 'lab' }));
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0].model, 'gpt-image-2',
            'bridge must dispatch the chat generationDefaults.modelId, not the connection base model');
    } finally {
        restoreFetch();
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
        if (savedCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = savedCustomEvent;
        deactivateBridge();
    }
});

test('bridge: gallery card stores the exact wire model and composed prompt', async () => {
    const { state } = await import('../src/core.js');
    const { mockFetch, installStGlobals } = await import('./_helpers.js');
    const savedSettings = state.settings;
    const savedST = globalThis.SillyTavern;
    const savedWindow = globalThis.window;
    const savedCustomEvent = globalThis.CustomEvent;

    const lfStore = new Map();
    const extensionSettings = { ur_image_studio: { imageConnections: { schemaVersion: 1, connections: [], catalogs: {}, galleryIndex: [], templates: [], presets: [], refs: [], folders: [], selectedRouteId: null } } };
    const chatMetadata = {};
    installStGlobals();
    globalThis.SillyTavern.libs.localforage = {
        getItem: async (k) => (lfStore.has(k) ? lfStore.get(k) : null),
        setItem: async (k, v) => { lfStore.set(k, v); },
        removeItem: async (k) => { lfStore.delete(k); },
    };
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings,
        saveSettingsDebounced: () => {},
        saveMetadata: () => {},
        getRequestHeaders: () => ({}),
        chat: [],
        chatId: 'bridge-card-chat',
        get chatMetadata() { return chatMetadata; },
    });
    globalThis.CustomEvent = class CustomEvent extends Event {
        constructor(type, init) {
            super(type, init);
            this.detail = init?.detail;
        }
    };

    const baseRoute = {
        source: 'openai-models',
        modelId: 'gpt-image-1',
        generationContract: 'openai-images',
        contractVersion: 1,
        capabilities: { generate: 'supported', references: 'supported', edit: 'unknown', maxReferences: 5 },
        transport: { bodyKind: 'json', proxyEligible: true, directCors: 'preferred' },
    };
    // Real 1x1 PNG so the materialization/dimension parsing runs the prod path.
    const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const bodies = [];
    let uploads = 0;
    let restoreFetch = () => {};
    const bridge = activateBridge();
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        const { createConnection } = await import('../src/connection-store.js');
        await createConnection({
            id: 'conn-card', kind: 'image', name: 'Card test',
            endpoint: 'https://api.openai.test/v1', selectedRoute: baseRoute,
        });
        await lfStore.set('uris_api_key:conn-card', 'test-key');
        const chatBinding = await import('../src/chat-binding.js');
        const binding = await chatBinding.loadChatConfig();
        await chatBinding.saveChatConfig({
            ...binding,
            config: {
                ...binding.config,
                imageProfileId: 'conn-card',
                generationDefaults: { ...binding.config.generationDefaults, modelId: 'gpt-image-2' },
            },
        });
        restoreFetch = mockFetch((url, options) => {
            const u = String(url);
            if (u.endsWith('/images/generations')) {
                bodies.push(JSON.parse(String(options?.body || '{}')));
                return { ok: true, json: async () => ({ data: [{ b64_json: PNG_1PX }] }) };
            }
            if (u.endsWith('/api/images/upload')) {
                uploads += 1;
                return { ok: true, json: async () => ({ path: `/user/images/URIS/uris_card_${uploads}.png` }) };
            }
            if (u.endsWith('/models')) return { ok: true, json: async () => ({ data: [] }) };
            return { ok: true, json: async () => ({}) };
        });

        // 1. Implicit chat route: the card must name the chat model override,
        // not the connection base model, and store the exact wire prompt.
        const first = await bridge.generate({ prompt: 'a red cat' }, { caller: 'lab' });
        assert.ok(first.cardId, 'generation produced a gallery card');
        const { listCards } = await import('../src/gallery-index.js');
        const card1 = (await listCards({ reconcile: false })).find(c => c.id === first.cardId);
        assert.ok(card1, 'card is readable from the gallery index');
        assert.equal(card1.modelId, 'gpt-image-2');
        assert.equal(card1.prompt, 'a red cat');
        assert.equal(bodies[0].model, card1.modelId, 'card model == wire model');
        assert.equal(bodies[0].prompt, card1.prompt, 'card prompt == wire prompt');

        // 2. Explicit modelId + a pinned description ref: the card prompt is
        // the composed effective prompt, and the model is the requested one.
        const { createRef, saveChatRefs } = await import('../src/refs-library.js');
        const ref = await createRef({
            name: 'Кот', aliases: [],
            description: 'рыжий полосатый кот', bindingMode: 'description',
            imagePath: '/x/cat.png',
        });
        await saveChatRefs({ referenceIds: [ref.id], pinnedIds: [ref.id] });
        const second = await bridge.generate({ prompt: 'Кот сидит на окне', modelId: 'gpt-image-explicit' }, { caller: 'lab' });
        const card2 = (await listCards({ reconcile: false })).find(c => c.id === second.cardId);
        assert.ok(card2, 'second card is readable');
        assert.equal(card2.modelId, 'gpt-image-explicit');
        assert.ok(card2.prompt.includes('рыжий полосатый кот'), 'description ref composed into the card prompt');
        assert.equal(bodies[1].model, card2.modelId, 'card model == wire model (explicit)');
        assert.equal(bodies[1].prompt, card2.prompt, 'card prompt == composed wire prompt');
    } finally {
        restoreFetch();
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
        if (savedCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = savedCustomEvent;
        deactivateBridge();
    }
});

test('bridge: failed init rejects URIS.ready instead of hanging', async () => {
    const bridge = activateBridge();
    // Слушатель вешается ДО отказа: потребители из брифа делают await URIS.ready.
    const settled = assert.rejects(
        () => bridge.ready,
        e => e instanceof Error,
    );
    markBridgeFailed(new Error('boom'));
    await settled;
    deactivateBridge();
    assert.equal(globalThis.URIS, undefined);
});

test('bridge: deactivate rejects a pending ready promise', async () => {
    const bridge = activateBridge();
    const settled = assert.rejects(
        () => bridge.ready,
        e => e instanceof UrisBridgeError && e.code === 'NOT_READY',
    );
    deactivateBridge();
    await settled;
    assert.equal(globalThis.URIS, undefined);
});

// ── Attribution, classification and sanitizers (v0.9.6 surface) ──

test('bridge: bridgeCallerFromRequestId parses ext ids', () => {
    assert.equal(bridgeCallerFromRequestId('ext_offstage_123e4567-e89b-12d3-a456-426614174000'), 'offstage');
    // caller may itself contain underscores — the uuid never does.
    assert.equal(bridgeCallerFromRequestId('ext_my_phone_app_abc123'), 'my_phone_app');
    // Manual (non-bridge) request ids never parse to a caller.
    assert.equal(bridgeCallerFromRequestId('manual_123'), null);
    assert.equal(bridgeCallerFromRequestId('gen_abc_def'), null);
    // Garbage and non-strings are null, never throws.
    assert.equal(bridgeCallerFromRequestId(null), null);
    assert.equal(bridgeCallerFromRequestId(undefined), null);
    assert.equal(bridgeCallerFromRequestId(42), null);
    assert.equal(bridgeCallerFromRequestId(''), null);
    assert.equal(bridgeCallerFromRequestId('ext_'), null);
    assert.equal(bridgeCallerFromRequestId('ext_offstage_'), null);
    // The captured piece must be a valid caller tag.
    assert.equal(bridgeCallerFromRequestId('ext_bad caller_uuid'), null);
    assert.equal(bridgeCallerFromRequestId(`ext_${'x'.repeat(65)}_uuid`), null);
});

test('bridge: classifyBridgeError — bridge-owned codes', () => {
    assert.deepEqual(classifyBridgeError(bridgeError('ABORTED', 'x')), { code: 'ABORTED', category: 'cancelled', retryable: false });
    assert.deepEqual(classifyBridgeError(bridgeError('NOT_READY', 'x')), { code: 'NOT_READY', category: 'unavailable', retryable: true });
    assert.deepEqual(classifyBridgeError(bridgeError('EXT_DISABLED', 'x')), { code: 'EXT_DISABLED', category: 'unavailable', retryable: true });
    assert.deepEqual(classifyBridgeError(bridgeError('INVALID_PARAMS', 'x')), { code: 'INVALID_PARAMS', category: 'invalid-request', retryable: false });
    assert.deepEqual(classifyBridgeError(bridgeError('INVALID_CALLER', 'x')), { code: 'INVALID_CALLER', category: 'invalid-request', retryable: false });
    assert.deepEqual(classifyBridgeError(bridgeError('CARD_NOT_OWNED', 'x')), { code: 'CARD_NOT_OWNED', category: 'invalid-request', retryable: false });
    for (const code of ['NO_CONNECTION', 'NO_ROUTE', 'TRIGGER_NOT_FOUND', 'REF_NOT_FOUND', 'REF_UNAVAILABLE', 'NOT_FOUND', 'TEMPLATE_INVALID', 'MISSING_API_KEY', 'POLLINATIONS_TOKEN_REQUIRED', 'NAISTERA_TOKEN_INVALID']) {
        assert.deepEqual(classifyBridgeError(bridgeError(code, 'x')), { code, category: 'config', retryable: false }, `${code} must classify as config`);
    }
    // Raw AbortError (as thrown by fetch) classifies as cancelled too.
    const domAbort = new Error('aborted');
    domAbort.name = 'AbortError';
    assert.deepEqual(classifyBridgeError(domAbort), { code: 'ABORTED', category: 'cancelled', retryable: false });
});

test('bridge: classifyBridgeError — pipeline errors via classifyOutcome', () => {
    const withStatus = (httpStatus, message = 'x') => Object.assign(new Error(message), { code: 'UPSTREAM_HTTP_ERROR', httpStatus });
    assert.deepEqual(classifyBridgeError(withStatus(429, 'slow down')), { code: 'UPSTREAM_HTTP_ERROR', category: 'rate-limit', retryable: true });
    assert.deepEqual(classifyBridgeError(withStatus(502)), { code: 'UPSTREAM_HTTP_ERROR', category: 'provider-error', retryable: true });
    assert.deepEqual(classifyBridgeError(withStatus(401)), { code: 'UPSTREAM_HTTP_ERROR', category: 'auth', retryable: false });
    assert.deepEqual(classifyBridgeError(withStatus(402, 'insufficient_quota')), { code: 'UPSTREAM_HTTP_ERROR', category: 'quota', retryable: false });
    assert.deepEqual(classifyBridgeError(withStatus(400, 'content policy violation detected')), { code: 'UPSTREAM_HTTP_ERROR', category: 'content-policy', retryable: false });
    // 200 OK without an image is a provider-side parse gap: provider-error, retryable.
    const noImage = Object.assign(new Error('response 200 OK without an image'), { code: 'UPSTREAM_RESPONSE_INVALID' });
    assert.deepEqual(classifyBridgeError(noImage), { code: 'UPSTREAM_RESPONSE_INVALID', category: 'provider-error', retryable: true });
    // CORS/transport ambiguity stays retryable network-unknown.
    const cors = Object.assign(new Error('Failed to fetch'), { code: 'MULTIPART_CORS_REQUIRED' });
    assert.deepEqual(classifyBridgeError(cors), { code: 'MULTIPART_CORS_REQUIRED', category: 'network-unknown', retryable: true });
    // Timeouts are transient.
    assert.deepEqual(classifyBridgeError(new Error('Request timeout after 60s')), { code: null, category: 'timeout', retryable: true });
    // Plain pipeline errors from materialization: billed, but not stored — internal, never blind-retry.
    assert.deepEqual(classifyBridgeError(new Error('no place to store the image')), { code: null, category: 'internal', retryable: false });
    // No error at all → unknown bucket, code null.
    assert.deepEqual(classifyBridgeError(null), { code: null, category: 'unknown', retryable: false });
});

test('bridge: sanitizeBridgeCard strips internals and attributes caller', () => {
    const card = sanitizeBridgeCard({
        id: 'card-1',
        imagePath: 'user/images/Studio/uris_ext_offstage_x.png',
        thumbPath: 'user/images/Studio/thumbs/uris_ext_offstage_x.png',
        prompt: 'a nice scene',
        connectionId: 'conn-1',
        modelId: 'model-x',
        aspectRatio: '9:16',
        width: 768,
        height: 1344,
        status: 'ready',
        referenceIds: ['ref-1'],
        createdAt: 1700000000000,
        provenance: { requestId: 'ext_offstage_9f6c1d2e-1234-aaaa-bbbb-ccccdddddddd', chatId: 'secret-chat', output: { internal: true } },
        stage2Snapshot: { heavy: 'blob' },
        style: { heavy: 'blob' },
    });
    assert.equal(card.caller, 'offstage');
    assert.equal(card.requestId, 'ext_offstage_9f6c1d2e-1234-aaaa-bbbb-ccccdddddddd');
    assert.equal(card.thumbPath, 'user/images/Studio/thumbs/uris_ext_offstage_x.png');
    assert.equal(card.imageSize, null); // not set on this card
    // Internal blobs never cross the bridge.
    for (const forbidden of ['provenance', 'style', 'stage2Snapshot', 'refs', 'refsSig']) {
        assert.ok(!Object.hasOwn(card, forbidden), `card must not expose ${forbidden}`);
    }
    // Manual cards have no caller attribution.
    const manual = sanitizeBridgeCard({ id: 'c2', imagePath: 'user/images/x.png', provenance: 'native' });
    assert.equal(manual.caller, null);
    assert.equal(manual.requestId, null);
    assert.equal(manual.status, 'ready');
    assert.equal(manual.hidden, false);
    // Missing-file status survives sanitizing.
    const missing = sanitizeBridgeCard({ id: 'c3', imagePath: 'user/images/x.png', status: 'missing', hidden: true });
    assert.equal(missing.status, 'missing');
    assert.equal(missing.hidden, true);
    // Garbage → null, never throws.
    assert.equal(sanitizeBridgeCard(null), null);
    assert.equal(sanitizeBridgeCard('card'), null);
    assert.equal(sanitizeBridgeCard([]), null);
    // Long prompts are clipped.
    const longPrompt = sanitizeBridgeCard({ id: 'c4', imagePath: 'user/images/x.png', prompt: 'p'.repeat(10_000) });
    assert.equal(longPrompt.prompt.length, 4096);
});

test('bridge: sanitizeBridgePendingRecord strips bindings, keeps counts', () => {
    const rec = sanitizeBridgePendingRecord({
        id: 'ext_lab_a1b2c3d4',
        requestId: 'ext_lab_a1b2c3d4',
        status: 'dispatchingUnknown',
        createdAt: '2026-09-23T12:00:00.000Z',
        error: null,
        connId: 'conn-1',
        modelId: 'model-x',
        aspectRatio: '1:1',
        prompt: 'p'.repeat(3000),
        referenceIds: ['r1', 'r2'],
        referenceBindings: [{ description: 'secret prompt fragment' }],
    });
    assert.equal(rec.requestId, 'ext_lab_a1b2c3d4');
    assert.equal(rec.caller, 'lab');
    assert.equal(rec.connectionId, 'conn-1');
    assert.equal(rec.referenceCount, 2);
    assert.equal(rec.status, 'dispatchingUnknown');
    assert.ok(!Object.hasOwn(rec, 'referenceBindings'), 'bindings (prompt bodies) must not cross the bridge');
    assert.equal(rec.prompt.length, 2000);
    // id-only records are accepted; unusable input is null.
    assert.equal(sanitizeBridgePendingRecord({ id: 'whatever' })?.requestId, 'whatever');
    assert.equal(sanitizeBridgePendingRecord({}), null);
    assert.equal(sanitizeBridgePendingRecord(null), null);
});

test('bridge: normalizeGalleryQuery clamps and validates', () => {
    assert.deepEqual(normalizeGalleryQuery(undefined), { caller: null, limit: 50, offset: 0, includeHidden: false });
    assert.deepEqual(normalizeGalleryQuery('garbage'), { caller: null, limit: 50, offset: 0, includeHidden: false });
    assert.deepEqual(normalizeGalleryQuery({ caller: ' lab ', limit: 10, offset: 5, includeHidden: true }), { caller: 'lab', limit: 10, offset: 5, includeHidden: true });
    // Limit is capped at 200, offset floors at 0, fractions truncate.
    const clamped = normalizeGalleryQuery({ limit: 99_999, offset: -3.7 });
    assert.equal(clamped.limit, 200);
    assert.equal(clamped.offset, 0);
    assert.equal(normalizeGalleryQuery({ limit: 2.9 }).limit, 2);
    // A caller filter must be a valid caller tag.
    assertBridgeError(() => normalizeGalleryQuery({ caller: 'bad caller' }), 'INVALID_PARAMS');
});

test('bridge: v0.9.6 surface composition', async () => {
    const bridge = activateBridge();
    try {
        for (const method of ['generateFromScene', 'listGallery', 'getCard', 'removeCard', 'listPending', 'getCapabilities', 'listTriggers', 'classifyError']) {
            assert.equal(typeof bridge[method], 'function', `bridge.${method} must be a function`);
        }
        // classifyError is the same classifier the pipeline uses internally.
        assert.equal(bridge.classifyError(bridgeError('NO_CONNECTION', 'x')).category, 'config');
        // Frozen: the new surface cannot be monkey-patched either.
        assert.throws(() => { 'use strict'; globalThis.URIS.listGallery = () => {}; });
    } finally {
        deactivateBridge();
    }
});

test('bridge: gallery/recovery/capability reads respect the gate and validation order', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const savedST = globalThis.SillyTavern;
    const bridge = activateBridge();
    try {
        // Gate down (node default): reads reject EXT_DISABLED, callers are
        // still validated FIRST (attribution errors are the consumer's bug).
        await assert.rejects(() => bridge.removeCard('card-1', {}), e => e.code === 'INVALID_CALLER');
        await assert.rejects(() => bridge.listGallery(), e => e.code === 'EXT_DISABLED');
        await assert.rejects(() => bridge.getCard('card-1'), e => e.code === 'EXT_DISABLED');
        await assert.rejects(() => bridge.listPending(), e => e.code === 'EXT_DISABLED');
        await assert.rejects(() => bridge.getCapabilities('conn-x'), e => e.code === 'EXT_DISABLED');
        await assert.rejects(() => bridge.listTriggers(), e => e.code === 'EXT_DISABLED');
        await assert.rejects(() => bridge.generateFromScene({ text: 'x' }, {}), e => e.code === 'INVALID_CALLER');

        state.settings = { enabled: true, bridgeEnabled: true };
        // Validation runs before any store/provider is touched.
        await assert.rejects(() => bridge.getCard('  '), e => e.code === 'INVALID_PARAMS');
        await assert.rejects(() => bridge.getCard(42), e => e.code === 'INVALID_PARAMS');
        await assert.rejects(() => bridge.removeCard('   ', { caller: 'lab' }), e => e.code === 'INVALID_PARAMS');
        await assert.rejects(() => bridge.listGallery({ caller: 'bad caller' }), e => e.code === 'INVALID_PARAMS');
        await assert.rejects(() => bridge.listPending({ caller: 'bad caller' }), e => e.code === 'INVALID_PARAMS');

        // listTriggers: дефолтный реестр, без тел промптов (prefix/suffix не отдаются).
        const triggers = await bridge.listTriggers();
        assert.ok(triggers.some(t => t.id === 'img'));
        const selfie = triggers.find(t => t.id === 'selfie');
        assert.deepEqual(selfie.aliases, ['selfie', 'селфи']);
        assert.equal(selfie.aspect, '9:16');
        for (const forbidden of ['prefix', 'suffix']) {
            assert.ok(!Object.hasOwn(selfie, forbidden), `trigger must not expose ${forbidden}`);
        }

        // listPending: localforage-стаб — пустое хранилище и caller-фильтр.
        globalThis.SillyTavern = { libs: { localforage: { getItem: async () => null } } };
        assert.deepEqual(await bridge.listPending(), []);
        globalThis.SillyTavern = {
            libs: {
                localforage: {
                    getItem: async () => [{
                        kind: 'browserRequest',
                        id: 'ext_lab_a1b2c3d4',
                        requestId: 'ext_lab_a1b2c3d4',
                        status: 'dispatchingUnknown',
                        createdAt: new Date().toISOString(),
                        prompt: 'paysage',
                        connId: 'conn-1',
                        referenceIds: ['r1'],
                    }],
                },
            },
        };
        const all = await bridge.listPending();
        assert.equal(all.length, 1);
        assert.equal(all[0].caller, 'lab');
        assert.equal(all[0].referenceCount, 1);
        assert.equal((await bridge.listPending({ caller: 'lab' })).length, 1);
        assert.equal((await bridge.listPending({ caller: 'other' })).length, 0);

        // getCapabilities: unknown connection → coded NO_CONNECTION.
        globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
        await assert.rejects(() => bridge.getCapabilities('nope-404'), e => e.code === 'NO_CONNECTION');
    } finally {
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: requestId fallback works without crypto.randomUUID (plain-HTTP)', async () => {
    // Regression: the randomToken import once sat inside the module docblock,
    // so on plain-HTTP origins (no crypto.randomUUID) every bridge call died
    // with ReferenceError instead of reaching dispatch.
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const savedCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const realCrypto = globalThis.crypto;
    // Plain-HTTP secure-context-less crypto: getRandomValues exists, randomUUID does not.
    Object.defineProperty(globalThis, 'crypto', {
        value: { getRandomValues: (buf) => realCrypto.getRandomValues(buf) },
        configurable: true,
        writable: true,
    });
    const bridge = activateBridge();
    const savedST = globalThis.SillyTavern;
    // Minimal ST mock so connection lookup returns "not found" → NO_CONNECTION.
    globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        // newRequestId runs before dispatch; without the fallback this rejects
        // with ReferenceError instead of the structured NO_CONNECTION.
        await assert.rejects(
            () => bridge.generate({ prompt: 'x', connectionId: 'conn-404' }, { caller: 'lab' }),
            e => e instanceof UrisBridgeError && e.code === 'NO_CONNECTION',
        );
    } finally {
        state.settings = savedSettings;
        Object.defineProperty(globalThis, 'crypto', savedCrypto);
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: references cap matches the largest provider family limit', () => {
    const ref = () => ({ dataUrl: 'data:image/png;base64,' + 'A'.repeat(16) });
    const nine = normalizeBridgeRequest({ prompt: 'x', references: Array.from({ length: 9 }, ref) });
    assert.equal(nine.references.length, 9);
    try {
        normalizeBridgeRequest({ prompt: 'x', references: Array.from({ length: 15 }, ref) });
        assert.fail('expected INVALID_PARAMS for 15 references');
    } catch (e) {
        assert.ok(e instanceof UrisBridgeError, `expected UrisBridgeError, got ${e?.name}`);
        assert.equal(e.code, 'INVALID_PARAMS');
        assert.match(e.message, /at most 14/);
    }
});

test('bridge: buildPrompt waits in the text lane before any work', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const bridge = activateBridge();
    const savedST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        let release;
        const blocker = enqueueBridgeTextLane(() => new Promise(resolve => { release = resolve; }));
        const pending = bridge.buildPrompt({ text: 'scene', useScene: false, expandMacros: false }, { caller: 'lab' });
        let settled = false;
        pending.catch(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(settled, false, 'buildPrompt must not run while the text lane is busy');
        release();
        // Text-LLM source is unset in the mock — fails after the lane frees.
        await assert.rejects(() => pending);
        await blocker;
    } finally {
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

test('bridge: generateFromScene settles through both lanes (no deadlock)', async () => {
    const { state } = await import('../src/core.js');
    const savedSettings = state.settings;
    const bridge = activateBridge();
    const savedST = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
    try {
        state.settings = { enabled: true, bridgeEnabled: true };
        // Stage 1 fails fast (text-LLM source unset); a lane deadlock would hang instead.
        await assert.rejects(
            () => bridge.generateFromScene({ text: 'scene', useScene: false, expandMacros: false }, { caller: 'lab' }),
        );
    } finally {
        state.settings = savedSettings;
        if (savedST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = savedST;
        deactivateBridge();
        assert.equal(globalThis.URIS, undefined);
    }
});

// @ts-check
// Wire-canvas evidence: remembered gateway downgrades power the pre-send
// warning so the user stops paying twice for a canvas the gateway clamps.
// Live basis (2026-12-17): elysium downgraded 3248x2160 while ddtnew kept it.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function makeInMemoryLFA() {
    const store = new Map();
    return {
        getItem: async k => (store.has(k) ? store.get(k) : null),
        setItem: async (k, v) => { store.set(k, v); },
        removeItem: async k => { store.delete(k); },
        _store: store,
    };
}

let lfa;
let evidence;

beforeEach(async () => {
    lfa = makeInMemoryLFA();
    globalThis.SillyTavern = { libs: { localforage: lfa } };
    evidence = await import('../src/wire-canvas-evidence.js');
    evidence.resetCanvasEvidenceForTests();
});

test('noteCanvasDowngrade persists per connection; hint is sync, TTL-bounded and per-canvas', async () => {
    await evidence.noteCanvasDowngrade({
        connId: 'c1',
        canvas: { width: 3248, height: 2160 },
        expectedMegapixels: 7.02,
        actualMegapixels: 1.57,
    });
    await evidence.noteCanvasDowngrade({
        connId: 'c2',
        canvas: { width: 512, height: 512 },
        expectedMegapixels: 0.26,
        actualMegapixels: 0.26,
    });
    // persisted beyond the process memory
    assert.ok(lfa._store.get('uris_wire_canvas_evidence')?.c1?.['3248x2160'], 'store carries the verdict');

    const hit = evidence.canvasDowngradeHint('c1', { width: 3248, height: 2160 });
    assert.equal(hit.expectedMegapixels, 7.02);
    assert.equal(hit.actualMegapixels, 1.57);
    // other connections and other canvases stay clean
    assert.equal(evidence.canvasDowngradeHint('c2', { width: 3248, height: 2160 }), null);
    assert.equal(evidence.canvasDowngradeHint('c1', { width: 3840, height: 2160 }), null);

    // TTL: a 31-day-old verdict no longer warns
    const old = new Date(Date.now() - evidence.CANVAS_DOWNGRADE_TTL_MS - 1000).toISOString();
    lfa._store.set('uris_wire_canvas_evidence', { c1: { '3248x2160': { at: old, expectedMegapixels: 7.02, actualMegapixels: 1.57 } } });
    evidence.resetCanvasEvidenceForTests();
    await new Promise(r => setTimeout(r, 0)); // warm the mirror from the stale store
    assert.equal(evidence.canvasDowngradeHint('c1', { width: 3248, height: 2160 }), null);
});

test('canvas map stays bounded (oldest verdict evicted at the cap)', async () => {
    for (let i = 0; i < 18; i++) {
        await evidence.noteCanvasDowngrade({
            connId: 'c1',
            canvas: { width: 100 + i, height: 200 + i },
            expectedMegapixels: 1,
            actualMegapixels: 0.5,
        }, { now: () => Date.now() + i * 1000 });
    }
    const entry = evidence.canvasDowngradeHint('c1', { width: 100, height: 200 });
    assert.equal(entry, null, 'the oldest verdict was evicted');
    assert.equal(evidence.canvasDowngradeHint('c1', { width: 117, height: 217 }).actualMegapixels, 0.5, 'newest survives');
});

// Adapter-side integration: a remembered downgrade warns BEFORE the paid POST.
test('openai-images warns pre-send when this connection downgraded the canvas before', async () => {
    const { invokeImageProvider } = await import('../src/image-provider-registry.js');
    await evidence.noteCanvasDowngrade({
        connId: 'conn-7',
        canvas: { width: 3248, height: 2160 },
        expectedMegapixels: 7.02,
        actualMegapixels: 1.57,
    });
    const transport = {
        requestJson: async (url, o) => ({ ok: true, status: 200, json: async () => ({ data: [{ b64_json: 'cG5n' }] }) }),
        requestMultipart: async () => { throw new Error('no'); },
    };
    const result = await invokeImageProvider({
        endpoint: 'https://api.example/v1', apiKey: 'secret',
        connection: { timeoutMs: 4100 },
        route: { contractVersion: 1, generationContract: 'openai-images', modelId: 'gpt-image-2', transport: { bodyKind: 'json' } },
        diagnostic: { connId: 'conn-7' },
        request: { prompt: 'x', aspectRatio: '3:2', imageSize: '4K', references: [] }, transport,
    });
    const pre = result.warnings.find(w => w.feature === 'Размер' && w.details.includes('уже откатывался'));
    assert.ok(pre, 'pre-send downgrade warning present');
    assert.match(pre.details, /3248×2160/);
});

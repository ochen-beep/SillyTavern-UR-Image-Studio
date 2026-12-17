// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { normalizeModelCatalog, matchCatalogModel } = await import('../src/model-catalog.js');

// Fixtures mirror the LIVE NanoGpt image catalog (GET /api/v1/images/models,
// bytes captured 2026-12-16) and the OpenRouter image-catalog descriptor
// shape (docs.openrouter.ai, 2026-12). The catalog probe persists these
// entries as route capabilities, so a lost field is a lost wire parameter.
const NANOGPT_FLARE = {
    id: 'openai/gpt-image-2.5/flare/text-to-image',
    supported_parameters: {
        max_prompt_characters: 32000,
        resolutions: ['1k', '2k', '4k'],
        aspect_ratio: ['1:1', '1:2', '2:1', '1:3', '3:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '9:21', '21:9'],
        quality: ['low', 'medium', 'high', 'xhigh', 'max'],
        max_images: 1,
    },
};
const NANOGPT_DESCRIPTOR_QUALITY = {
    id: 'kitani/morgana-v1.2',
    supported_parameters: {
        quality: { values: ['low', 'medium', 'high'], default: 'medium' },
        resolutions: ['1024x1024'],
    },
};
const OPENROUTER_DESCRIPTOR = {
    id: 'bytedance-seed/seedream-4.5',
    supported_parameters: {
        resolution: { type: 'enum', values: ['1K', '2K', '4K'] },
        seed: { type: 'boolean' },
    },
};
const LEGACY_FLAT = {
    id: 'seedream-4.0',
    supported_parameters: ['resolutions', 'aspect_ratio', 'seed'],
    resolutions: ['2048x2048'],
};

test('live NanoGpt entry: aspect_ratio and flat quality arrays become aspectRatios/qualityValues', () => {
    const { entries } = normalizeModelCatalog({ data: [NANOGPT_FLARE] }, { source: 'nanogpt-image-models', provider: 'nanogpt' });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].aspectRatios, NANOGPT_FLARE.supported_parameters.aspect_ratio);
    assert.deepEqual(entries[0].qualityValues, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(entries[0].imageSizes, ['1k', '2k', '4k']);
    assert.ok(entries[0].supportedParameters.includes('aspect_ratio'));
});

test('typed {values:[…]} descriptor unwraps to the value list', () => {
    const { entries } = normalizeModelCatalog({ data: [NANOGPT_DESCRIPTOR_QUALITY] }, { source: 'nanogpt-image-models', provider: 'nanogpt' });
    assert.deepEqual(entries[0].qualityValues, ['low', 'medium', 'high']);
    assert.deepEqual(entries[0].imageSizes, ['1024x1024']);
});

test('OpenRouter image-catalog descriptors: singular resolution key and boolean seed', () => {
    const { entries } = normalizeModelCatalog({ data: [OPENROUTER_DESCRIPTOR] }, { source: 'nanogpt-image-models', provider: 'nanogpt' });
    assert.deepEqual(entries[0].imageSizes, ['1k', '2k', '4k']);
    assert.ok(entries[0].supportedParameters.includes('resolution'));
    assert.ok(entries[0].supportedParameters.includes('seed'));
    assert.equal(entries[0].aspectRatios, undefined);
});

test('legacy flat supported_parameters list keeps the old normalized shape', () => {
    const { entries } = normalizeModelCatalog({ data: [LEGACY_FLAT] }, { source: 'nanogpt-image-models', provider: 'nanogpt' });
    assert.deepEqual(entries[0].supportedParameters, ['resolutions', 'aspect_ratio', 'seed']);
    assert.deepEqual(entries[0].imageSizes, ['2048x2048']);
    assert.equal(entries[0].aspectRatios, undefined);
});

// Live OpenRouter /api/v1/images/models entry (bytes captured 2026-12-16
// over VPN): top-level output_modalities is an ARRAY OF OBJECTS carrying
// per-modality descriptors, the string lists live in architecture.
const OPENROUTER_LIVE_ENTRY = {
    id: 'google/gemini-nano-banana-3',
    architecture: { input_modalities: ['image', 'text'], output_modalities: ['image', 'text'] },
    // Union across endpoints — the vocabulary the wire clamps against.
    supported_parameters: {
        resolution: { type: 'enum', values: ['1K', '2K', '4K', '8K'] },
        aspect_ratio: { type: 'enum', values: ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'] },
        background: { type: 'enum', values: ['auto', 'transparent', 'opaque'] },
        n: { type: 'range', min: 1, max: 1 },
    },
    output_modalities: [{
        type: 'image',
        supported_parameters: {
            resolution: { type: 'enum', values: ['1K', '2K', '4K', '8K'] },
            aspect_ratio: { type: 'enum', values: ['1:1', '1:4', '1:8', '9:16', '16:9', '21:9'] },
            quality: { type: 'enum', values: ['low', 'medium', 'high'] },
            n: { type: 'integer', min: 1, max: 1 },
        },
        streaming: false,
    }],
};

test('OpenRouter image catalog: per-modality objects count as image output, descriptors parse', () => {
    const { entries } = normalizeModelCatalog(
        { data: [OPENROUTER_LIVE_ENTRY] },
        { source: 'openrouter-image-models', provider: 'openrouter', imageOnly: true },
    );
    assert.equal(entries.length, 1, 'imageOnly must not drop entries whose top-level modalities are objects');
    assert.deepEqual(entries[0].outputModalities, ['image', 'text']);
    assert.deepEqual(entries[0].imageSizes, ['1k', '2k', '4k', '8k']);
    assert.deepEqual(entries[0].aspectRatios, ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9']);
    assert.equal(entries[0].qualityValues, undefined);
});

// ── Pollinations catalog aliases (2026-12-17) ──
// Pollinations moved to publisher/model ids with an `aliases` field; saved
// selections made under the old short ids ('flux', 'nanobanana-2') must keep
// resolving against the canonical entry.

test('boundedEntry preserves string aliases with the list limits', () => {
    const { entries } = normalizeModelCatalog([{
        id: 'black-forest-labs/flux.1-schnell',
        output_modalities: ['image'],
        aliases: ['flux', 42, null, '', 'zimage'],
    }], { imageOnly: true, source: 'pollinations-image-models', provider: 'pollinations' });
    assert.deepEqual(entries[0].aliases, ['flux', 'zimage'], 'non-strings and empties drop, strings survive');

    const many = Array.from({ length: 70 }, (_, i) => `a${i}`);
    const { entries: capped } = normalizeModelCatalog([{ id: 'x/y', output_modalities: ['image'], aliases: many }], { imageOnly: true });
    assert.equal(capped[0].aliases.length, 64, 'aliases truncate at the list cap');
    // no aliases field — none stored
    const { entries: bare } = normalizeModelCatalog([{ id: 'a/b', output_modalities: ['image'] }], { imageOnly: true });
    assert.equal('aliases' in bare[0], false);
});

test('matchCatalogModel resolves by modelId or alias, case-insensitively', () => {
    const meta = [{ modelId: 'black-forest-labs/flux.1-schnell', aliases: ['flux', 'Flux-Schnell'] }];
    assert.equal(matchCatalogModel('black-forest-labs/flux.1-schnell', meta)?.modelId, meta[0].modelId);
    assert.equal(matchCatalogModel('flux', meta)?.modelId, meta[0].modelId, 'saved alias resolves');
    assert.equal(matchCatalogModel('flux-schnell', meta)?.modelId, meta[0].modelId, 'alias case-insensitive');
    assert.equal(matchCatalogModel('BLACK-FOREST-LABS/FLUX.1-SCHNELL', meta)?.modelId, meta[0].modelId);
    assert.equal(matchCatalogModel('unknown', meta), null);
    assert.equal(matchCatalogModel('flux', null), null);
    assert.equal(matchCatalogModel(undefined, meta), null);
});

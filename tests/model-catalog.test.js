// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { normalizeModelCatalog } = await import('../src/model-catalog.js');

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

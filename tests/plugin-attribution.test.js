// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { isAttributionHost, attributionHeaders } from '../src/plugin-attribution.js';
import { state } from '../src/core.js';
import { installStGlobals, mockFetch } from './_helpers.js';

installStGlobals();

const { fetchImageRoute } = await import('../src/image-transport.js');

function jsonRoute() {
    return {
        id: 'route_test',
        generationContract: 'naistera',
        transport: { bodyKind: 'json', directCors: 'preferred' },
    };
}

test('attribution host gate matches aniworldai and its subdomains only', () => {
    assert.equal(isAttributionHost('https://novelai.api.aniworldai.org/v1/images/generations'), true);
    assert.equal(isAttributionHost('https://aniworldai.org/api/generate'), true);
    assert.equal(isAttributionHost('https://ANIWORLDAI.ORG/'), true);
    // suffix without the dot is a different domain
    assert.equal(isAttributionHost('https://notaniworldai.org/'), false);
    assert.equal(isAttributionHost('https://api.openai.com/v1/models'), false);
    assert.equal(isAttributionHost('https://naistera.org/api/generate'), false);
    assert.equal(isAttributionHost('not a url'), false);
    assert.equal(isAttributionHost(''), false);
});

test('attribution headers carry name/version on aniworldai hosts and respect the toggle', () => {
    const previous = state.settings;
    try {
        state.settings = { sendPluginName: true };
        const headers = attributionHeaders('https://novelai.api.aniworldai.org/api/generate');
        assert.match(headers['X-Title'], /^UR-Image-Studio\//);
        assert.equal(Object.keys(attributionHeaders('https://api.openai.com/v1/images/generations')).length, 0);
        state.settings = { sendPluginName: false };
        assert.deepEqual(attributionHeaders('https://novelai.api.aniworldai.org/api/generate'), {});
        // missing settings (pre-loadSettings) behaves as default-on
        state.settings = null;
        assert.match(attributionHeaders('https://novelai.api.aniworldai.org/api/generate')['X-Title'], /^UR-Image-Studio\//);
    } finally {
        state.settings = previous;
    }
});

test('fetchImageRoute stamps X-Title on aniworldai dispatches only', async () => {
    const calls = [];
    const restore = mockFetch((url, options) => {
        calls.push({ url, headers: options.headers });
        return { ok: true, status: 200 };
    });
    const previous = state.settings;
    state.settings = { sendPluginName: true };
    try {
        await fetchImageRoute('https://novelai.api.aniworldai.org/api/generate', {
            method: 'POST',
            headers: { Authorization: 'Bearer aw_key', 'Content-Type': 'application/json' },
            body: '{}',
        }, jsonRoute(), 1000);
        await fetchImageRoute('https://naistera.org/api/generate', {
            method: 'POST',
            headers: { Authorization: 'Bearer key', 'Content-Type': 'application/json' },
            body: '{}',
        }, jsonRoute(), 1000);
        assert.match(calls[0].headers['X-Title'], /^UR-Image-Studio\//);
        assert.equal(calls[1].headers['X-Title'], undefined);
    } finally {
        state.settings = previous;
        restore();
    }
});

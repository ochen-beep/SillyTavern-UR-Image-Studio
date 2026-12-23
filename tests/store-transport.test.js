// @ts-check
/**
 * Storage transport: the four SillyTavern user-files routes the engine uses
 * (list / read / upload / delete) and the two test fakes that serve them.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeUserFileServer, mockFetch } from './_helpers.js';

function stubSt(extensionSettings = {}) {
    const saved = globalThis.SillyTavern;
    globalThis.SillyTavern = {
        getContext: () => ({
            extensionSettings,
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            saveSettingsDebounced: () => {},
        }),
    };
    return () => {
        if (saved === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = saved;
    };
}

/** Wraps a test body so it runs against a fresh fake server; returns the test function. */
function withServer(hooks, fn) {
    return async () => {
        const server = makeUserFileServer(hooks);
        const savedFetch = globalThis.fetch;
        const restoreSt = stubSt();
        globalThis.fetch = server.fetch;
        try { await fn(server); } finally {
            globalThis.fetch = savedFetch;
            restoreSt();
        }
    };
}

// ── Fakes ──

test('fake server: POST /api/files/list returns the file names carrying the prefix', withServer({}, async (server) => {
    server.serverFiles.set('uris_cards_p0000.json', '{}');
    server.serverFiles.set('uris_cards_p0001.json', '{}');
    server.serverFiles.set('uris_refs_p0000.json', '{}');
    const res = await fetch('/api/files/list', { method: 'POST', body: JSON.stringify({ prefix: 'uris_cards_p' }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), ['uris_cards_p0000.json', 'uris_cards_p0001.json']);
    const all = await fetch('/api/files/list', { method: 'POST', body: '{}' });
    assert.equal((await all.json()).length, 3);
}));

test('fake server: hooks.list overrides the list answer', withServer({ list: () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' }) }, async () => {
    const res = await fetch('/api/files/list', { method: 'POST', body: JSON.stringify({ prefix: 'x' }) });
    assert.equal(res.status, 404);
}));

test('fake server: POST /api/files/delete removes the file and answers 404 for an unknown one', withServer({}, async (server) => {
    server.serverFiles.set('uris_cards_p0000.json', '{}');
    const ok = await fetch('/api/files/delete', { method: 'POST', body: JSON.stringify({ path: 'user/files/uris_cards_p0000.json' }) });
    assert.equal(ok.status, 200);
    assert.equal(server.serverFiles.has('uris_cards_p0000.json'), false);
    assert.deepEqual(server.deletes, ['uris_cards_p0000.json']);
    const missing = await fetch('/api/files/delete', { method: 'POST', body: JSON.stringify({ path: 'user/files/uris_cards_p0000.json' }) });
    assert.equal(missing.status, 404);
}));

test('global mockFetch: list and delete work over its stub map', async () => {
    const restoreFetch = mockFetch(null);
    const restoreSt = stubSt();
    try {
        await fetch('/api/files/upload', { method: 'POST', body: JSON.stringify({ name: 'uris_sys_p0000.json', data: Buffer.from('{}').toString('base64') }) });
        const res = await fetch('/api/files/list', { method: 'POST', body: JSON.stringify({ prefix: 'uris_sys_p' }) });
        assert.deepEqual(await res.json(), ['uris_sys_p0000.json']);
        await fetch('/api/files/delete', { method: 'POST', body: JSON.stringify({ path: 'user/files/uris_sys_p0000.json' }) });
        const after = await fetch('/api/files/list', { method: 'POST', body: JSON.stringify({ prefix: 'uris_sys_p' }) });
        assert.deepEqual(await after.json(), []);
    } finally {
        restoreSt();
        restoreFetch();
    }
});

// ── Transport ──

test('transport: listFiles filters nothing and returns the server list; 404 means "no endpoint"', withServer({}, async (server) => {
    const { listFiles } = await import('../src/store/transport.js');
    server.serverFiles.set('uris_a_p0000.json', '{}');
    assert.deepEqual(await listFiles('uris_a_p'), ['uris_a_p0000.json']);
}));

test('transport: listFiles answers null on 404 and flags a non-array answer as malformed', async () => {
    const { listFiles } = await import('../src/store/transport.js');
    const restoreSt = stubSt();
    const savedFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
        assert.equal(await listFiles('uris_a_p'), null);
        globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
        await assert.rejects(listFiles('uris_a_p'), err => err?.code === 'malformed');
    } finally {
        globalThis.fetch = savedFetch;
        restoreSt();
    }
});

test('transport: readFile returns the text, null on 404, throws otherwise', withServer({}, async (server) => {
    const { readFile } = await import('../src/store/transport.js');
    server.serverFiles.set('uris_a_p0000.json', '{"v":2}');
    assert.equal(await readFile('uris_a_p0000.json'), '{"v":2}');
    assert.equal(await readFile('uris_a_p0009.json'), null);
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    await assert.rejects(readFile('uris_a_p0000.json'), /500/);
}));

test('transport: uploadFile writes base64 content and throws on a failed upload', withServer({}, async (server) => {
    const { uploadFile, textToBase64 } = await import('../src/store/transport.js');
    await uploadFile('uris_a_p0000.json', textToBase64('{"v":2}'));
    assert.equal(server.serverFiles.get('uris_a_p0000.json'), '{"v":2}');
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    await assert.rejects(uploadFile('uris_a_p0000.json', 'e30='), /500/);
}));

test('transport: deleteFile is true on success and on an already-missing file, false on other refusals', withServer({}, async (server) => {
    const { deleteFile } = await import('../src/store/transport.js');
    server.serverFiles.set('uris_a_p0000.json', '{}');
    assert.equal(await deleteFile('uris_a_p0000.json'), true);
    assert.equal(await deleteFile('uris_a_p0000.json'), true);
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    assert.equal(await deleteFile('uris_a_p0000.json'), false);
}));

test('transport: textToBase64 is UTF-8 safe and stHeaders carries the request headers plus JSON', async () => {
    const { textToBase64, stHeaders, KEEPALIVE_BODY_LIMIT } = await import('../src/store/transport.js');
    assert.equal(Buffer.from(textToBase64('привет, мир'), 'base64').toString('utf8'), 'привет, мир');
    const restoreSt = stubSt();
    try {
        assert.deepEqual(stHeaders(), { 'X-CSRF-Token': 'test', 'Content-Type': 'application/json' });
    } finally { restoreSt(); }
    assert.equal(KEEPALIVE_BODY_LIMIT, 60 * 1024);
});

test('transport: onUploaded tells its listeners the name of every file that reached the server, and nothing on a failure', async () => {
    const { onUploaded, uploadFile, textToBase64 } = await import('../src/store/transport.js');
    const seen = [];
    onUploaded((name) => { seen.push(name); });
    const restoreSt = stubSt();
    const savedFetch = globalThis.fetch;
    try {
        const server = makeUserFileServer();
        globalThis.fetch = server.fetch;
        await uploadFile('uris_heard_p0000.json', textToBase64('{}'));
        assert.deepEqual(seen.slice(-1), ['uris_heard_p0000.json']);
        globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
        await assert.rejects(uploadFile('uris_missed_p0000.json', 'e30='));
        assert.equal(seen.includes('uris_missed_p0000.json'), false, 'a failed upload is not announced');
    } finally {
        globalThis.fetch = savedFetch;
        restoreSt();
    }
});

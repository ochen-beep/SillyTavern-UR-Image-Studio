// @ts-check
/**
 * The daily silent care (src/data-care.js runDailyCare): at most one run per
 * 24 h per browser, candidates are unreferenced blobs, a candidate is deleted
 * only after it was already a candidate at the previous run — plus the
 * clean-hook uninstall walking the server listing instead of name ranges.
 * Same shape as tests/store-shield.test.js: a stubbed SillyTavern context, a
 * fake user-files server and an in-memory localStorage.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installStGlobals, makeUserFileServer } from './_helpers.js';

installStGlobals();

const { runDailyCare, uninstallData, cleanAllData } = await import('../src/data-care.js');
const { rebuildShield } = await import('../src/store/shield.js');
const { registerFileStoreForDiagnostics, resetFileStoresForTests } = await import('../src/file-store.js');

const DAY = 24 * 60 * 60 * 1000;

/** In-memory localStorage installed for one test; the returned fn restores. */
function useMemoryLocalStorage() {
    const values = new Map();
    globalThis.localStorage = {
        getItem: (k) => (values.has(k) ? values.get(k) : null),
        setItem: (k, v) => { values.set(k, String(v)); },
        removeItem: (k) => { values.delete(k); },
    };
    return () => { delete globalThis.localStorage; };
}

/** ST context stub; the counter collects saveSettingsDebounced calls. */
function stubST() {
    const extensionSettings = {};
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        saveSettingsDebounced: () => {},
    });
    return { extensionSettings };
}

/** Fake server as globalThis.fetch; the returned fn restores fetch. */
function serve(server) {
    globalThis.fetch = server.fetch;
    return () => { delete globalThis.fetch; };
}

test('runDailyCare: the first run only records candidates; the second run after ≥ 24 h deletes them', async () => {
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_ref_dead.png', 'bytes');
    const deps = { refs: async () => [], cards: async () => [] };
    try {
        const first = await runDailyCare({ now: 1_000_000 }, deps);
        assert.deepEqual(first, { ran: true, deleted: [], candidates: 1 });
        assert.deepEqual(server.deletes, [], 'первый запуск ничего не удаляет');
        assert.equal(globalThis.localStorage.getItem('uris_care_seen'), '["uris_ref_dead.png"]');
        assert.equal(globalThis.localStorage.getItem('uris_care_at'), String(1_000_000));
        assert.ok(server.serverFiles.has('uris_ref_dead.png'));

        const second = await runDailyCare({ now: 1_000_000 + DAY + 1 }, deps);
        assert.deepEqual(second, { ran: true, deleted: ['uris_ref_dead.png'], candidates: 1 });
        assert.deepEqual(server.deletes, ['uris_ref_dead.png']);
        assert.ok(!server.serverFiles.has('uris_ref_dead.png'));
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: a run inside the 24 h window does nothing — no listing, no writes', async () => {
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_ref_dead.png', 'bytes');
    try {
        const deps = { refs: async () => [], cards: async () => [] };
        await runDailyCare({ now: 5_000_000 }, deps);

        let listed = false;
        const spy = { ...deps, listFiles: async () => { listed = true; return ['uris_ref_dead.png']; } };
        const inside = await runDailyCare({ now: 5_000_000 + 3_600_000 }, spy);
        assert.deepEqual(inside, { ran: false, deleted: [], candidates: 0 });
        assert.equal(listed, false, 'внутри окна даже перечень не запрашивается');
        assert.equal(globalThis.localStorage.getItem('uris_care_at'), String(5_000_000));
        assert.equal(globalThis.localStorage.getItem('uris_care_seen'), '["uris_ref_dead.png"]');
        assert.deepEqual(server.deletes, []);
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: a blob a live record points at is never a candidate', async () => {
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_ref_live.jpeg', 'bytes');
    const deps = {
        refs: async () => [{ id: 'r1', imagePath: 'user/files/uris_ref_live.jpeg', thumbPath: null }],
        cards: async () => [],
    };
    try {
        const first = await runDailyCare({ now: 1_000_000 }, deps);
        const second = await runDailyCare({ now: 1_000_000 + DAY + 1 }, deps);
        assert.deepEqual(first, { ran: true, deleted: [], candidates: 0 });
        assert.deepEqual(second, { ran: true, deleted: [], candidates: 0 });
        assert.ok(server.serverFiles.has('uris_ref_live.jpeg'));
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: names classify does not know are never candidates', async () => {
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_templates.backup-pre-20261223.json', 'bytes');
    const deps = { refs: async () => [], cards: async () => [] };
    try {
        const first = await runDailyCare({ now: 1_000_000 }, deps);
        const second = await runDailyCare({ now: 1_000_000 + DAY + 1 }, deps);
        assert.equal(first.candidates, 0);
        assert.equal(second.candidates, 0);
        assert.deepEqual(server.deletes, [], 'неизвестное uris_* имя не удаляется никогда');
        assert.ok(server.serverFiles.has('uris_templates.backup-pre-20261223.json'));
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: a failed delete is not retried this run and stays a candidate', async () => {
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_ref_stuck.png', 'bytes');
    const deps = { refs: async () => [], cards: async () => [] };
    try {
        await runDailyCare({ now: 1_000_000 }, deps);

        const refused = await runDailyCare({ now: 1_000_000 + DAY + 1 }, { ...deps, deleteFile: async () => false });
        assert.deepEqual(refused, { ran: true, deleted: [], candidates: 1 });
        assert.ok(server.serverFiles.has('uris_ref_stuck.png'));
        assert.equal(globalThis.localStorage.getItem('uris_care_seen'), '["uris_ref_stuck.png"]',
            'неудачное удаление остаётся кандидатом на следующий запуск');

        const third = await runDailyCare({ now: 1_000_000 + 2 * DAY + 1 }, deps);
        assert.deepEqual(third.deleted, ['uris_ref_stuck.png']);
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: an unavailable listing changes nothing and leaves the clock alone', async () => {
    const restoreLS = useMemoryLocalStorage();
    const restoreFetch = serve(makeUserFileServer());
    try {
        const nothing = await runDailyCare({ now: 1_000_000 }, { listFiles: async () => null, refs: async () => [], cards: async () => [] });
        assert.deepEqual(nothing, { ran: false, deleted: [], candidates: 0 });
        assert.equal(globalThis.localStorage.getItem('uris_care_at'), null);
        assert.equal(globalThis.localStorage.getItem('uris_care_seen'), null);

        await assert.rejects(
            () => runDailyCare({ now: 1_000_000 }, { listFiles: async () => { throw new Error('tavern down'); }, refs: async () => [], cards: async () => [] }),
            /tavern down/,
        );
        assert.equal(globalThis.localStorage.getItem('uris_care_at'), null, 'сбой перечня не двигает часы');
    } finally { restoreFetch(); restoreLS(); }
});

test('uninstallData: stores frozen first, every listed uris_* name deleted (no name probing), legacy folders wiped, shield cleared', async () => {
    const st = stubST();
    const imageFolders = { URIS_Refs: ['legacy-ref.png'], URIS_Thumbs: ['legacy-thumb.webp'] };
    const imageDeletes = [];
    const server = makeUserFileServer({
        fallback: (u, options) => {
            // A fallback set on the fake server owns the delete route itself
            // (the built-in bookkeeping is bypassed) — perform it here.
            if (u === '/api/files/delete') {
                const name = String(JSON.parse(options.body).path ?? '').replace(/^user\/files\//, '');
                server.serverFiles.delete(name);
                server.deletes.push(name);
                return { ok: true, status: 200, json: async () => ({}) };
            }
            if (u === '/api/images/list') {
                const body = JSON.parse(options.body);
                return { ok: true, status: 200, json: async () => imageFolders[body.folder] ?? [] };
            }
            if (u === '/api/images/delete') {
                imageDeletes.push(JSON.parse(options.body).path);
                return { ok: true, status: 200, json: async () => ({}) };
            }
            return null;
        },
    });
    const owned = ['uris_cards_p0000.json', 'uris_templates.json', 'uris_refs_shard_s0007.json', 'uris_thumb_x.webp'];
    for (const name of owned) server.serverFiles.set(name, 'bytes');
    const restoreFetch = serve(server);

    // Freeze-first order: suspend must precede the first delete call.
    const events = [];
    registerFileStoreForDiagnostics({ label: 'care-suspend-test', suspend: () => { events.push('suspend'); } });

    try {
        await rebuildShield({ refs: async () => [], cards: async () => [] });
        assert.ok(Object.hasOwn(st.extensionSettings.character_attachments, 'URIS Storage'));

        const rawFetch = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
            if (String(url) === '/api/files/delete') events.push('delete');
            return rawFetch(url, options);
        };
        const { files, images } = await uninstallData();

        assert.equal(events[0], 'suspend', 'сторы замораживаются до первого удаления');
        assert.equal(events.filter(e => e === 'delete').length, owned.length);
        assert.equal(files, owned.length, 'ровно по одному удалению на перечисленный файл — без перебора имён');
        assert.deepEqual([...server.serverFiles.keys()], [], 'каждое uris_* имя из перечня стёрто');
        assert.equal(images, 2, 'картинки двух legacy-папок удалены');
        assert.deepEqual(imageDeletes.sort(), [
            'user/images/URIS_Refs/legacy-ref.png',
            'user/images/URIS_Thumbs/legacy-thumb.webp',
        ]);
        assert.equal(Object.hasOwn(st.extensionSettings.character_attachments, 'URIS Storage'), false,
            'ключ щита стёрт');
    } finally {
        resetFileStoresForTests();
        restoreFetch();
    }
});

test('cleanAllData stays the historical clean-hook name and returns the {files, images} counts', async () => {
    const st = stubST();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_templates.json', 'bytes');
    try {
        const { files, images } = await cleanAllData();
        assert.equal(files, 1);
        assert.equal(images, 0);
        assert.deepEqual([...server.serverFiles.keys()], []);
    } finally { restoreFetch(); }
});

test('runDailyCare: without an injected clock the second run of the same day does nothing', async () => {
    // Regression (2026-12-23, seen live): the default clock was stored as the
    // function's source text, so the 24 h gate never held and the care ran on
    // every page load — deleting the candidates on the second load.
    const restoreLS = useMemoryLocalStorage();
    const server = makeUserFileServer();
    const restoreFetch = serve(server);
    server.serverFiles.set('uris_ref_dead.png', 'bytes');
    const deps = { refs: async () => [], cards: async () => [] };
    try {
        assert.equal((await runDailyCare({}, deps)).ran, true);
        const storedAt = Number(globalThis.localStorage.getItem('uris_care_at'));
        assert.ok(Number.isFinite(storedAt) && Math.abs(Date.now() - storedAt) < 60_000,
            'the run time is stored as a number');
        assert.deepEqual(await runDailyCare({}, deps), { ran: false, deleted: [], candidates: 0 });
        assert.deepEqual(server.deletes, [], 'a second run on the same day deletes nothing');
    } finally { restoreFetch(); restoreLS(); }
});

test('runDailyCare: does nothing while the record stores have not loaded — their empty mirror must not orphan every blob', async () => {
    // A store that did not load reads as "no records": under that every blob
    // looks unreferenced. Nothing may be recorded or deleted until both
    // record stores are in file mode. Keep this test last: it leaves the
    // module stores unloaded.
    const restoreLS = useMemoryLocalStorage();
    stubST();
    const { resetGalleryStoreForTests } = await import('../src/gallery-index.js');
    const { resetRefStoreForTests } = await import('../src/refs-library.js');
    resetGalleryStoreForTests();
    resetRefStoreForTests();
    // Any storage request answers "not a list": an unloaded store stays so.
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
    const deleted = [];
    try {
        const result = await runDailyCare({ now: 1_000_000 }, {
            listFiles: async () => ['uris_ref_live.png'],
            deleteFile: async name => { deleted.push(name); return true; },
        });
        assert.deepEqual(result, { ran: false, deleted: [], candidates: 0 });
        assert.equal(globalThis.localStorage.getItem('uris_care_seen'), null, 'no candidate was recorded');
        assert.deepEqual(deleted, []);
    } finally { delete globalThis.fetch; restoreLS(); }
});

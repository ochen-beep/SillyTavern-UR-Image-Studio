// @ts-check
/**
 * The Data Maid shield as a derivative of data (src/store/shield.js): rebuilt
 * from the user-files listing and the live records, written back with a single
 * debounced settings save only when the set differs, wiped by the clean hook.
 * Also: the orphan sweep reporting user/files blobs through the same listing
 * and the same live-record rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeUserFileServer } from './_helpers.js';

/** ST context stub; the array collects every saveSettingsDebounced call. */
function stubST(extensionSettings = {}) {
    let saves = 0;
    globalThis.SillyTavern = {
        getContext: () => ({
            extensionSettings,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            saveSettingsDebounced: () => { saves++; },
        }),
    };
    return { extensionSettings, saved: () => saves };
}

const { rebuildShield, clearShield } = await import('../src/store/shield.js');
const { cleanAllData, findOrphanRefFiles } = await import('../src/data-care.js');

test('rebuildShield: store documents, shard files and corrupt copies are protected; unreferenced blobs and unknown names are not', async () => {
    const st = stubST();
    const result = await rebuildShield({
        listFiles: async () => [
            'uris_refs_shard_s0000.json',                 // another shard file
            'uris_gallery_shard_s0000.json',              // shard file
            'uris_templates.json',                        // single-document store
            'uris_templates.json.corrupt',                // parked corrupt copy
            'uris_ref_live.jpeg',                         // blob a ref points at
            'uris_ref_dead.png',                          // blob nobody points at
            'uris_thumb_live.webp',                       // blob a card thumb points at
            'uris_templates.backup-pre-20261223.json',    // hand-made, classify → unknown
        ],
        refs: async () => [{ id: 'r1', imagePath: 'user/files/uris_ref_live.jpeg', thumbPath: null }],
        cards: async () => [{ id: 'c1', imagePath: 'user/images/Seraphina/uris_abc.jpg', thumbPath: 'user/files/uris_thumb_live.webp' }],
    });
    assert.deepEqual(result, { changed: true, entries: 6 });
    const urls = st.extensionSettings.character_attachments['URIS Storage'].map(e => e.url);
    for (const must of [
        'user/files/uris_refs_shard_s0000.json',
        'user/files/uris_gallery_shard_s0000.json',
        'user/files/uris_templates.json',
        'user/files/uris_templates.json.corrupt',
        'user/files/uris_ref_live.jpeg',
        'user/files/uris_thumb_live.webp',
    ]) {
        assert.ok(urls.includes(must), `миссинг в щите: ${must}`);
    }
    assert.equal(urls.includes('user/files/uris_ref_dead.png'), false, 'блоб без живой записи не защищается');
    assert.equal(urls.includes('user/files/uris_templates.backup-pre-20261223.json'), false, 'unknown имена не трогаются');
    assert.equal(st.saved(), 1);
});

test('rebuildShield: unchanged set is free; every real change costs exactly one save', async () => {
    const st = stubST();
    const names = ['uris_templates.json'];
    const deps = { listFiles: async () => names, refs: async () => [], cards: async () => [] };

    const first = await rebuildShield(deps);
    assert.equal(first.changed, true);
    assert.equal(st.saved(), 1);

    const second = await rebuildShield(deps);
    assert.equal(second.changed, false);
    assert.equal(st.saved(), 1, 'то же множество — ни одного лишнего сохранения');

    names.push('uris_refs_shard_s0001.json');
    const third = await rebuildShield(deps);
    assert.equal(third.changed, true);
    assert.equal(third.entries, 2);
    assert.equal(st.saved(), 2, 'изменение множества — ровно одно сохранение');
});

test('rebuildShield: legacy entry shapes are rewritten to {url} only', async () => {
    const st = stubST();
    st.extensionSettings.character_attachments = {
        'URIS Storage': [{ name: 'old.jpg', url: 'user/files/uris_templates.json' }],
    };
    const result = await rebuildShield({
        listFiles: async () => ['uris_templates.json'],
        refs: async () => [],
        cards: async () => [],
    });
    assert.equal(result.changed, true);
    assert.deepEqual(st.extensionSettings.character_attachments['URIS Storage'], [{ url: 'user/files/uris_templates.json' }]);
});

test('cleanAllData drops the shield key entirely and saves once', async () => {
    const st = stubST();
    await rebuildShield({
        listFiles: async () => ['uris_templates.json'],
        refs: async () => [],
        cards: async () => [],
    });
    assert.ok(Object.hasOwn(st.extensionSettings.character_attachments, 'URIS Storage'));
    const savesBefore = st.saved();

    const savedFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
        const u = String(url);
        // The clean hook deletes straight from the listing (no name walk).
        if (u === '/api/files/list') return { ok: true, status: 200, json: async () => ['uris_templates.json'] };
        if (u === '/api/files/delete') {
            const path = String(JSON.parse(options.body).path);
            return { ok: path.includes('uris_templates'), status: 200 };
        }
        if (u === '/api/images/list') return { ok: true, status: 200, json: async () => [] };
        return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
        await cleanAllData();
    } finally { globalThis.fetch = savedFetch; }

    assert.equal(Object.hasOwn(st.extensionSettings.character_attachments, 'URIS Storage'), false);
    assert.ok(st.saved() > savesBefore, 'удаление ключа должно доехать до настроек');
});

test('findOrphanRefFiles: user/files blobs come from the listing — dead blob reported, live-recеrd-referenced blobs spared', async () => {
    const orphans = await findOrphanRefFiles({
        listFolder: async () => [],
        listFiles: async () => ['uris_ref_dead.png', 'uris_ref_live.jpeg', 'uris_thumb_card.webp'],
        refs: async () => [{ imagePath: 'user/files/uris_ref_live.jpeg', thumbPath: null }],
        cards: async () => [{ thumbPath: 'user/files/uris_thumb_card.webp' }],
    });
    assert.deepEqual(orphans, ['user/files/uris_ref_dead.png']);
});

test('rebuildShield: keeps the previous list while the record stores have not loaded', async () => {
    // A store that did not load reads as "no records": rebuilding under that
    // would drop every blob from the shield and hand it to the Data Maid.
    // Keep this test last: it leaves the module stores unloaded.
    const st = stubST();
    const previous = [{ url: 'user/files/uris_ref_live.png' }, { url: 'user/files/uris_gallery_shard_s0000.json' }];
    st.extensionSettings.character_attachments = { 'URIS Storage': previous.map(e => ({ ...e })) };
    const { resetGalleryStoreForTests } = await import('../src/gallery-index.js');
    const { resetRefStoreForTests } = await import('../src/refs-library.js');
    resetGalleryStoreForTests();
    resetRefStoreForTests();
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
    try {
        const result = await rebuildShield({ listFiles: async () => ['uris_ref_live.png', 'uris_gallery_shard_s0000.json'] });
        assert.deepEqual(result, { changed: false, entries: 0 });
        assert.deepEqual(st.extensionSettings.character_attachments['URIS Storage'], previous, 'the previous shield is untouched');
        assert.equal(st.saved(), 0, 'no settings save');
    } finally { delete globalThis.fetch; }
});

test('a blob uploaded during the session joins the shield after a short burst delay, without a reload', async () => {
    // Uploading a blob (thumbnail, reference image) must protect it the way the
    // old per-upload registry did: the Data Maid may run in this same session.
    const st = stubST();
    const server = makeUserFileServer();
    globalThis.fetch = server.fetch;
    const { resetGalleryStoreForTests, ensureGalleryStoreReady } = await import('../src/gallery-index.js');
    const { resetRefStoreForTests, ensureRefsStoreReady } = await import('../src/refs-library.js');
    const { onUploaded } = await import('../src/store/transport.js');
    const { scheduleShieldRebuild } = await import('../src/store/shield.js');
    const { uploadNamedUserFile } = await import('../src/user-files-storage.js');
    resetGalleryStoreForTests();
    resetRefStoreForTests();
    server.serverFiles.set('uris_gallery_shard_s0000.json', JSON.stringify({
        v: 1, kind: 'shard', store: 'gallery', id: 's0000',
        records: [{ id: 'c1', imagePath: 'user/images/Seraphina/uris_abc.jpg', thumbPath: 'user/files/uris_thumb_new.webp', createdAt: 1 }],
    }));
    const unlisten = onUploaded(() => scheduleShieldRebuild());
    try {
        assert.equal(await ensureGalleryStoreReady(), 'file');
        assert.equal(await ensureRefsStoreReady(), 'file');
        await uploadNamedUserFile('uris_thumb_new.webp', 'ZmFrZQ==');
        await new Promise(resolve => setTimeout(resolve, 2300));
        const urls = (st.extensionSettings.character_attachments['URIS Storage'] ?? []).map(e => e.url);
        assert.ok(urls.includes('user/files/uris_thumb_new.webp'), 'the fresh blob is in the shield');
        assert.ok(urls.includes('user/files/uris_gallery_shard_s0000.json'), 'and so is its shard file');
    } finally { unlisten(); delete globalThis.fetch; resetGalleryStoreForTests(); resetRefStoreForTests(); }
});

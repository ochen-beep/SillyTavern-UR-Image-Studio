// @ts-check
// Orphan sweep: report-only listing of URIS image files no live record points
// at; deletion counts successes and tolerates already-gone files.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installStGlobals, mockFetch } from './_helpers.js';

installStGlobals();
globalThis.SillyTavern.getContext = () => ({ getRequestHeaders: () => ({}) });

const { deleteOrphanFiles, findOrphanRefFiles } = await import('../src/data-care.js');

test('the sweep reports only files no live record points at', async () => {
    const orphans = await findOrphanRefFiles({
        listFolder: async (folder) => folder === 'URIS_Refs'
            ? ['user/images/URIS_Refs/used.png', 'user/images/URIS_Refs/orphan.png']
            : ['user/images/URIS_Thumbs/used-thumb.webp', 'user/images/URIS_Thumbs/lost-thumb.webp'],
        listFiles: async () => [],
        refs: async () => [{ id: 'r1', imagePath: 'user/images/URIS_Refs/used.png', thumbPath: 'user/images/URIS_Thumbs/used-thumb.webp' }],
        cards: async () => [],
    });
    assert.deepEqual(orphans, [
        'user/images/URIS_Refs/orphan.png',
        'user/images/URIS_Thumbs/lost-thumb.webp',
    ], 'used files stay, orphans surface');
});

test('the referenced set includes gallery card thumbnails', async () => {
    const orphans = await findOrphanRefFiles({
        listFolder: async (folder) => folder === 'URIS_Refs'
            ? []
            : ['user/images/URIS_Thumbs/kept.webp', 'user/images/URIS_Thumbs/lost.webp'],
        listFiles: async () => [],
        refs: async () => [],
        cards: async () => [{ id: 'c1', thumbPath: 'user/images/URIS_Thumbs/kept.webp' }],
    });
    assert.deepEqual(orphans, ['user/images/URIS_Thumbs/lost.webp']);
});

test('the sweep includes user/files blobs via the directory listing, not a registry', async () => {
    const orphans = await findOrphanRefFiles({
        listFolder: async () => [],
        listFiles: async () => ['uris_ref_dead.png', 'uris_thumb_live.webp', 'uris_templates.json', 'uris_gallery_shard_s0000.json'],
        refs: async () => [],
        cards: async () => [{ thumbPath: 'user/files/uris_thumb_live.webp' }],
    });
    // Мёртвый блоб — сирота; блоб под живой карточкой спасён; не-блобы
    // (store-файлы) в своп бинарников не попадают вовсе.
    assert.deepEqual(orphans, ['user/files/uris_ref_dead.png']);
});

test('deleteOrphanFiles counts deletes and tolerates already-gone files', async () => {
    const restore = mockFetch((url, options) => {
        if (String(url) === '/api/images/delete') {
            const body = JSON.parse(options.body);
            return body.path.includes('gone') ? { ok: false, status: 404 } : { ok: true, status: 200 };
        }
        throw new Error(`unexpected ${url}`);
    });
    try {
        const deleted = await deleteOrphanFiles(['user/images/URIS_Refs/a.png', 'user/images/URIS_Refs/gone.png']);
        assert.equal(deleted, 2, '404 means the target state (gone) is reached');
    } finally { restore(); }
});

// The blind `s0000`… name walk (deleteUserFiles) is gone (storage
// unification, block 4): the clean hook deletes straight from the
// /api/files/list enumeration instead — covered in tests/store-care.test.js.

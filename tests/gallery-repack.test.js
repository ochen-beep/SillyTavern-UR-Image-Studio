// @ts-check
/**
 * Gallery shard size: a card change uploads a small shard (about 50 cards),
 * and shards written by older builds are repacked once at startup.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { makeUserFileServer } from './_helpers.js';

const PREFIX = 'uris_gallery_shard_';
const shardName = n => `${PREFIX}s${String(n).padStart(4, '0')}.json`;
let fileServer;

beforeEach(async () => {
    fileServer = makeUserFileServer();
    globalThis.SillyTavern = {
        getContext: () => ({
            extensionSettings: {},
            getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
            saveSettingsDebounced: () => {},
        }),
    };
    globalThis.toastr = { error() {} };
    globalThis.fetch = fileServer.fetch;
    const { resetGalleryStoreForTests } = await import('../src/gallery-index.js');
    resetGalleryStoreForTests();
});

const card = i => ({ id: `c${String(i).padStart(3, '0')}`, imagePath: `user/images/Seraphina/uris_c${i}.png`, prompt: 'p', createdAt: 1000 + i, updatedAt: 1000 + i });

function putShard(n, cards) {
    fileServer.serverFiles.set(shardName(n), JSON.stringify({ v: 1, kind: 'shard', store: 'gallery', id: `s${String(n).padStart(4, '0')}`, records: cards }));
}

function readShards() {
    return [...fileServer.serverFiles.keys()]
        .filter(n => n.startsWith(PREFIX))
        .sort()
        .map(n => ({ name: n, count: JSON.parse(fileServer.serverFiles.get(n)).records.length, ids: JSON.parse(fileServer.serverFiles.get(n)).records.map(r => r.id) }));
}

test('a shard of 300 cards is repacked once into shards of at most 50, all cards kept', async () => {
    const cards = Array.from({ length: 300 }, (_, i) => card(i));
    putShard(0, [...cards].reverse());
    const gallery = await import('../src/gallery-index.js');
    assert.equal(gallery.GALLERY_SHARD_TARGET, 50);
    assert.equal(gallery.GALLERY_REPACK_MAX_SHARD, 150);

    assert.equal(await gallery.ensureGalleryStoreReady(), 'file');
    const shards = readShards();
    assert.equal(shards.length, 6, '300 cards / 50 per shard');
    assert.ok(shards.every(s => s.count <= 50), 'every shard holds at most 50 cards');
    const allIds = shards.flatMap(s => s.ids).sort();
    assert.deepEqual(allIds, cards.map(c => c.id).sort(), 'every card once, none lost');
    const snap = await gallery.listCards({ reconcile: false });
    assert.deepEqual(snap.map(c => c.id).sort(), cards.map(c => c.id).sort());

    // A second session reads the same 300 cards back.
    const { resetGalleryStoreForTests } = await import('../src/gallery-index.js');
    resetGalleryStoreForTests();
    await gallery.ensureGalleryStoreReady();
    assert.deepEqual((await gallery.listCards({ reconcile: false })).map(c => c.id).sort(), cards.map(c => c.id).sort());
});

test('adding a card after the repack uploads a small shard (<= ~300 KB), not the whole index', async () => {
    putShard(0, [...Array.from({ length: 300 }, (_, i) => card(i))].reverse());
    const gallery = await import('../src/gallery-index.js');
    await gallery.ensureGalleryStoreReady();
    const uploadsBefore = fileServer.uploads.length;
    await gallery.addCard({ id: 'new1', imagePath: 'user/images/Seraphina/uris_new1.png', prompt: 'new' });
    assert.equal(fileServer.uploads.length, uploadsBefore + 1, 'one shard upload for one card');
    const upload = fileServer.uploads.at(-1);
    const bytes = Math.floor(upload.data.length * 3 / 4);
    assert.ok(bytes <= 300 * 1024, `uploaded shard is small (${bytes} bytes)`);
    const shard = readShards().find(s => s.ids.includes('new1'));
    assert.ok(shard.count <= gallery.GALLERY_SHARD_TARGET, 'the new card joined a small shard');
});

test('small shards trigger no repack, and a second ready call uploads nothing', async () => {
    putShard(0, Array.from({ length: 20 }, (_, i) => card(i)));
    putShard(1, Array.from({ length: 20 }, (_, i) => card(20 + i)));
    const gallery = await import('../src/gallery-index.js');
    await gallery.ensureGalleryStoreReady();
    assert.equal(fileServer.uploads.length, 0, 'cards already fit the new shard size: nothing to do');
    await gallery.ensureGalleryStoreReady();
    assert.equal(fileServer.uploads.length, 0);

    // A repacked store is stable across repeated ready calls too.
    fileServer.serverFiles.clear();
    fileServer.uploads.length = 0;
    putShard(0, Array.from({ length: 300 }, (_, i) => card(i)));
    gallery.resetGalleryStoreForTests();
    await gallery.ensureGalleryStoreReady();
    const afterRepack = fileServer.uploads.length;
    assert.ok(afterRepack >= 6, 'the big shard was repacked');
    await gallery.ensureGalleryStoreReady();
    assert.equal(fileServer.uploads.length, afterRepack, 'second call uploads nothing');
});

test('the repack threshold is exclusive: a shard of exactly the threshold is left alone, one card more repacks', async () => {
    const gallery = await import('../src/gallery-index.js');
    putShard(0, Array.from({ length: gallery.GALLERY_REPACK_MAX_SHARD }, (_, i) => card(i)));
    await gallery.ensureGalleryStoreReady();
    assert.equal(fileServer.uploads.length, 0, 'at the threshold: no repack');

    fileServer.serverFiles.clear();
    fileServer.uploads.length = 0;
    gallery.resetGalleryStoreForTests();
    putShard(0, Array.from({ length: gallery.GALLERY_REPACK_MAX_SHARD + 1 }, (_, i) => card(i)));
    await gallery.ensureGalleryStoreReady();
    assert.ok(fileServer.uploads.length > 0, 'above the threshold: repacked');
    assert.ok(readShards().every(s => s.count <= gallery.GALLERY_SHARD_TARGET));
});

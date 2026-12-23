// @ts-check
/**
 * Block 2 of the storage-unification plan: the manifest is replaced by the
 * `/api/files/list` directory listing, and deletions write tombstones
 * ({ id, _del }) into their shard instead of removing the record.
 *
 * Covered here: tombstone lifecycle (write, read-back, 30-day expiry,
 * all-tombstone shard GC), foreign-shard adoption via the pre-write listing,
 * the 'no-file-list' readonly refusal (SillyTavern < 1.20), and flush()
 * honestly reporting a failed pre-write listing.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installStGlobals, makeUserFileServer } from './_helpers.js';

const PREFIX = 'uris_tomb_shard_';
const shardName = id => `${PREFIX}${id}.json`;

let fileServer;
const toastErrors = [];

function makeStore(overrides = {}) {
    return createShardedFileStore({
        label: 'tombstone-test',
        // The config field stays accepted; the store must never write or read it.
        manifestName: 'uris_tomb_manifest.json',
        shardPrefix: PREFIX,
        version: 1,
        shardTarget: 2,
        placeStamp: r => (Number.isFinite(r?.createdAt) ? r.createdAt : 0),
        empty: () => [],
        ...overrides,
    });
}

let createShardedFileStore;
let resetFileStoresForTests;

beforeEach(async () => {
    installStGlobals();
    globalThis.toastr = { error: msg => toastErrors.push(msg) };
    toastErrors.length = 0;
    fileServer = makeUserFileServer();
    globalThis.fetch = fileServer.fetch;
    ({ createShardedFileStore } = await import('../src/sharded-file-store.js'));
    ({ resetFileStoresForTests } = await import('../src/file-store.js'));
    resetFileStoresForTests();
});

test('deleting a record leaves { id, _del } in the shard file; snapshot has no tombstone', async () => {
    const store = makeStore();
    await store.mutate(list => { list.push({ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 2 }); });
    assert.deepEqual(JSON.parse(fileServer.serverFiles.get(shardName('s0000'))).records.map(r => r.id), ['b', 'a']);

    await store.mutate(list => {
        const i = list.findIndex(r => r.id === 'a');
        list.splice(i, 1);
    });

    const doc = JSON.parse(fileServer.serverFiles.get(shardName('s0000')));
    assert.equal(doc.records.length, 2, 'the tombstone took the record’s place, it was not spliced out');
    const tomb = doc.records.find(r => r.id === 'a');
    assert.deepEqual(Object.keys(tomb).sort(), ['_del', 'id'], 'the tombstone is exactly { id, _del }');
    assert.ok(Number.isFinite(tomb._del) && tomb._del > 0, '_del carries a timestamp');
    assert.deepEqual(doc.records.filter(r => !r._del).map(r => r.id), ['b'], 'the live record survives');

    const snap = await store.snapshot();
    assert.deepEqual(snap.map(r => r.id), ['b'], 'snapshot() returns no tombstone');
    assert.equal([...fileServer.serverFiles.keys()].some(n => n.includes('manifest')), false,
        'the manifest config field is accepted but never written');
});

test('a second store instance over the same prefix does not see the deleted record', async () => {
    const storeA = makeStore();
    await storeA.mutate(list => {
        list.push({ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 2 }, { id: 'c', createdAt: 3 });
    });
    await storeA.mutate(list => {
        const i = list.findIndex(r => r.id === 'a');
        list.splice(i, 1);
    });
    assert.equal(storeA.mode(), 'file');

    const storeB = makeStore();
    assert.equal(await storeB.ready(), 'file');
    assert.deepEqual(storeB.snapshot().map(r => r.id), ['c', 'b'],
        'the deletion sticks: a fresh session reads the tombstone, not the record');
});

test('a tombstone is stamped by the clock and survives any age when the shard is rewritten', async () => {
    let nowMs = 1_000_000_000_000;
    const store = makeStore({ now: () => nowMs });
    await store.mutate(list => { list.push({ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 2 }); });
    await store.mutate(list => { list.splice(list.findIndex(r => r.id === 'a'), 1); });
    let doc = JSON.parse(fileServer.serverFiles.get(shardName('s0000')));
    assert.equal(doc.records.find(r => r.id === 'a')._del, nowMs, 'the injected clock stamps the tombstone');

    nowMs += 400 * 24 * 3600 * 1000;   // well over a year
    await store.mutate(list => { list.find(r => r.id === 'b').prompt = 'edited'; });
    doc = JSON.parse(fileServer.serverFiles.get(shardName('s0000')));
    assert.deepEqual(doc.records.map(r => r.id).sort(), ['a', 'b'], 'the tombstone never leaves the file');
    assert.deepEqual((await store.snapshot()).map(r => r.id), ['b'], 'still hidden from the mirror');
});

test('a shard holding only tombstones keeps its file; the loader tolerates tombstones and rows without an id', async () => {
    let nowMs = 1_000_000_000_000;
    const store = makeStore({ now: () => nowMs });
    await store.mutate(list => {
        list.push({ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 2 }, { id: 'c', createdAt: 3 }, { id: 'd', createdAt: 4 });
    });
    await store.mutate(list => {
        for (const id of ['a', 'b']) list.splice(list.findIndex(r => r.id === id), 1);
    });
    nowMs += 400 * 24 * 3600 * 1000;
    await store.mutate(list => { list.push({ id: 'e', createdAt: 5 }); });
    await store.flush();
    assert.ok(fileServer.serverFiles.has(shardName('s0000')), 'an all-tombstone shard file is kept');
    assert.equal(fileServer.deletes.length, 0, 'nothing was deleted from the server');
    assert.deepEqual((await store.snapshot()).map(r => r.id).sort(), ['c', 'd', 'e'], 'the live records are untouched');
    assert.equal(store.mode(), 'file');

    // A fresh loader over a file written by hand: a tombstone, a live record and junk without an id.
    fileServer.serverFiles.set(shardName('s0009'), JSON.stringify({
        v: 1, kind: 'shard', store: 'x', id: 's0009',
        records: [{ id: 'z', _del: 123 }, { id: 'y', createdAt: 1 }, { prompt: 'no id here' }],
    }));
    const fresh = makeStore();
    assert.equal(await fresh.ready(), 'file', 'tombstones and junk do not push the store into readonly');
    assert.deepEqual((await fresh.snapshot()).map(r => r.id).sort(), ['c', 'd', 'e', 'y'],
        'the tombstone stays hidden, junk without an id is skipped');
});

test('a shard another tab wrote after this session loaded is adopted on the next write, not clobbered', async () => {
    const store = makeStore();
    await store.mutate(list => { list.push({ id: 'a', createdAt: 1 }); });

    // The foreign tab has no manifest to update — its shard simply appears on the server.
    fileServer.serverFiles.set(shardName('s0001'), JSON.stringify({
        v: 1, kind: 'shard', store: 'tombstone-test', id: 's0001',
        records: [{ id: 'z', createdAt: 9 }],
    }));

    await store.mutate(list => { list.push({ id: 'b', createdAt: 2 }); });
    await store.flush();

    assert.deepEqual(JSON.parse(fileServer.serverFiles.get(shardName('s0001'))).records.map(r => r.id), ['z'],
        'the foreign shard file was not rewritten by this session');
    assert.deepEqual((await store.snapshot()).map(r => r.id).sort(), ['a', 'b', 'z'],
        'the foreign records reached the mirror');

    const fresh = makeStore();
    assert.equal(await fresh.ready(), 'file');
    assert.deepEqual(fresh.snapshot().map(r => r.id).sort(), ['a', 'b', 'z'],
        'and a fresh session sees the union');
});

test('the listing route missing (404) or answering a non-array → readonly, nothing written', async () => {
    // SillyTavern < 1.20: /api/files/list does not exist.
    fileServer = makeUserFileServer({
        list: () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}) }),
    });
    globalThis.fetch = fileServer.fetch;
    const ro = makeStore();
    assert.equal(await ro.ready(), 'readonly');
    await ro.mutate(list => { list.push({ id: 'a', createdAt: 1 }); });
    assert.equal(fileServer.uploads.length, 0, 'readonly: nothing is uploaded');
    assert.ok(toastErrors.some(m => m.includes('нужна SillyTavern 1.20 или новее')), toastErrors.join(' | '));

    // An answer that is not a list of names is the same refusal (route hijacked / proxy junk).
    fileServer = makeUserFileServer({
        list: () => ({ ok: true, status: 200, json: async () => ({ nope: 1 }), text: async () => '{"nope":1}' }),
    });
    globalThis.fetch = fileServer.fetch;
    const ro2 = makeStore();
    assert.equal(await ro2.ready(), 'readonly');
    assert.equal(fileServer.uploads.length, 0);
});

test('a network failure of the pre-write listing keeps the shards dirty; flush() recovers', async () => {
    let failList = false;
    fileServer = makeUserFileServer({
        list: () => {
            if (failList) throw new Error('network down');
            return undefined;   // fall through to the real listing
        },
    });
    globalThis.fetch = fileServer.fetch;
    const store = makeStore();
    assert.equal(await store.ready(), 'file', 'a network failure of the load listing retries, not readonly');

    // mutate() awaits its write (write-through), so the listing has to be
    // down BEFORE the mutation for the pre-write listing to hit the failure.
    failList = true;
    await store.mutate(list => { list.push({ id: 'a', createdAt: 1 }); });
    assert.equal(await store.flush(), false, 'the failed pre-write listing is reported as unfinished');
    assert.equal([...fileServer.serverFiles.keys()].some(n => n.startsWith(PREFIX)), false,
        'the queued shard stayed dirty — nothing was written');
    assert.equal(store.mode(), 'file', 'a network failure is not an old-tavern refusal');

    failList = false;
    await store.mutate(list => { list.push({ id: 'b', createdAt: 2 }); });
    assert.equal(await store.flush(), true);
    assert.deepEqual(JSON.parse(fileServer.serverFiles.get(shardName('s0000'))).records.map(r => r.id), ['b', 'a']);
});

// ── Final review (2026-12-23): deletion must stay durable across long-lived tabs ──

test('a tab loaded before a deletion keeps honouring it two months later: the shard file never forgets a tombstone', async () => {
    let clock = 1_700_000_000_000;
    const deleter = makeStore({ now: () => clock, shardTarget: 10 });
    const oldTab = makeStore({ now: () => clock, shardTarget: 10 });
    await deleter.mutate(list => { list.push({ id: 'x', createdAt: 1, v: 1 }, { id: 'y', createdAt: 2, v: 1 }); });
    await oldTab.ready();                                   // the old tab's mirror still holds x
    await deleter.mutate(list => { list.splice(list.findIndex(r => r.id === 'x'), 1); });
    clock += 62 * 24 * 3600 * 1000;
    await deleter.mutate(list => { list.find(r => r.id === 'y').v = 2; });   // the shard is rewritten two months later
    const file = () => JSON.parse(fileServer.serverFiles.get(shardName('s0000'))).records;
    assert.ok(file().some(r => r.id === 'x' && r._del), 'the tombstone outlives any age: a file must never forget a deletion');
    await oldTab.mutate(list => { list.push({ id: 'w', createdAt: 3, v: 1 }); });   // the old tab adds a record to the same shard
    assert.equal(file().some(r => r.id === 'x' && !r._del), false, 'the deleted record is not resurrected');
    assert.deepEqual((await oldTab.snapshot()).map(r => r.id).sort(), ['w', 'y']);
});
test('a failed replace() leaves the shards of the previous content on the server', async () => {
    const store = makeStore();
    for (const id of ['r1', 'r2', 'r3', 'r4']) await store.mutate(list => { list.push({ id, createdAt: 1 }); });
    assert.ok(fileServer.serverFiles.has(shardName('s0001')), 'two shards before the restore');
    let failNext = true;
    const original = fileServer.fetch;
    globalThis.fetch = async (url, options) => {
        if (url === '/api/files/upload' && options?.method === 'POST' && failNext) { failNext = false; return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) }; }
        return original(url, options);
    };
    const ok = await store.replace([{ id: 'r3', createdAt: 1 }, { id: 'r4', createdAt: 1 }]);   // fits one shard: s0001 becomes surplus
    globalThis.fetch = original;
    assert.equal(ok, false, 'the restore reports the failure');
    assert.ok(fileServer.serverFiles.has(shardName('s0001')), 'the surplus shard survives a failed restore');
    assert.deepEqual(JSON.parse(fileServer.serverFiles.get(shardName('s0001'))).records.map(r => r.id).sort(), ['r3', 'r4'],
        'and still holds its records');
});

test('the same record id in two shards shows once in the mirror: the newest copy', async () => {
    const store = makeStore();
    await store.mutate(list => { list.push({ id: 'r1', v: 1, createdAt: 1, updatedAt: 1 }); });
    fileServer.serverFiles.set(shardName('s0001'), JSON.stringify({
        v: 1, kind: 'shard', store: 'x', id: 's0001', records: [{ id: 'r1', v: 2, createdAt: 2, updatedAt: 2 }],
    }));
    await store.mutate(list => { list.push({ id: 'n', createdAt: 3 }); });   // the pre-write listing adopts s0001
    const copies = (await store.snapshot()).filter(r => r.id === 'r1');
    assert.deepEqual(copies.map(r => r.v), [2], 'one copy, the newest one');
});

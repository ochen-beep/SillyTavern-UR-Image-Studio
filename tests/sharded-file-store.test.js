// @ts-check
/**
 * Sharded server-file store: fixed-size shard files discovered through the
 * /api/files/list directory listing (the manifest is gone — Block 2 of the
 * storage-unification plan). The harness mirrors tests/file-store.test.js
 * (global fetch stub + serverFiles Map) so both layers see the same server
 * shape.
 */
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { makeUserFileServer } from './_helpers.js';

let verifyAvailable = true;
let failUploads = false;
let failUploadsOnce = false;     // one-shot: only the next upload fails, then writes recover
let failReads = new Set();       // names answering 500 on read even if present in serverFiles
let failReadsOnce = new Set();   // names answering 500 on their NEXT read only, then recovering
let parkedUploadName = null;     // uploads of this name park in flight until released
let releaseParkedUpload = null;  // resolver set while an upload is parked
let missingNames = new Set();    // names answering 404 even if present in serverFiles

// Фейковый user-files сервер со всеми рычагами прежнего локального стба:
// роняемые (разово или постоянно) загрузки и чтения, «отсутствующие» имена и
// парковка загрузки в полёте до релиза. Провалившаяся загрузка не оставляет
// контент на сервере — как в исходном стбе, поэтому фейл обслуживает обёртка
// поверх fileServer.fetch c откатом записанного хелпером содержимого.
const fileServer = makeUserFileServer({
    // This suite predates the list/delete routes and never served them: the
    // empty fallback keeps them out of the helper's built-in handling.
    fallback() { return undefined; },
    verify() {
        if (!verifyAvailable) return { ok: false, status: 404, text: async () => '' };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    },
    onRead(name, serverFiles) {
        if (!serverFiles.has(name) || missingNames.has(name)) return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
        if (failReadsOnce.has(name)) { failReadsOnce.delete(name); return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) }; }
        if (failReads.has(name)) return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) };
        return undefined;
    },
});

const fetchStub = async (url, options = {}) => {
    const u = String(url);
    if (u === '/api/files/upload' && options.method === 'POST') {
        const body = JSON.parse(options.body);
        if (body.name === parkedUploadName && releaseParkedUpload === null) {
            await new Promise(resolve => { releaseParkedUpload = resolve; });
        }
        if (failUploads || failUploadsOnce) {
            if (failUploadsOnce) failUploadsOnce = false;
            const had = fileServer.serverFiles.has(body.name);
            const prev = fileServer.serverFiles.get(body.name);
            await fileServer.fetch(url, options);   // журнал uploads[] ведёт хелпер
            if (had) fileServer.serverFiles.set(body.name, prev);
            else fileServer.serverFiles.delete(body.name);
            return { ok: false, status: 500, text: async () => 'boom' };
        }
    }
    return fileServer.fetch(url, options);
};

const serverFiles = fileServer.serverFiles;   // name → file text (what the server would store)
const uploads = fileServer.uploads;           // { name, data, keepalive }

const originalSt = globalThis.SillyTavern;
const originalFetch = globalThis.fetch;
const originalToastr = globalThis.toastr;
const toastErrors = [];

function installStubs() {
    globalThis.SillyTavern = {
        getContext: () => ({
            extensionSettings: { ur_image_studio: {} },
            saveSettingsDebounced: () => {},
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
        }),
        libs: { localforage: { async getItem() { return null; }, async setItem() {}, async removeItem() {} } },
    };
    globalThis.toastr = { error: msg => toastErrors.push(msg) };
    globalThis.fetch = fetchStub;
}

const { createShardedFileStore } = await import('../src/sharded-file-store.js');
const { resetFileStoresForTests } = await import('../src/file-store.js');
const journal = await import('../src/diagnostic-events.js');

/** Gallery-shaped test record. */
function card(i, at = 1_700_000_000_000 + i * 1000) {
    return { id: `c${String(i).padStart(4, '0')}`, imagePath: `a/b/img${i}.png`, prompt: `p${i}`,
        createdAt: at, updatedAt: at };
}

let labelCounter = 0;
/** Gallery-flavoured store over a fresh file namespace. */
function makeStore(overrides = {}) {
    const n = ++labelCounter;
    return createShardedFileStore({
        label: `shard-test-${n}`,
        manifestName: `t${n}_manifest.json`,
        shardPrefix: `t${n}_shard_`,
        monolithName: `t${n}_old.json`,
        monolithKey: 'cards',
        shardTarget: 4,
        append: 'front',
        placeByStamp: true,
        placeStamp: r => (Number.isFinite(r?.createdAt) ? r.createdAt : 0),
        empty: () => [],
        countEntries: value => (Array.isArray(value) ? value.length : null),
        mergeWithServer: true,
        ...overrides,
    });
}

const shardName = (store, id) => `${store.shardPrefix}${id}.json`;
const manifestName = store => store.manifestName;

beforeEach(() => {
    serverFiles.clear();
    uploads.length = 0;
    missingNames = new Set();
    verifyAvailable = true;
    failUploads = false;
    failUploadsOnce = false;
    failReads = new Set();
    failReadsOnce = new Set();
    parkedUploadName = null;
    releaseParkedUpload = null;
    toastErrors.length = 0;
    installStubs();
    resetFileStoresForTests();
    journal.resetDiagnosticEventsForTests();
});

describe('skeleton', () => {
    it('fresh store: ready() answers file mode with an empty mirror and writes nothing', async () => {
        const store = makeStore();
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(store.mode(), 'file');
        assert.equal(uploads.length, 0, 'a fresh store creates no files until the first mutation');
    });
});

// node --test runs each file in its own process, but a restored global keeps
// the harness honest if this file ever merges into a shared runner.
after(() => {
    globalThis.SillyTavern = originalSt;
    globalThis.fetch = originalFetch;
    globalThis.toastr = originalToastr;
});

describe('load from the listing', () => {
    it('assembles the mirror newest-first across shards (gallery order)', async () => {
        const store = makeStore();
        // s0000 = the OLDEST two, stored newest-first inside the shard.
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000',
            records: [card(1, 2000), card(0, 1000)],
        }));
        serverFiles.set(shardName(store, 's0001'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0001',
            records: [card(3, 4000), card(2, 3000)],
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0003', 'c0002', 'c0001', 'c0000']);
        assert.equal(uploads.length, 0, 'a clean load writes nothing');
    });

    it('a newer-version shard makes the store readonly', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 99, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        assert.equal(await store.ready(), 'readonly');
        assert.equal(toastErrors.length, 1);
    });

    it('a listed shard that 404s on read is skipped instead of bricking', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        missingNames.add(shardName(store, 's0000'));
        // The file vanished between the listing and the read — its records
        // are unrecoverable, but the store must come up functional with the
        // rest of the data, not stay readonly for the session.
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(store.mode(), 'file');
    });

    it('a missing later shard keeps the readable prefix', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0, 1000)],
        }));
        serverFiles.set(shardName(store, 's0001'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0001', records: [card(1, 2000)],
        }));
        missingNames.add(shardName(store, 's0001'));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0000'], 'readable shards survive');
    });

    it('a transient shard-read failure at load retries; the store still comes up file', async t => {
        // A 5xx shard read is not proof of absence (unlike a 404): the load
        // must retry via ready() instead of going readonly for the session.
        // ready() parks on PROBE_RETRY_MS (10 s) between attempts — fake the clock.
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        failReadsOnce.add(shardName(store, 's0000'));
        let settled = false;
        const ready = store.ready().then(result => { settled = true; return result; });
        const turn = () => new Promise(resolve => setImmediate(resolve));
        for (let i = 0; i < 5 && !settled; i++) {
            await turn();   // let the in-flight attempt settle (fetch stubs are microtask-based)
            t.mock.timers.tick(10_000);   // fire the retry sleep once attempt 1 scheduled it
        }
        assert.equal(await ready, 'file', 'a 5xx shard read is retried, not a session-long readonly');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0000'], 'the shard was adopted on the retry');
    });

    it('a corrupt shard refuses the session (shard-unreadable); nothing is written over it', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), '{ not json');
        assert.equal(await store.ready(), 'readonly');
        assert.equal(store.mode(), 'readonly');
        const skipped = journal.listDiagnosticEvents().find(e => e.event === 'store-write-skipped');
        assert.ok(skipped, 'the refusal is loud in the journal');
        assert.equal(skipped.details.reason, 'shard-unreadable');
        await store.mutate(list => { list.unshift(card(9)); });
        assert.equal(uploads.length, 0, 'nothing is written while a shard is unreadable');
    });

    it('a loaded store’s next mutation writes only its own shard — no rescans, no extra files', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        assert.equal(await store.ready(), 'file', 'no readonly, no refusal toast');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0000'],
            'the pre-existing shard is adopted, its records are the mirror');
        assert.equal(uploads.length, 0, 'the load itself writes nothing');
        await store.mutate(list => { list.unshift(card(9)); });
        await store.flush();
        const written = uploads.map(u => u.name).sort();
        assert.deepEqual(written, [shardName(store, 's0000')],
            'the mutation writes only its own shard — no second scan, no orphan files');
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(shard.records.map(r => r.id), ['c0009', 'c0000']);
    });

    it('a failed upload keeps the shard dirty; the next mutation re-sends it', async () => {
        const store = makeStore();
        await store.ready();
        failUploads = true;
        await store.mutate(list => { list.unshift(card(0)); });
        assert.equal(await store.flush(), false);
        failUploads = false;
        await store.mutate(list => { list.unshift(card(1)); });
        assert.equal(await store.flush(), true);
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(shard.records.map(r => r.id), ['c0001', 'c0000']);
    });
});

describe('flush surface', () => {
    it('flush() awaits quiescence of the write loop and the meta store', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        assert.equal(await store.flush(), true);
        assert.equal(uploads.filter(u => u.keepalive).length, 0);
    });

    it('flushOnUnload carries the dirty meta satellite too (folders-only edit)', async () => {
        // A folders-only edit leaves no shard/manifest dirt; a failed meta
        // upload leaves its payload pending — at pagehide it must still ride
        // the keepalive, or the folder rename silently reverts on reload.
        const n = labelCounter + 1;
        const store = makeStore({
            shardedKey: 'refs', append: 'back', placeByStamp: false, monolithKey: 'data',
            empty: () => ({ refs: [], folders: [] }),
            countEntries: value => (Array.isArray(value?.refs) ? value.refs.length : null),
            meta: { name: `t${n}_meta.json`, keys: ['folders'], empty: () => ({ folders: [] }) },
        });
        await store.ready();
        failUploadsOnce = true;   // the meta upload fails exactly once …
        await store.mutate(data => { data.folders.push({ id: 'f1', name: 'x' }); });
        // store.flush() reports the SHARD store's ok (true — no shard writes
        // were attempted); the pending meta payload is what must not die here.
        store.flushOnUnload();   // …the folder edit is still pending at pagehide
        const metaFlush = uploads.find(u => u.keepalive && u.name === `t${n}_meta.json`);
        assert.ok(metaFlush, 'the dirty meta file rides the unload flush');
        assert.equal(
            JSON.parse(Buffer.from(metaFlush.data, 'base64').toString('utf8')).data.folders[0].id, 'f1',
            'the pending folder edit is inside the flushed payload',
        );
    });

    it('flushOnUnload sends small dirty shards with keepalive', async () => {
        // mutate() awaits its write, so a dirty shard only exists at unload
        // time when the write FAILED (the loop re-queued it) — the same
        // "payload stays pending, unload flush retries it" state as file-store.
        const small = makeStore();
        await small.ready();
        failUploads = true;
        await small.mutate(list => { list.unshift(card(0)); });
        failUploads = false;
        small.flushOnUnload();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(uploads.some(u => u.keepalive && u.name === shardName(small, 's0000')),
            'a small dirty shard rides the keepalive');
        const flush = journal.listDiagnosticEvents().find(e => e.event === 'store-unload-flush');
        assert.ok(flush, 'the aggregated unload-flush event is observable');
        assert.equal(flush.outcome, 'sent');
        assert.equal(flush.details.shards, 1, 'one shard rides');
        assert.equal(flush.details.skipped, 0);
    });

    it('flushOnUnload reports a failed shard send instead of lying', async () => {
        const small = makeStore();
        await small.ready();
        failUploads = true;
        await small.mutate(list => { list.unshift(card(0)); });
        // failUploads stays on: the unload-flush retry send fails as well,
        // which the journal must record honestly — the payload stays pending.
        small.flushOnUnload();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(uploads.some(u => u.keepalive && u.name.startsWith(small.shardPrefix)),
            'the shard retry flew (and failed)');
        const flush = journal.listDiagnosticEvents().find(e => e.event === 'store-unload-flush');
        assert.ok(flush, 'the failure is loud');
        assert.equal(flush.details.failed, 1);
    });

    it('flushOnUnload does not fly an over-limit shard', async () => {
        const big = makeStore({ keepaliveLimit: 10 });
        await big.ready();
        failUploads = true;
        await big.mutate(list => { list.unshift(card(0)); });
        failUploads = false;
        big.flushOnUnload();   // shard payload way over 10 bytes → skipped honestly
        assert.equal(uploads.some(u => u.keepalive), false, 'over-limit flush is skipped');
        const flush = journal.listDiagnosticEvents().find(e => e.event === 'store-unload-flush');
        assert.ok(flush, 'the skip is loud even when nothing flew');
        assert.equal(flush.outcome, 'skipped');
        assert.equal(flush.details.skipped, 1);
    });

    it('footprint reports label file (legacy config field), entries and last write bytes', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        const fp = store.footprint();
        assert.equal(fp.file, store.shardPrefix + '*', 'footprint names the shard files it owns');
        assert.equal(fp.entries, 1);
        assert.equal(fp.mode, 'file');
        assert.equal(fp.lastWriteOk, true);
        assert.ok(fp.bytes > 0);
    });
});

describe('mutation and documents', () => {
    it('a mutation writes the shard doc (kind/store/id)', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        assert.equal(uploads.length, 1, 'one shard write');
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.equal(shard.kind, 'shard');
        assert.equal(shard.store, store.label);
        assert.equal(shard.id, 's0000');
        assert.deepEqual(shard.records.map(r => r.id), ['c0000']);
        assert.equal([...serverFiles.keys()].some(n => n.includes('manifest')), false, 'no manifest is written');
    });

    it('an update-in-place rewrites only its shard', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        // flush() awaits the write loop; the count below holds only because mutate awaits its write.
        await store.flush();
        const before = uploads.length;
        await store.mutate(list => {
            const item = list.find(r => r.id === 'c0000');
            item.prompt = 'changed';
        });
        // flush() awaits the write loop; the assert below holds only because mutate awaits its write.
        await store.flush();
        assert.equal(uploads.length - before, 1, 'one shard write, nothing else');
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.equal(shard.records[0].prompt, 'changed');
    });

    it('a deletion replaces the record with a tombstone in its shard file', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(1)); list.unshift(card(0)); });
        await store.mutate(list => {
            const idx = list.findIndex(r => r.id === 'c0000');
            list.splice(idx, 1);
        });
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(shard.records.map(r => r.id), ['c0001', 'c0000'], 'the tombstone took the record’s place');
        assert.ok(Number.isFinite(shard.records[1]._del), 'the tombstone is stamped');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0001'], 'the mirror no longer has the record');
    });

    it('an update to a record loaded from the server rewrites its shard file', async () => {
        const store = makeStore();
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        assert.equal(await store.ready(), 'file');
        // c0000 arrived via adoptShard, not via an in-session placement.
        await store.mutate(list => {
            const item = list.find(r => r.id === 'c0000');
            item.prompt = 'changed';
        });
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.equal(shard.records[0].prompt, 'changed', 'the server shard holds the edit');
    });
});

describe('migration from monolith', () => {
    it('chunks the monolith by position and tombstones the monolith', async () => {
        const store = makeStore();   // shardTarget 4
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({
            v: 1, cards: [card(7), card(6), card(5), card(4), card(3), card(2), card(1), card(0), card(-1)],
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().map(r => r.id),
            ['c0007', 'c0006', 'c0005', 'c0004', 'c0003', 'c0002', 'c0001', 'c0000', 'c00-1']);
        // 9 records / target 4 → three shards; s0000 holds the OLDEST chunk.
        const first = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(first.records.map(r => r.id), ['c0002', 'c0001', 'c0000', 'c00-1'],
            'the oldest chunk, stored newest-first');
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0002'))).records.map(r => r.id), ['c0007'],
            'the newest chunk closes the sequence');
        const tomb = JSON.parse(serverFiles.get(`t${labelCounter}_old.json`));
        assert.equal(tomb.kind, 'migrated');
        assert.equal([...serverFiles.keys()].some(n => n.includes('manifest')), false, 'no manifest is written');
    });

    it('an interrupted migration (shards written, tombstone missing) repeats cleanly', async () => {
        const store = makeStore();
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, cards: [card(1), card(0)] }));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(1)],
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0001', 'c0000']);
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0000'))).records.map(r => r.id),
            ['c0001', 'c0000'], 'the half-written shard was overwritten');
    });

    it('a migration whose write failed re-adopts from scratch on the ready() retry (no duplicate rows)', async t => {
        // ready() parks on PROBE_RETRY_MS (10 s) between attempts — fake the clock.
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const store = makeStore();
        failUploadsOnce = true;   // the first migration write (the shard) fails…
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, cards: [card(1), card(0)] }));
        let settled = false;
        const ready = store.ready().then(result => { settled = true; return result; });
        const turn = () => new Promise(resolve => setImmediate(resolve));
        for (let i = 0; i < 5 && !settled; i++) {
            await turn();   // let the in-flight attempt settle (fetch stubs are microtask-based)
            t.mock.timers.tick(10_000);   // fire the retry sleep once attempt 1 scheduled it
        }
        assert.equal(await ready, 'file');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0001', 'c0000']);
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0000'))).records.map(r => r.id),
            ['c0001', 'c0000'], 'the retry rewrote the same shard id instead of opening new ones');
        const writtenShards = [...new Set(uploads.map(u => u.name).filter(n => n.startsWith(store.shardPrefix)))].sort();
        assert.deepEqual(writtenShards, [shardName(store, 's0000')], 'no shard file under a second id');
        assert.equal(serverFiles.has(shardName(store, 's0001')), false);
    });

    it('a gallery monolith whose collection is not an array comes up empty, preserving the file', async () => {
        const store = makeStore();
        const monolith = `t${labelCounter}_old.json`;
        serverFiles.set(monolith, JSON.stringify({ v: 1, cards: { foo: 1 } }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(uploads.length, 0, 'a misshapen monolith is never migrated nor written over');
        assert.equal(JSON.parse(serverFiles.get(monolith)).cards.foo, 1,
            'the monolith is not tombstoned — a hand-fix can migrate later');
    });

    it('a corrupt monolith comes up empty and loud, preserving the file', async () => {
        const store = makeStore();
        const monolith = `t${labelCounter}_old.json`;
        serverFiles.set(monolith, '{ not json');
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(uploads.length, 0, 'a corrupt monolith is never migrated nor written over');
        assert.equal(serverFiles.get(monolith), '{ not json', 'the corrupt file is left untouched');
        const migrated = journal.listDiagnosticEvents().find(e => e.event === 'store-migrated');
        assert.ok(migrated, 'the corrupt-monolith skip is loud in the journal');
        assert.equal(migrated.outcome, 'error');
        assert.equal(migrated.details.reason, 'monolith-corrupt');
    });

    it('a refs monolith whose sharded collection is not an array comes up empty, preserving the companion data', async () => {
        const store = makeStore({
            shardedKey: 'refs', append: 'back', placeByStamp: false,
            empty: () => ({ refs: [], folders: [] }),
            countEntries: v => (Array.isArray(v?.refs) ? v.refs.length : null),
            monolithKey: 'data',
        });
        const monolith = `t${labelCounter}_old.json`;
        serverFiles.set(monolith, JSON.stringify({
            v: 1, data: { refs: { broken: true }, folders: [{ id: 'f1', name: 'Пейзажи' }] },
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().refs, []);
        assert.equal(uploads.length, 0, 'a misshapen refs monolith is never migrated nor written over');
        const preserved = JSON.parse(serverFiles.get(monolith));
        assert.equal(preserved.data.refs.broken, true, 'the monolith is not tombstoned');
        assert.equal(preserved.data.folders[0].id, 'f1',
            'the meta-file companion data is not destroyed by an empty migration');
        const migrated = journal.listDiagnosticEvents().find(e => e.event === 'store-migrated');
        assert.ok(migrated, 'the shape guard is loud in the journal');
        assert.equal(migrated.outcome, 'error');
        assert.equal(migrated.details.reason, 'monolith-shape');
    });

    it('a tombstoned monolith is ignored (already migrated)', async () => {
        const store = makeStore();
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, kind: 'migrated', store: 'x' }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(uploads.length, 0, 'nothing to migrate — no writes');
    });

    it('a monolith from a newer build makes the store readonly', async () => {
        const store = makeStore();
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 99, cards: [card(0)] }));
        assert.equal(await store.ready(), 'readonly');
    });

    it('an empty monolith migrates to just a tombstone', async () => {
        const store = makeStore();
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, cards: [] }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot(), []);
        assert.equal(uploads.length, 1, 'tombstone only');
        assert.equal([...serverFiles.keys()].some(n => n.startsWith(store.shardPrefix)), false, 'no shard files');
        const tomb = JSON.parse(serverFiles.get(`t${labelCounter}_old.json`));
        assert.equal(tomb.kind, 'migrated');
    });

    it('a refs-shaped store migrates its sharded collection out of the monolith object', async () => {
        const store = makeStore({
            shardedKey: 'refs', append: 'back', placeByStamp: false,
            empty: () => ({ refs: [], folders: [] }),
            countEntries: v => (Array.isArray(v?.refs) ? v.refs.length : null),
            monolithKey: 'data',
        });
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, data: { refs: [card(1), card(0)] } }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().refs.map(r => r.id), ['c0001', 'c0000']);
    });
});

describe('placement', () => {
    it('a full newest shard opens the next one; the record goes to the new shard', async () => {
        const store = makeStore();   // shardTarget 4
        await store.ready();
        for (let i = 0; i < 5; i++) await store.mutate(list => { list.unshift(card(i)); });
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0001'))).records.map(r => r.id), ['c0004'],
            'the newest record lands in the newly opened shard');
        assert.deepEqual(store.snapshot().map(r => r.id),
            ['c0004', 'c0003', 'c0002', 'c0001', 'c0000']);
    });

    it('an out-of-range record (older than the newest shard) lands in the shard holding its stamp', async () => {
        const store = makeStore();
        await store.ready();
        for (let i = 0; i < 4; i++) await store.mutate(list => { list.unshift(card(i)); });
        // createdAt far in the past: placeByStamp must find s0000, not the newest shard.
        await store.mutate(list => { list.unshift(card(99, 1)); });
        const old = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.equal(old.records.at(-1).id, 'c0099', 'stored at the oldest edge of the shard');
        assert.deepEqual(store.snapshot().map(r => r.id),
            ['c0003', 'c0002', 'c0001', 'c0000', 'c0099'],
            'the mirror is rebuilt into canonical newest-first order');
    });
});

describe('merge per shard', () => {
    it('a record another tab added to a shard survives our write, sorted by stamp', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        // Another tab (same base) added its own newer card directly on the server.
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        shard.records.unshift(card(50, 1_700_000_050_000));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify(shard));
        await store.mutate(list => { list.unshift(card(1)); });
        await store.flush();
        const written = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(written.records.map(r => r.id), ['c0050', 'c0001', 'c0000'],
            'merged content sorted newest-first within the shard');
        assert.ok(store.snapshot().some(r => r.id === 'c0050'), 'the mirror adopted it');
    });

    it('a shard another tab created (invisible until the pre-write listing) is adopted, not clobbered', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        // Foreign tab: a brand-new shard s0001 appears on the server (no
        // manifest to update — the listing is the shared view).
        serverFiles.set(shardName(store, 's0001'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0001',
            records: [card(100, 1_700_100_000_000)],
        }));
        await store.mutate(list => { list.unshift(card(1)); });
        await store.flush();
        assert.ok(store.snapshot().some(r => r.id === 'c0100'), 'foreign shard records adopted');
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0001'))).records.map(r => r.id), ['c0100'],
            'the foreign shard was not rewritten by this session');
    });

    it('a shard emptied by deletions keeps a fresh tombstone — its rows are not spliced away', async () => {
        const store = makeStore();
        await store.ready();
        for (let i = 0; i < 5; i++) await store.mutate(list => { list.unshift(card(i)); });
        await store.flush();
        // counts [4,1] before the deletion: s0001 holds only c0004. With
        // tombstones the deletion leaves { id, _del } in the file — the
        // "overwrite empty + delete file" path now belongs to the tombstone
        // GC once the mark expires (see tests/shard-tombstones.test.js).
        await store.mutate(list => {
            const i = list.findIndex(r => r.id === 'c0004');
            list.splice(i, 1);
        });
        await store.flush();
        const emptied = JSON.parse(serverFiles.get(shardName(store, 's0001')));
        assert.equal(emptied.records.length, 1, 'the tombstone took the record’s place');
        assert.ok(Number.isFinite(emptied.records[0]._del));
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0003', 'c0002', 'c0001', 'c0000']);
    });

    it('migration writes clobber (no merge): an interrupted migration converges', async () => {
        const store = makeStore();
        serverFiles.set(`t${labelCounter}_old.json`, JSON.stringify({ v: 1, cards: [card(1), card(0)] }));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0000', records: [card(0)],
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0001', 'c0000'],
            'the monolith is the migration authority — the partial shard does not eat its records');
    });

    it('a record adopted by a merge is never re-placed by a later settle (no duplicates)', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        shard.records.unshift(card(50, 1_700_000_050_000));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify(shard));
        await store.mutate(list => { list.unshift(card(1)); });   // merge-adopts c0050
        await store.mutate(list => { list.unshift(card(2)); });   // the settle that used to re-place it
        const placed = [];
        for (const [name, text] of serverFiles) {
            if (!name.startsWith(store.shardPrefix)) continue;
            for (const record of JSON.parse(text).records) placed.push(record.id);
        }
        assert.equal(placed.filter(id => id === 'c0050').length, 1,
            'c0050 lives in exactly one shard, exactly once');
        const ids = store.snapshot().map(r => r.id);
        assert.equal(new Set(ids).size, ids.length, 'no duplicate ids in the mirror');
    });

    it('an edit of a merge-adopted record updates it in place, without duplicating it', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        shard.records.unshift(card(50, 1_700_000_050_000));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify(shard));
        await store.mutate(list => { list.unshift(card(1)); });   // merge-adopts c0050
        await store.mutate(list => {
            const item = list.find(r => r.id === 'c0050');
            item.prompt = 'edited';
        });
        const written = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        const copies = written.records.filter(r => r.id === 'c0050');
        assert.equal(copies.length, 1, 'c0050 appears in its shard exactly once');
        assert.equal(copies[0].prompt, 'edited', 'the edit landed');
    });

    it('an undeliverable foreign shard aborts the write; it is adopted once it reads again', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        await store.flush();
        serverFiles.set(shardName(store, 's0001'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0001', records: [card(100, 1_700_100_000_000)],
        }));
        failReads.add(shardName(store, 's0001'));
        await store.mutate(list => { list.unshift(card(1)); });   // the pre-write listing hits the unreadable foreign shard
        assert.equal(await store.flush(), false, 'the aborted settle is reported as unfinished');
        const abort = journal.listDiagnosticEvents().find(e => e.event === 'store-write-skipped');
        assert.ok(abort, 'the silent-looking abort is observable in the journal');
        assert.equal(abort.level, 'warn');
        assert.equal(abort.details.reason, 'adopt-error');
        assert.equal(abort.details.shard, 's0001');
        assert.deepEqual(JSON.parse(serverFiles.get(shardName(store, 's0000'))).records.map(r => r.id), ['c0000'],
            'nothing was clobbered by the aborted write');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0001', 'c0000'],
            'the mirror is untouched by the abort');
        failReads.delete(shardName(store, 's0001'));
        await store.mutate(list => { list.unshift(card(2)); });   // retry: the adoption succeeds now
        assert.equal(await store.flush(), true);
        assert.ok(serverFiles.get(shardName(store, 's0001')), 'the foreign file was not deleted');
        assert.ok(store.snapshot().some(r => r.id === 'c0100'), 'the adopted records reached the mirror');
    });

    it('a listed shard that 404s on the pre-write read is skipped, the write proceeds', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        await store.flush();
        serverFiles.set(shardName(store, 's0001'), JSON.stringify({
            v: 1, kind: 'shard', store: 'x', id: 's0001', records: [card(100, 1_700_100_000_000)],
        }));
        missingNames.add(shardName(store, 's0001'));
        await store.mutate(list => { list.unshift(card(1)); });
        assert.equal(await store.flush(), true, 'a vanished foreign shard blocks nothing');
        assert.deepEqual(store.snapshot().map(r => r.id).filter(id => id === 'c0100'), [],
            'the vanished foreign records were not adopted');
    });
});

describe('write-loop races', () => {
    it('a mutation coalesced into an in-flight tombstone write keeps the shard alive', async () => {
        const store = makeStore();
        await store.ready();
        for (let i = 0; i < 5; i++) await store.mutate(list => { list.unshift(card(i)); });
        // counts [4,1]: deleting c0004 leaves s0001 with just its tombstone —
        // the loop parks on that shard's upload…
        parkedUploadName = shardName(store, 's0001');
        const deleting = store.mutate(list => {
            const i = list.findIndex(r => r.id === 'c0004');
            list.splice(i, 1);
        });
        const turn = () => new Promise(resolve => setImmediate(resolve));
        for (let i = 0; i < 10 && releaseParkedUpload === null; i++) await turn();
        assert.ok(releaseParkedUpload, 'the tombstone write is parked in flight');
        // …and this mutation lands while it is parked: c0009 is placed into the dying s0001.
        const late = store.mutate(list => { list.unshift(card(9, 1_700_000_009_000)); });
        for (let i = 0; i < 5; i++) await turn();
        releaseParkedUpload();
        await Promise.all([deleting, late]);
        const written = JSON.parse(serverFiles.get(shardName(store, 's0001')));
        assert.deepEqual(written.records.map(r => r.id), ['c0009', 'c0004'],
            'the coalesced record and the tombstone share the shard — nothing was lost');
        assert.ok(Number.isFinite(written.records[1]._del), 'c0004 stays tombstoned');
        assert.ok(store.snapshot().some(r => r.id === 'c0009'));
        assert.equal(store.snapshot().some(r => r.id === 'c0004'), false);
        assert.equal(await store.flush(), true);
    });
});

describe('replace and meta', () => {
    it('replace() re-chunks the value by position and clobbers the server (no merge)', async () => {
        const store = makeStore();
        await store.ready();
        await store.mutate(list => { list.unshift(card(0)); });
        await store.flush();
        // A foreign record lands on the server between our writes:
        const shard = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        shard.records.unshift(card(50));
        serverFiles.set(shardName(store, 's0000'), JSON.stringify(shard));
        await store.replace([card(9), card(8), card(7), card(6), card(5)]);
        const written = JSON.parse(serverFiles.get(shardName(store, 's0000')));
        assert.deepEqual(written.records.map(r => r.id), ['c0008', 'c0007', 'c0006', 'c0005'],
            'restore clobbers: the foreign record is NOT merged back (shard-internal newest-first)');
        assert.deepEqual(store.snapshot().map(r => r.id), ['c0009', 'c0008', 'c0007', 'c0006', 'c0005']);
    });

    it('refs monolith migration: refs go to shards, folders go to the meta file', async () => {
        const n = labelCounter + 1;   // evaluated before makeStore increments
        const store = makeStore({
            shardedKey: 'refs',
            append: 'back',
            placeByStamp: false,
            monolithKey: 'data',
            empty: () => ({ refs: [], folders: [] }),
            countEntries: value => (Array.isArray(value?.refs) ? value.refs.length : null),
            meta: { name: `t${n}_meta.json`, keys: ['folders'], empty: () => ({ folders: [] }) },
        });
        serverFiles.set(`t${n}_old.json`, JSON.stringify({
            v: 1, data: { refs: [card(1), card(0)], folders: [{ id: 'f1', name: 'x' }] },
        }));
        assert.equal(await store.ready(), 'file');
        assert.deepEqual(store.snapshot().refs.map(r => r.id), ['c0001', 'c0000']);
        assert.deepEqual(store.snapshot().folders.map(f => f.id), ['f1']);
        const metaFile = JSON.parse(serverFiles.get(`t${n}_meta.json`));
        assert.deepEqual(metaFile.data.folders.map(f => f.id), ['f1']);
        const tomb = JSON.parse(serverFiles.get(`t${n}_old.json`));
        assert.equal(tomb.kind, 'migrated');
    });

    it('a failed meta upload during a refs migration retries; folders commit only with the migration', async t => {
        // The meta satellite upload is the migration's FIRST write: failing it
        // once must return 'unresolved' (nothing committed, monolith intact),
        // and the ready() retry must repeat the whole migration cleanly.
        // ready() parks on PROBE_RETRY_MS (10 s) between attempts — fake the clock.
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const n = labelCounter + 1;
        const store = makeStore({
            shardedKey: 'refs',
            append: 'back',
            placeByStamp: false,
            monolithKey: 'data',
            empty: () => ({ refs: [], folders: [] }),
            countEntries: value => (Array.isArray(value?.refs) ? value.refs.length : null),
            meta: { name: `t${n}_meta.json`, keys: ['folders'], empty: () => ({ folders: [] }) },
        });
        serverFiles.set(`t${n}_old.json`, JSON.stringify({
            v: 1, data: { refs: [card(1), card(0)], folders: [{ id: 'f1', name: 'x' }] },
        }));
        failUploadsOnce = true;   // exactly the next upload — the meta satellite — fails
        let settled = false;
        const ready = store.ready().then(result => { settled = true; return result; });
        const turn = () => new Promise(resolve => setImmediate(resolve));
        for (let i = 0; i < 5 && !settled; i++) {
            await turn();   // let the in-flight attempt settle (fetch stubs are microtask-based)
            t.mock.timers.tick(10_000);   // fire the retry sleep once attempt 1 scheduled it
        }
        assert.equal(await ready, 'file');
        assert.deepEqual(store.snapshot().refs.map(r => r.id), ['c0001', 'c0000']);
        assert.deepEqual(store.snapshot().folders.map(f => f.id), ['f1']);
        assert.equal(uploads.filter(u => u.name === `t${n}_meta.json`).length, 2,
            'the meta upload flew twice: the failed attempt and the retry');
        const metaFile = JSON.parse(serverFiles.get(`t${n}_meta.json`));
        assert.deepEqual(metaFile.data.folders.map(f => f.id), ['f1']);
        const tomb = JSON.parse(serverFiles.get(`t${n}_old.json`));
        assert.equal(tomb.kind, 'migrated', 'the monolith is tombstoned only after the migration commits');
    });

    it('meta carries a satellite array in its own file; mutate syncs it', async () => {
        // makeStore increments labelCounter, but the overrides object is
        // evaluated at the call site — pre-compute the label for meta.name.
        const n = labelCounter + 1;
        const store = makeStore({
            shardedKey: 'refs',
            append: 'back',
            placeByStamp: false,
            empty: () => ({ refs: [], folders: [] }),
            countEntries: value => (Array.isArray(value?.refs) ? value.refs.length : null),
            meta: { name: `t${n}_meta.json`, keys: ['folders'], empty: () => ({ folders: [] }) },
        });
        await store.ready();
        await store.mutate(data => {
            data.refs.push(card(0));
            data.folders.push({ id: 'f1', name: 'Пейзажи' });
        });
        await store.flush();
        const metaFile = JSON.parse(serverFiles.get(`t${n}_meta.json`));
        assert.deepEqual(metaFile.data.folders.map(f => f.id), ['f1']);
        assert.deepEqual(store.snapshot().folders.map(f => f.id), ['f1']);
        assert.deepEqual(store.snapshot().refs.map(r => r.id), ['c0000']);
        const shardTexts = [...serverFiles.entries()]
            .filter(([name]) => name.startsWith(store.shardPrefix))
            .map(([, text]) => text)
            .join('\n');
        assert.equal(shardTexts.includes('f1'), false, 'folders never touch the shard files');
    });
});

describe('gallery-index integration', () => {
    it('addCard writes a shard, never the monolith', async () => {
        const { addCard, listCards, resetGalleryStoreForTests } = await import('../src/gallery-index.js');
        resetGalleryStoreForTests();
        await addCard({ imagePath: 'user/images/default/uris_test.png', prompt: 'x', provenance: { chatId: 'c1' } });
        await listCards({ reconcile: false });
        const names = [...serverFiles.keys()];
        assert.ok(names.some(n => n.startsWith('uris_gallery_shard_')), 'shard written');
        assert.equal(names.some(n => n.includes('manifest')), false, 'no manifest file exists anymore');
        assert.equal(names.includes('uris_gallery.json'), false, 'monolith not touched by a fresh store');
        resetGalleryStoreForTests();
    });
});

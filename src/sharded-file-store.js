// @ts-check
/**
 * Sharded sibling of `file-store`: the same public contract (ready / mode /
 * snapshot / mutate / replace / persist / flush / flushOnUnload / footprint /
 * diagnostics / reset), but the record collection lives in fixed-size shard
 * files discovered through the user-files directory listing, so a mutation
 * uploads only the shards its records actually touched — a cost bounded by
 * SHARD_TARGET records no matter how large the collection grows. Files
 * (`data/<user>/user/files/<name>`):
 *
 *   <shardPrefix>sNNNN.json   { v, kind:'shard', store, id, records: [...] }
 *
 * Shard discovery is `POST /api/files/list` (SillyTavern ≥ 1.20): the old
 * manifest is gone — the listing is the shared view of which shard files
 * exist. Before every write settle the store lists again and ADOPTS shards
 * another writer added in the meantime, so a foreign shard is never
 * clobbered. A route that is missing (old tavern) or answers something that
 * is not a list puts the store readonly for the session ('no-file-list');
 * the config field `manifestName` stays accepted but is never written or
 * read as a file.
 *
 * Shard rows are ordered by id ASC = logical collection order (oldest first).
 * A gallery shard (`append: 'front'`, mirror is newest-first) stores its
 * records newest-first; refs shards (`append: 'back'`) keep insertion order.
 * A record never moves between shards after placement — new records go to the
 * newest shard, opening the next one at target size. Records arriving out of
 * range (via merge from another device) are placed by `placeStamp` into the
 * shard holding their stamp, overflowing it rather than splitting.
 *
 * Deletions are TOMBSTONES: removing a record from the mirror replaces it in
 * its shard with `{ id, _del }` instead of splicing it out, so the deletion
 * is an explicit server-side change other tabs' merges honor (the shared
 * `mergeServerValue` already stamps `_del` records). Tombstones never appear
 * `mergeServerValue` already stamps `_del` records). Tombstones never appear
 * in `recordList()` / `snapshot()`, and they are never removed from the shard
 * files: a tab that loaded before the deletion must still meet it on its next
 * write, however long that tab stays open (about 40 bytes per deletion).
 *
 * The mirror handed to mutators is byte-compatible with `createFileStore`:
 * the full logical value. Writes diff the mirror against per-shard state by
 * record id and mark dirty shards; the serialized write loop re-reads each
 * dirty shard, three-way merges it (the shared `mergeServerValue`), and
 * uploads it — the same concurrent-writer safety as `mergeWithServer`, at
 * shard size.
 *
 * Modes follow file-store: 'unknown' → 'file' | 'readonly'. Extra refusal
 * reasons: 'shard-unreadable' — the listing named a shard the server cannot
 * deliver (corrupt/newer; a thrown read is transient and retries via
 * ready()): the merge base is incomplete, so writes are refused for the
 * session instead of silently clobbering the missing part. 'no-file-list' —
 * the directory listing is unusable: collections are read-only, the message
 * asks for SillyTavern 1.20 or newer.
 */

import { log, warn, unrefTimer } from './core.js';
import { recordDiagnosticEvent } from './diagnostic-events.js';
import {
    mergeServerValue, parseVersionedDoc, registerFileStoreForDiagnostics, createFileStore,
} from './file-store.js';
import {
    KEEPALIVE_BODY_LIMIT, textToBase64, listFiles, readFile, uploadFile, deleteFile, probeUserFiles,
} from './store/transport.js';

const PROBE_RETRY_MS = 10 * 1000;
const FAILURE_TOAST_INTERVAL = 5000;

function clone(value) {
    return structuredClone(value);
}

/** Plain-data equality for diffing mirror records against the pre-mutate snapshot. */
function sameRecord(a, b) {
    if (a === b) return true;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/** True when a record is a deletion tombstone rather than live data. */
function isTombstone(record) {
    return !!record && typeof record._del === 'number';
}

/** Edit time of a record; a tombstone is stamped by the time of its deletion. */
function recordStamp(record) {
    if (Number.isFinite(record?.updatedAt)) return record.updatedAt;
    return Number.isFinite(record?._del) ? record._del : 0;
}

function defaultCountEntries(value) {
    if (Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    return null;
}

// ── Server surface ── (transport.js owns the HTTP; the Data Maid shield is
// rebuilt from the listing and the live records — see store/shield.js)

/** Full-file atomic upload of one document; returns its JSON length in bytes. */
async function uploadDoc(name, doc) {
    const json = JSON.stringify(doc);
    await uploadFile(name, textToBase64(json));
    return json.length;
}

/**
 * Server-side deletion through the official POST /api/files/delete route
 * (ST ≥ 1.19; раньше считалось, что маршрута нет — опровергнуто, files.js:54).
 * 404 считается успехом: файл уже исчез.
 */
async function deleteDocFile(name) {
    const ok = await deleteFile(name);
    if (!ok) throw new Error('delete failed');
}

// ── Document shapes ──

function shardDoc(storeName, version, id, records) {
    return { v: version, kind: 'shard', store: storeName, id, records };
}

function tombstoneDoc(storeName, version) {
    return { v: version, kind: 'migrated', store: storeName };
}

function parseShard(text, version) {
    const parsed = parseVersionedDoc(text, { version });
    if (parsed.reason === 'corrupt') return parsed;
    const doc = parsed.value;
    if (!doc || doc.kind !== 'shard' || !Array.isArray(doc.records)) return { reason: 'corrupt' };
    // Rows without an id cannot take part in placement or merge — junk from a
    // damaged write is skipped at the door.
    return { reason: parsed.reason, value: doc.records.filter(r => r && r.id != null) };
}

/** Monolith parse for migration: `kind:'migrated'` means "already moved". */
function parseMonolith(text, version, key) {
    const parsed = parseVersionedDoc(text, { version });
    if (parsed.reason === 'corrupt') return parsed;
    // A tombstone — even a newer-versioned one — means "nothing to migrate": the shards of that newer build refuse at their own parse.
    if (parsed.value?.kind === 'migrated') return { reason: 'migrated' };
    const records = parsed.value?.[key];
    // The value differs by store: the gallery rides `key` as a bare array, refs
    // as a `{ refs, folders }` object — the sharded collection then rides
    // `shardedKey` inside it. Anything else is not this store's monolith.
    if (!Array.isArray(records) && (records === null || typeof records !== 'object')) return { reason: 'corrupt' };
    return { reason: parsed.reason, value: records };
}

// ── Store factory ── (the public contract is complete: ready / mode /
// snapshot / mutate / replace / persist / flush / flushOnUnload / footprint)

export function createShardedFileStore(config) {
    const {
        label,
        manifestName,                 // accepted for older callers; no file anymore
        shardPrefix,
        version = 1,
        monolithName = null,
        monolithKey = 'data',
        shardTarget = 250,
        append = 'front',
        placeByStamp = false,
        placeStamp = r => (Number.isFinite(r?.createdAt) ? r.createdAt : 0),
        empty = () => [],
        shardedKey = null,            // null: the mirror IS the record array (gallery); a string: the array rides mirror[key] (refs)
        countEntries = defaultCountEntries,
        mergeWithServer = true,
        keepaliveLimit = KEEPALIVE_BODY_LIMIT,
        now = Date.now,               // injectable clock (tombstone stamps)
        onWriteFailure = null,
        meta = null,
    } = config;

    const shardFileName = id => `${shardPrefix}${id}.json`;

    // Small satellite arrays (refs folders) that must not ride the shard
    // files: the listing is derived from shard names alone, so anything not
    // derivable from the shards lives in its own plain file-store.
    const metaStore = meta ? createFileStore({
        label: `${label}-meta`,
        name: meta.name,
        version,
        key: 'data',
        empty: meta.empty || (() => ({})),
        mergeWithServer: true,
        onWriteFailure,
    }) : null;

    let mode = 'unknown';
    let readyPromise = null;
    let mirror = null;             // logical value; same shape as a file-store mirror
    let shards = [];               // known shard rows [{id, count, min, max}], id ASC
    let shardState = new Map();    // id → { records: [...], base: [...] | null }
    let recordShard = new Map();   // LIVE record id → shard id (placement, frozen; tombstones are not registered)
    let dirtyShards = new Set();
    let suppressMergeOnce = false; // migration / replace clobber the server, no merge
    let shardsLoadedFromServer = false;   // shards came from a listing load this session (migration 'done' check)
    let writeJob = null;
    let lastWriteOk = true;
    let lastFailureToastAt = 0;
    let totalBytes = null;
    let lastError = null;
    // Session-level persist refusal — WHY the mode is readonly
    // ('no-user-files' | 'newer-version' | 'shard-unreadable' |
    // 'no-file-list'). schedulePersist reports this cause instead of guessing.
    let writeBlockedReason = null;
    const refusedNotified = new Set();

    function emit(event, fields = {}) {
        try {
            recordDiagnosticEvent({
                event,
                stage: 'storage',
                level: fields.level,
                outcome: fields.result || null,
                durationMs: fields.ms,
                details: { store: label, ...fields },
            });
        } catch { /* diagnostics must never break storage */ }
    }

    function notifyFailure(cause) {
        // One window throttles warn AND toast: every failed write already
        // lands in the diagnostic journal, the log ring must not flood either.
        const nowMs = Date.now();
        if (nowMs - lastFailureToastAt < FAILURE_TOAST_INTERVAL) return;
        lastFailureToastAt = nowMs;
        warn(`sharded-store[${label}]:`, cause?.message || cause);
        try {
            if (onWriteFailure) onWriteFailure(cause);
            else globalThis.toastr?.error?.(`Не удалось сохранить «${label}» на сервер.`);
        } catch { /* no toastr in tests */ }
    }

    function refusePersist(reason) {
        lastWriteOk = false;
        lastError = reason;
        if (refusedNotified.has(reason)) return;
        refusedNotified.add(reason);
        emit('store-write-skipped', { store: label, reason, level: 'warn' });
        warn(`sharded-store[${label}]: writes refused (${reason})`);
        try {
            const messages = {
                'newer-version': `«${label}»: данные записаны более новой версией расширения — обновите UR Image Studio; запись отключена.`,
                'no-user-files': `«${label}»: SillyTavern не поддерживает файловое хранилище (обновите SillyTavern); запись отключена.`,
                'shard-unreadable': `«${label}»: не удалось прочитать часть данных при запуске — запись заблокирована, чтобы не потерять остальное. Перезагрузите страницу.`,
                'no-file-list': `«${label}»: нужна SillyTavern 1.20 или новее — запись отключена.`,
            };
            const message = messages[reason] || `«${label}»: запись отключена (${reason}).`;
            if (onWriteFailure) onWriteFailure(new Error(reason));
            else globalThis.toastr?.error?.(message);
        } catch { /* no toastr in tests */ }
    }

    // ── Placement state helpers ──

    function rowFor(id) { return shards.find(row => row.id === id); }

    function recomputeRow(id) {
        const state = shardState.get(id);
        const row = rowFor(id);
        let min = null, max = null;
        for (const record of state.records) {
            if (isTombstone(record)) continue;   // tombstones carry no stamp
            const stamp = placeStamp(record);
            if (min === null || stamp < min) min = stamp;
            if (max === null || stamp > max) max = stamp;
        }
        row.count = state.records.length;
        row.min = min;
        row.max = max;
    }

    function nextShardId() {
        const last = shards.length ? shards[shards.length - 1].id : null;
        const n = last ? parseInt(last.slice(1), 10) + 1 : 0;
        return 's' + String(n).padStart(4, '0');
    }

    /** Register a shard's records as the local state for `id` (no dirt). */
    function adoptShard(id, records) {
        shardState.set(id, { records, base: clone(records) });
        for (const record of records) {
            if (isTombstone(record)) continue;   // not a live placement — no re-tombstoning, no re-placement
            if (!recordShard.has(String(record.id))) recordShard.set(String(record.id), id);
        }
        shards.push({ id, count: records.length, min: null, max: null });
        recomputeRow(id);
    }

    /** The logical collection in mirror order, per `shardedKey`. */
    function recordList() {
        if (shardedKey) return Array.isArray(mirror?.[shardedKey]) ? mirror[shardedKey] : [];
        return Array.isArray(mirror) ? mirror : [];
    }

    /**
     * Rebuild the mirror from shard state. Rows are kept sorted by id ASC
     * (oldest first). Gallery shards store newest-first, so the newest-first
     * mirror (`append: 'front'`) concatenates shards in REVERSE id order; refs
     * shards keep insertion order (`append: 'back'`) and concatenate ASC.
     * Tombstones live only in the shard state — they are filtered out, so
     * recordList() / snapshot() never return them.
     */
    function rebuildMirrorFromShards() {
        shards.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const ordered = append === 'front' ? [...shards].reverse() : shards;
        const all = ordered.flatMap(row => shardState.get(row.id).records);
        // One record per id: two writers can put the same id into different
        // shards, and the per-shard merge cannot see across shards. The newest
        // copy wins; the others wait in their files until that shard is rewritten.
        const winner = new Map();
        for (const record of all) {
            const key = String(record.id);
            const best = winner.get(key);
            if (!best || recordStamp(record) > recordStamp(best)) winner.set(key, record);
        }
        const list = all.filter(record => winner.get(String(record.id)) === record && !isTombstone(record));
        if (shardedKey) { mirror[shardedKey] = list; return; }
        mirror = list;
    }

    // ── Meta satellite ──

    /** Hydrate the mirror's satellite keys from the meta store. */
    async function hydrateMeta() {
        if (!metaStore || !meta?.keys?.length) return;
        await metaStore.ready();
        const satellite = metaStore.snapshot() || meta.empty();
        for (const key of meta.keys) mirror[key] = clone(satellite[key]);
    }

    /** Push the mirror's satellite keys into the meta store when they differ. */
    async function syncMeta(force = false) {
        if (!metaStore || !meta?.keys?.length) return;
        const satellite = {};
        for (const key of meta.keys) satellite[key] = clone(mirror[key]);
        const current = metaStore.snapshot();
        if (!force && JSON.stringify(current) === JSON.stringify(satellite)) return;
        await metaStore.mutate(m => {
            for (const k of Object.keys(m)) delete m[k];
            Object.assign(m, satellite);
        });
        await metaStore.flush();
    }

    // ── Load ──

    /** Shard ids hidden in a listing: `<shardPrefix>sNNNN.json` names only. */
    function shardIdsFromListing(names) {
        const ids = [];
        for (const name of names) {
            if (typeof name !== 'string' || !name.startsWith(shardPrefix)) continue;
            const tail = name.slice(shardPrefix.length);
            if (!/^s\d+\.json$/.test(tail)) continue;
            ids.push(tail.slice(0, -'.json'.length));
        }
        return ids.sort();
    }

    /**
     * Load every shard the listing named, in parallel. A genuinely
     * undeliverable shard (corrupt/newer ONLY) makes the whole store readonly:
     * the merge base would be incomplete and a write could silently clobber
     * the missing part. A 404 is not a refusal — the file was deleted between
     * the listing and the read, so it contributes nothing. A THROWN read
     * (5xx / surface unreachable) is transient, not absence — it returns null
     * so the caller's detectAndLoadOnce restarts the whole load via ready()
     * instead of bricking the session readonly.
     * @returns {Promise<{bytes:number}|null|false>} loaded / retry / readonly
     */
    async function loadShards(ids) {
        let bytes = 0;
        const results = await Promise.all(ids.map(async id => {
            try {
                const text = await readFile(shardFileName(id));
                if (text === null) return { id, reason: 'gone' };
                const parsed = parseShard(text, version);
                if (parsed.reason === 'found' || parsed.reason === 'older') {
                    bytes += text.length;
                    return { id, reason: 'ok', records: parsed.value };
                }
                return { id, reason: parsed.reason };
            } catch {
                return { id, reason: 'transient' };
            }
        }));
        const bad = results.find(result => result.reason !== 'ok' && result.reason !== 'gone');
        if (bad) {
            if (bad.reason === 'transient') return null;   // not proof of absence — retry via ready()
            mode = 'readonly';
            writeBlockedReason = 'shard-unreadable';
            emit('store-mode', { store: label, result: 'readonly', reason: 'shard-unreadable', shard: bad.id });
            log(`sharded-store[${label}]: mode=readonly (shard ${bad.id} ${bad.reason})`);
            refusePersist('shard-unreadable');
            return false;
        }
        for (const result of results) {
            if (result.reason === 'ok') adoptShard(result.id, result.records);
        }
        return { bytes };
    }

    function refuseNoFileList() {
        mode = 'readonly';
        writeBlockedReason = 'no-file-list';
        emit('store-mode', { store: label, result: 'readonly', reason: 'no-file-list' });
        refusePersist('no-file-list');
    }

    async function detectAndLoadOnce() {
        const started = Date.now();
        let probe;
        try {
            probe = await probeUserFiles();
        } catch {
            return null;   // surface unreachable — ready() keeps retrying
        }
        if (!probe.ok) {
            mode = 'readonly';
            writeBlockedReason = 'no-user-files';
            mirror = empty();
            emit('store-mode', { store: label, result: 'readonly', reason: 'no-user-files' });
            refusePersist('no-user-files');
            return mode;
        }
        mode = 'file';

        // Shard discovery — the manifest's replacement. The listing is the
        // shared truth about which shard files exist.
        let names;
        try {
            names = await listFiles(shardPrefix);
        } catch (cause) {
            if (cause?.code === 'malformed') {
                mirror = empty();
                refuseNoFileList();
                return mode;
            }
            return null;   // list not answering — the load retries via ready()
        }
        if (names === null) {
            mirror = empty();
            refuseNoFileList();
            return mode;
        }

        let ids = shardIdsFromListing(names);
        // Initialize the mirror BEFORE adopting/migrating: rebuildMirrorFromShards()
        // writes through `mirror[shardedKey]`, which would throw on a null
        // mirror (and memoize a rejected readyPromise). empty() keeps the
        // store's shape — a refs store keeps its folders.
        mirror = empty();

        let bytes = 0;
        if (ids.length) {
            const loaded = await loadShards(ids);
            if (loaded === null) return null;   // transient shard read — the load retries via ready()
            if (!loaded) return mode;           // readonly: an undeliverable listed shard
            rebuildMirrorFromShards();
            bytes = loaded.bytes;
            shardsLoadedFromServer = true;
        }

        if (!ids.length && !monolithName) {
            emit('store-mode', { store: label, result: 'file', reason: 'missing' });
            emit('store-load', { store: label, result: 'missing', entries: countEntries(mirror), bytes: 0, ms: Date.now() - started });
            return mode;
        }

        if (monolithName) {
            const verdict = await attemptMigration();
            if (verdict === 'unresolved') return null;   // monolith unreadable right now — retry
            if (verdict === 'refused') return mode;
            if (verdict === 'fresh') {
                emit('store-mode', { store: label, result: 'file', reason: 'missing' });
                emit('store-load', { store: label, result: 'missing', entries: countEntries(mirror), bytes: 0, ms: Date.now() - started });
            }
            // 'migrated' / 'done': attemptMigration reported itself; the
            // satellite keys (refs folders) still come from the meta store.
        }

        if (metaStore) await hydrateMeta();
        if (ids.length) {
            emit('store-mode', { store: label, result: 'file', reason: 'listing' });
            emit('store-load', { store: label, result: 'listing', entries: countEntries(mirror), bytes, ms: Date.now() - started });
            log(`sharded-store[${label}]: mode=file, ${shards.length} shard(s), ${countEntries(mirror)} entr(ies)`);
        }
        return mode;
    }

    /**
     * Resolve the store mode once per session. While the user-files surface is
     * unreachable the promise stays pending and the probe repeats after the
     * retry window: there is nothing honest to resolve with, and callers'
     * `await ready()` simply waits for storage to answer.
     */
    function ready() {
        if (!readyPromise) {
            readyPromise = (async () => {
                for (;;) {
                    const result = await detectAndLoadOnce();
                    if (result !== null) return result;
                    // unref: бесконечный probe-цикл не должен держать процесс Node
                    // живым в тестах (см. unrefTimer в core.js).
                    await new Promise(resolve => unrefTimer(setTimeout(resolve, PROBE_RETRY_MS)));
                }
            })();
        }
        return readyPromise;
    }

    // ── Mutation diff ──

    /** Chunk helper: the logical list oldest-first, regardless of append side. */
    function oldestFirst(list) {
        return append === 'front' ? [...list].reverse() : list;
    }

    /**
     * Place one new record. In-range adds go to the newest shard (opening the
     * next one at target size). A record older than the newest shard's range
     * (arrived via merge/import) is placed by `placeStamp` into the shard that
     * holds its stamp — overflowing it rather than splitting, so placement
     * stays deterministic across devices without B-tree machinery.
     * @returns {boolean} true when the record landed OUT of the newest shard
     *          (the mirror then needs a canonical-order rebuild)
     */
    function placeRecord(record) {
        const stamp = placeStamp(record);
        if (placeByStamp && shards.length && stamp < shards[shards.length - 1].min) {
            let target = shards[0];   // older than everything → the oldest shard
            for (const row of shards) {
                if (stamp <= row.max) { target = row; break; }
            }
            const state = shardState.get(target.id);
            let idx = state.records.length;   // default: the oldest edge
            if (append === 'front') {
                idx = state.records.findIndex(r => placeStamp(r) < stamp);
                if (idx === -1) idx = state.records.length;
            } else {
                idx = state.records.findIndex(r => placeStamp(r) > stamp);
                if (idx === -1) idx = state.records.length;
            }
            state.records.splice(idx, 0, record);
            recordShard.set(String(record.id), target.id);
            recomputeRow(target.id);
            dirtyShards.add(target.id);
            return true;
        }
        if (!shards.length || shards[shards.length - 1].count >= shardTarget) {
            adoptShard(nextShardId(), []);
        }
        const row = shards[shards.length - 1];
        const state = shardState.get(row.id);
        if (append === 'front') state.records.unshift(record);
        else state.records.push(record);
        recordShard.set(String(record.id), row.id);
        recomputeRow(row.id);
        dirtyShards.add(row.id);
        return false;
    }

    /**
     * Diff the mirror against the pre-mutate snapshot. New records are placed
     * (frozen assignment), updated records mark their shard, removed records
     * become tombstones in theirs — the removal must survive on the server,
     * so the record is replaced by `{ id, _del }` instead of being spliced
     * out (and its placement registry entry is dropped: the tombstone is not
     * a live record, it must not be re-tombstoned with a fresh stamp later).
     */
    function syncFromMirror(before) {
        const list = recordList();
        const seen = new Set();
        let changed = false;
        let outOfRange = false;
        for (const record of list) {
            const id = String(record.id);
            seen.add(id);
            const sid = recordShard.get(id);
            if (sid === undefined) {
                if (placeRecord(record)) outOfRange = true;
                changed = true;
                continue;
            }
            if (!sameRecord(before.get(id), record)) {
                const state = shardState.get(sid);
                const idx = state.records.findIndex(r => String(r.id) === id);
                if (idx !== -1) state.records[idx] = record;
                recomputeRow(sid);
                dirtyShards.add(sid);
                changed = true;
            }
        }
        for (const [id, sid] of recordShard) {
            if (seen.has(id)) continue;
            recordShard.delete(id);
            const state = shardState.get(sid);
            const idx = state.records.findIndex(r => String(r.id) === id);
            if (idx !== -1) {
                state.records[idx] = { id, _del: now() };
                recomputeRow(sid);
                dirtyShards.add(sid);
                changed = true;
            }
        }
        // After the removals too: the rebuild must see the settled shard state,
        // or a record deleted by the same mutation would stay in the mirror.
        if (outOfRange) rebuildMirrorFromShards();   // canonical newest-first order
        return changed;
    }

    // ── Persist: serialized loop — listing first, then dirty shards ──

    function schedulePersist() {
        if (mirror === null) return Promise.resolve(false);
        if (mode === 'readonly') { refusePersist(writeBlockedReason || 'newer-version'); return Promise.resolve(false); }
        if (mode !== 'file') return Promise.resolve(false);
        if (!writeJob) writeJob = runWriteLoop();
        return writeJob;
    }

    /**
     * Merge the server copy of one shard into the local records. Returns the
     * records to upload (local when there is nothing to blend). A `newer`
     * shard refuses the write for the session.
     */
    async function mergeShardWithServer(id, local) {
        if (!mergeWithServer || suppressMergeOnce) return { records: local };
        const text = await readFile(shardFileName(id));
        if (text === null) return { records: local };   // 404: nothing on server
        const parsed = parseShard(text, version);
        if (parsed.reason === 'newer') { refusePersist('newer-version'); return { records: null, refused: true }; }
        if (parsed.reason !== 'found' && parsed.reason !== 'older') return { records: local };
        const state = shardState.get(id);
        const merged = mergeServerValue(state.base || [], parsed.value, local);
        if (merged === null) return { records: local };
        return { records: merged };
    }

    /**
     * Splice merged records back: the shard state becomes the merged array,
     * `append: 'front'` shards are re-sorted newest-first (merge appends
     * foreign additions at the end; the stamp order is the shard contract),
     * and the mirror is rebuilt so reads see the true state. Tombstones that
     * came back from the merge are kept in the shard but NOT registered as
     * live placements.
     */
    function applyMergedRecords(id, records) {
        const state = shardState.get(id);
        if (append === 'front') {
            records.sort((a, b) => placeStamp(b) - placeStamp(a));
        }
        // Merged-in foreign records must join the placement registry, or the
        // next sync would see them as unplaced and re-place them as new —
        // duplicating them across (or within) shards, persistent on reload.
        for (const record of records) {
            if (isTombstone(record)) continue;
            const key = String(record.id);
            if (!recordShard.has(key)) recordShard.set(key, id);
        }
        state.records = records;
        recomputeRow(id);
        rebuildMirrorFromShards();
    }

    /**
     * Pre-write listing — the manifest's replacement as the shared view of
     * which shard files exist. Shards another writer added since this session
     * loaded are ADOPTED: their records join the shard state and the mirror,
     * and this session never rewrites their files. Under `suppressMergeOnce`
     * (migration / replace) the server is clobbered rather than merged, so
     * the listed shards it does not know are surplus: they are handed to the
     * caller, who deletes them once the new shards are on the server.
     * @returns {Promise<boolean>} false — the write must stop with the queued
     *   shards still dirty (route missing, list not answering, or a foreign
     *   shard that cannot be read).
     */
    async function refreshShardListing(surplus) {
        if (!mergeWithServer) return true;
        let names;
        try {
            names = await listFiles(shardPrefix);
        } catch (cause) {
            if (cause?.code === 'malformed') {
                refuseNoFileList();
            } else {
                // A network failure is not proof of anything — retry the whole
                // settle on the next mutation/flush; nothing was written.
                warn(`sharded-store[${label}]: pre-write listing failed:`, cause?.message || cause);
                emit('store-write-skipped', { store: label, reason: 'list-error', level: 'warn' });
            }
            return false;
        }
        if (names === null) {
            refuseNoFileList();
            return false;
        }
        for (const id of shardIdsFromListing(names)) {
            if (rowFor(id)) continue;
            if (suppressMergeOnce) { surplus.push(shardFileName(id)); continue; }
            let text;
            try {
                text = await readFile(shardFileName(id));
            } catch (cause) {
                // Not proof of absence (5xx): dropping the file would orphan
                // live foreign data. Stop the settle — the next one retries.
                warn(`sharded-store[${label}]: foreign shard ${id} unreadable:`, cause?.message || cause);
                emit('store-write-skipped', { store: label, reason: 'adopt-error', shard: id, level: 'warn' });
                return false;
            }
            if (text === null) continue;   // deleted between list and read
            const parsed = parseShard(text, version);
            if (parsed.reason === 'newer') {
                refusePersist('newer-version');
                return false;
            }
            if (parsed.reason !== 'found' && parsed.reason !== 'older') continue;   // unreadable foreign file — leave it be
            adoptShard(id, parsed.value);
            rebuildMirrorFromShards();   // adopted records must reach the mirror
        }
        return true;
    }

    /**
     * Upload one dirty shard with a pre-write merge. The merged content (if
     * any) becomes the mirror's version of those records before the upload.
     */
    async function writeShard(id) {
        const started = Date.now();
        const state = shardState.get(id);
        const { records, refused } = await mergeShardWithServer(id, state.records);
        if (refused) return false;
        if (records !== state.records) applyMergedRecords(id, records);
        const bytes = await uploadDoc(shardFileName(id), shardDoc(label, version, id, records));
        state.base = clone(records);
        totalBytes = bytes;
        emit('store-write', { store: label, result: 'success', shard: id, entries: records.length, bytes, ms: Date.now() - started });
        return true;
    }

    async function runWriteLoop() {
        let ok = true;
        let failed = null;
        const deletionsThisRun = [];
        try {
            // The listing must succeed before anything is written: a settle
            // that cannot see the shared shard set stops here with its queued
            // shards still dirty (flush() reports false; nothing was written).
            if (!(await refreshShardListing(deletionsThisRun))) {
                ok = false;
                lastWriteOk = false;   // flush() must report the unfinished write
            } else {
                while (true) {
                    const id = dirtyShards.values().next().value;
                    if (id === undefined) break;
                    dirtyShards.delete(id);
                    try {
                        if (!(await writeShard(id))) { ok = false; break; }
                    } catch (cause) {
                        dirtyShards.add(id);   // stays pending: next mutation or flush retries
                        failed = { cause, shard: id };
                        break;
                    }
                }
                // Surplus shard files (a replace re-chunked the collection
                // into fewer shards) go only now, after every new shard
                // reached the server: a failed restore keeps the old files.
                if (ok && !failed && deletionsThisRun.length) {
                    for (const name of deletionsThisRun) {
                        try {
                            await deleteDocFile(name);
                            emit('store-write', { store: label, result: 'success', shard: name, entries: 0, deleted: true });
                        } catch (cause) {
                            // Status quo: the surplus file stays on disk. The
                            // write is not failed — every new shard is on the server.
                            warn(`sharded-store[${label}]: surplus shard delete failed (file kept): ${cause.message || cause}`);
                            emit('store-write', { store: label, result: 'success', shard: name, entries: 0, deleted: false, level: 'warn' });
                        }
                    }
                }
            }
        } finally {
            writeJob = null;
            if (ok) suppressMergeOnce = false;   // a completed clobber merges again afterwards; a failed one stays queued
        }
        if (failed) {
            ok = false;
            lastWriteOk = false;
            lastError = String(failed.cause?.message || failed.cause);
            emit('store-write', { store: label, result: 'error', shard: failed.shard, level: 'error', reason: lastError });
            notifyFailure(failed.cause);
        } else if (ok) {
            lastWriteOk = true;
            lastError = null;
        }
        return ok;
    }

    // ── Migration ──

    /**
     * Monolith → shards, for stores that predate sharding. Shards are written
     * first (without merge — the monolith is the migration authority; two
     * simultaneous migrations produce identical content and converge), the
     * tombstone upload of the monolith commits the migration. The tombstone
     * is also the marker that migration is done: while it is missing (an
     * interrupted attempt, or the one lost write) the migration re-runs only
     * when the loaded shards do NOT cover the monolith's record ids — an
     * interrupted attempt left a partial prefix behind, while a completed
     * migration whose tombstone failed has every id in place, and re-chunking
     * the monolith over those shards would revert post-migration edits.
     * @returns {Promise<'migrated'|'done'|'fresh'|'refused'|'unresolved'>}
     */
    async function attemptMigration() {
        let text;
        try { text = await readFile(monolithName); } catch { return 'unresolved'; }
        if (text === null) return 'fresh';
        const parsed = parseMonolith(text, version, monolithKey);
        // Already migrated (tombstoned monolith — even a newer-versioned one):
        // nothing to move, nothing to write — the store comes up as loaded.
        if (parsed.reason === 'migrated') return 'migrated';
        if (shards.length && parsed.reason !== 'found' && parsed.reason !== 'older') {
            // Shards exist and the monolith holds no readable data (a newer
            // build's or a corrupt file): the shards own the data — ignore it,
            // exactly like the old manifest path never re-read the monolith.
            return 'done';
        }
        if (parsed.reason === 'newer') {
            mode = 'readonly';
            writeBlockedReason = 'newer-version';
            emit('store-mode', { store: label, result: 'readonly', reason: 'newer-version' });
            refusePersist('newer-version');
            return 'refused';
        }
        const body = parsed.reason === 'found' || parsed.reason === 'older' ? parsed.value : null;
        if (body === null) {
            // A corrupt monolith is not a tombstone: come up empty and loud,
            // leave the file untouched so a hand-fix can migrate later
            // (mirrors the monolith-shape guard below).
            emit('store-migrated', { store: label, result: 'error', reason: 'monolith-corrupt' });
            warn(`sharded-store[${label}]: monolith is corrupt — migration skipped`);
            mirror = empty();
            return 'migrated';
        }
        // Monolith values differ by store: the gallery is a bare array, refs is
        // `{ refs, folders }` — the sharded collection rides `shardedKey`. A
        // collection that is not an array gets the honest early-out, whichever
        // shape the store has: a hand-corrupted gallery `cards` (an object)
        // would crash `oldestFirst` and brick the session on a memoized
        // rejected ready(); a refs monolith whose `shardedKey` went misshapen
        // would migrate empty and tombstone, silently destroying the companion
        // data that lives alongside it (the refs folders). The mirror is
        // already `empty()` and the mode is 'file': come up empty and loud,
        // and leave the monolith untouched (no tombstone, no writes) so a
        // hand-fixed file can still migrate later.
        const records = shardedKey
            ? (Array.isArray(body[shardedKey]) ? body[shardedKey] : null)
            : body;
        if (!Array.isArray(records)) {
            if (shards.length) return 'done';   // misshapen monolith, live shards: the shards win
            emit('store-migrated', { store: label, result: 'error', reason: 'monolith-shape' });
            warn(`sharded-store[${label}]: monolith has an unexpected shape — migration skipped`);
            mirror = empty();
            return 'migrated';
        }
        // A completed migration whose tombstone write got lost: the server's
        // shards already hold every monolith record (live or tombstoned).
        // Re-chunking the monolith over them would revert post-migration
        // edits — leave the monolith in place; it stays unread until a manual
        // cleanup. Only Server-loaded shards count: leftover in-memory state
        // from an interrupted attempt in THIS session must not block the
        // idempotent retry.
        const shardRecordIds = new Set();
        for (const state of shardState.values()) {
            for (const record of state.records) shardRecordIds.add(String(record.id));
        }
        const covered = records.length > 0 &&
            records.every(r => shardRecordIds.has(String(r.id)));
        if (shards.length && shardsLoadedFromServer && covered) return 'done';
        if (shardedKey && body && metaStore && meta?.keys?.length) {
            // Satellite arrays (refs folders) ride the meta store, never shards;
            // the legacy monolith is their only pre-migration home. Without this
            // hand-off a tombstoned monolith would destroy the companion data.
            // Runs before the shard commit: a retried migration re-writes the
            // same satellite (mergeWithServer makes the repeat idempotent).
            await metaStore.ready();
            const satellite = {};
            for (const key of meta.keys) {
                if (Array.isArray(body[key])) satellite[key] = clone(body[key]);
            }
            await metaStore.mutate(m => {
                for (const k of Object.keys(m)) delete m[k];
                Object.assign(m, satellite);
            });
            const flushed = await metaStore.flush();
            // A transient meta-upload failure must not commit the migration:
            // shards + tombstone would strand folders that only lived in the
            // monolith. 'unresolved' sends ready() into the idempotent retry —
            // the monolith is untouched and this attempt has written no shards.
            // A readonly meta store (a newer build's meta file) stays as-is:
            // there the mutate no-ops and the newer document owns the data.
            if (!flushed && metaStore.mode() === 'file') return 'unresolved';
        }
        // A retried migration (an earlier attempt failed mid-write) starts
        // from a clean slate: re-adopting chunks onto the leftover placement
        // state would renumber them past the already-written shards and
        // duplicate every record on the server.
        shards = [];
        shardState = new Map();
        recordShard = new Map();
        dirtyShards = new Set();
        shardsLoadedFromServer = false;
        const ordered = oldestFirst(records);
        for (let i = 0; i < ordered.length; i += shardTarget) {
            const chunk = ordered.slice(i, i + shardTarget);
            if (append === 'front') chunk.reverse();   // shard-internal newest-first
            const id = nextShardId();
            adoptShard(id, chunk);
            dirtyShards.add(id);
        }
        rebuildMirrorFromShards();   // the mirror must reflect the migrated records
        suppressMergeOnce = true;   // the monolith is the migration authority
        const outcome = await runWriteLoop();
        if (!outcome) return 'unresolved';
        try {
            await uploadDoc(monolithName, tombstoneDoc(label, version));
        } catch (cause) {
            // The migration has committed (the shards are on the server), so a
            // failed tombstone is mostly benign: the next ready() finds every
            // monolith id already in the shards and skips re-chunking ('done').
            emit('store-migrated', { store: label, result: 'error', reason: String(cause?.message || cause) });
            warn(`sharded-store[${label}]: tombstone upload failed:`, cause?.message || cause);
            return 'migrated';
        }
        emit('store-migrated', { store: label, result: 'ok', shards: shards.length, entries: records.length });
        log(`sharded-store[${label}]: migrated ${records.length} record(s) into ${shards.length} shard(s)`);
        return 'migrated';
    }

    const store = {
        label,
        name: manifestName,
        manifestName,
        shardPrefix,

        ready,
        mode: () => mode,
        isFileMode: () => mode === 'file',
        snapshot() { return mirror === null ? null : clone(mirror); },
        async mutate(mutator, { persist: shouldPersist = true } = {}) {
            await ready();
            if (mirror === null) mirror = empty();
            // The pre-mutate snapshot must be a COPY: mutators edit records in
            // place, so reference or same-object comparison would never see
            // their changes.
            const before = new Map(recordList().map(record => [String(record.id), clone(record)]));
            const result = mutator(mirror);
            const changed = syncFromMirror(before);
            // Satellite keys ride their own meta store, ahead of the shard
            // persist: a folders-only edit leaves the shard diff "unchanged",
            // yet the mirror change must still reach the meta file.
            if (metaStore) await syncMeta();
            // Awaited: when `mutate` resolves, its write has landed (callers
            // and tests read server state right after; the loop still coalesces
            // mutations issued while it is in flight).
            // КОНТРАКТ (write-through): в отличие от file-близнеца (write-behind,
            // резолвится после применения к зеркалу) — здесь промис ждёт записи.
            if (changed && shouldPersist) await schedulePersist();
            return result;
        },
        /**
         * Replace the whole value and await durability (backup restore). The
         * server is clobbered, not merged (suppressMergeOnce): shards are
         * re-chunked by position from the value, and the pre-write listing
         * deletes stray shard files the new value does not cover.
         */
        async replace(value) {
            await ready();
            mirror = value === undefined ? empty() : value;
            shards = [];
            shardState = new Map();
            recordShard = new Map();
            dirtyShards = new Set();
            shardsLoadedFromServer = false;
            const ordered = oldestFirst(recordList());
            for (let i = 0; i < ordered.length; i += shardTarget) {
                const chunk = ordered.slice(i, i + shardTarget).map(record => record);
                if (append === 'front') chunk.reverse();
                const id = nextShardId();
                adoptShard(id, chunk);
                dirtyShards.add(id);
            }
            suppressMergeOnce = true;
            if (metaStore) await syncMeta(true);
            const job = schedulePersist();
            if (job) await job;
            return lastWriteOk;
        },
        persist() { return schedulePersist(); },
        /** Await quiescence: every mutation issued so far has reached the server. */
        async flush() {
            let guard = 0;
            while (writeJob && guard++ < 1000) await writeJob;
            if (metaStore) await metaStore.flush();
            return lastWriteOk;
        },

        /**
         * Last-chance durability on page unload: dirty shards whose payloads
         * fit the keepalive cap fly with `keepalive: true` (idempotent
         * full-file writes). Over-limit shards are skipped with one aggregated
         * event — the same honest behavior as file-store, at shard size.
         * Dirty flags are NOT cleared: the write loop re-sending identical
         * content later is harmless.
         *
         * The meta satellite (refs folders) flushes here too: a folders-only
         * edit leaves no shard dirt, and without this a failed or in-flight
         * meta upload at pagehide would silently revert the rename on reload
         * (the pre-sharding monolith flush carried it). Same fire-and-forget
         * shape — file-store's own guard no-ops it when nothing is pending.
         */
        flushOnUnload() {
            if (mode !== 'file') return;
            if (metaStore) metaStore.flushOnUnload();
            if (!dirtyShards.size) return;
            let sent = 0, skipped = 0, failed = 0, bytes = 0;
            const sends = [];
            for (const id of [...dirtyShards]) {
                const state = shardState.get(id);
                if (!state) continue;
                const json = JSON.stringify(shardDoc(label, version, id, state.records));
                if (json.length > keepaliveLimit) { skipped++; continue; }
                try {
                    sends.push(
                        uploadFile(shardFileName(id), textToBase64(json), { keepalive: true })
                            .then(response => { if (!response?.ok) failed++; }, () => { failed++; }),
                    );
                    sent++;
                    bytes += json.length;
                } catch { failed++; }
            }
            if (!sent) {
                emit('store-unload-flush', { store: label, result: 'skipped', shards: sent, skipped, bytes });
                return;
            }
            // The journal event waits for the send outcomes so the failed count
            // is honest; the page dying earlier simply loses the event, the
            // keepalive requests themselves are already dispatched.
            void Promise.allSettled(sends).then(() => {
                emit('store-unload-flush', { store: label, result: 'sent', shards: sent, skipped, failed, bytes });
            });
        },
        /** Clean-hook support: same freeze as the plain store's suspend(). */
        suspend() {
            mode = 'readonly';
            writeBlockedReason = 'cleaned';
            refusePersist('cleaned');
        },
        footprint() {
            return {
                label,
                file: `${shardPrefix}*`,
                mode,
                entries: mirror === null ? null : countEntries(mirror),
                bytes: totalBytes,
                lastWriteOk,
                lastError,
            };
        },
        diagnostics: () => ({
            mode, shards: shards.length,
            maxShard: shards.reduce((max, row) => Math.max(max, row.count || 0), 0),
            entries: mirror === null ? null : countEntries(mirror),
        }),
        reset() {
            mode = 'unknown';
            readyPromise = null;
            mirror = null;
            shards = [];
            shardState = new Map();
            recordShard = new Map();
            dirtyShards = new Set();
            suppressMergeOnce = false;
            shardsLoadedFromServer = false;
            writeJob = null;
            lastWriteOk = true;
            lastFailureToastAt = 0;
            totalBytes = null;
            lastError = null;
            writeBlockedReason = null;
            refusedNotified.clear();
            if (metaStore) metaStore.reset();
        },
    };

    registerFileStoreForDiagnostics(store);
    return store;
}

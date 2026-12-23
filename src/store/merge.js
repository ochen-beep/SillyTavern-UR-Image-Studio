// @ts-check
/**
 * Three-way merge of one pack (or document) against the server copy, per
 * record id. Shared by every collection of the storage engine.
 *
 * Additions on either side survive; a record only one side changed keeps that
 * change; same-id conflicts resolve by the newest stamp; a record absent on
 * one side is a deletion by that side and wins — unless the other side edited
 * it since the base. Deletion tombstones ({ id, _del }) take part as ordinary
 * records and are stamped by `_del`.
 *
 * Stale whole-copy rollbacks (a sync tool propagating an OLD version of the
 * file) are detected as content regressions on shared records: a remote record
 * whose content differs from base and whose stamp predates the base copy. That
 * is a rollback, not an edit — the remote version keeps local — and while
 * rolling back, remote deletions are ignored too, so the rollback cannot
 * mass-delete records the other writer still has.
 *
 * Returns null when nothing differs from local.
 */
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Records with ids merge by id; arrays without ids and scalars are opaque. */
function asRecordArray(value) {
    return Array.isArray(value) && value.every(item => isPlainObject(item) && item.id != null) ? value : null;
}

/** A record's stamp: `updatedAt`, or the time of its deletion tombstone. */
function recordStamp(record) {
    if (Number.isFinite(record?.updatedAt)) return record.updatedAt;
    return Number.isFinite(record?._del) ? record._del : 0;
}

function sameRecord(a, b) {
    if (a === b) return true;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

export function mergeRecordArray(baseArr, serverArr, localArr) {
    const toMap = arr => new Map((arr || []).map(r => [String(r.id), r]));
    const base = toMap(baseArr), server = toMap(serverArr), local = toMap(localArr);
    const regressed = id => {
        const was = base.get(id), remote = server.get(id);
        if (!was || !remote || sameRecord(was, remote)) return false;
        return recordStamp(remote) < recordStamp(was);
    };
    let rollback = false;
    for (const id of server.keys()) {
        if (base.has(id) && local.has(id) && regressed(id)) { rollback = true; break; }
    }
    const out = [];
    let changed = false;
    for (const record of localArr) {
        const id = String(record.id);
        const remote = server.get(id);
        if (!remote) {
            const known = base.has(id);
            if (known) {
                const was = base.get(id);
                if (!sameRecord(was, record)) { out.push(record); changed = true; }
                // untouched locally: deleted remotely — honored unless the whole
                // remote document is a stale rollback.
                else if (rollback) { out.push(record); }
                continue;
            }
            out.push(record);   // added locally
            continue;
        }
        const was = base.get(id);
        const localChanged = was ? !sameRecord(was, record) : true;
        const remoteChanged = was ? !sameRecord(was, remote) : true;
        if (!was) { out.push(record); if (remote !== record) changed = true; continue; }
        if (localChanged && remoteChanged) {
            const win = recordStamp(remote) > recordStamp(record) ? remote : record;
            if (win !== record) changed = true;
            out.push(win);
        } else if (remoteChanged && !localChanged) {
            // Rollback guard: a sync conflict can propagate an OLD version of the
            // whole document. If the remote copy is stamped older than ours, it
            // is a stale rollback, not an edit — keep local. (Untouched local
            // records carry the stamp of the write that produced them, so a
            // genuine concurrent edit always has a newer or equal stamp.)
            const remoteStamp = recordStamp(remote), localStamp = recordStamp(record);
            if (localStamp > 0 && remoteStamp < localStamp) {
                out.push(record);
            } else {
                out.push(remote); changed = true;   // untouched here, updated there
            }
        } else {
            out.push(record);
        }
    }
    for (const [id, remote] of server) {
        if (local.has(id)) continue;
        if (base.has(id)) {
            const was = base.get(id);
            if (!sameRecord(was, remote)) { out.push(remote); changed = true; }  // edited remotely despite local deletion
            else if (rollback) { /* stale copy never had it — resurrection beats mass loss */ }
            // else: deleted locally → honored
            continue;
        }
        out.push(remote); changed = true;       // added remotely
    }
    return changed ? out : null;
}

/** Merge a whole document value; see `mergeRecordArray`. Null = nothing to change. */
export function mergeServerValue(baseValue, serverValue, localValue) {
    const rl = asRecordArray(localValue), rs = asRecordArray(serverValue);
    if (rl && rs) return mergeRecordArray(asRecordArray(baseValue) || [], rs, rl);
    if (isPlainObject(serverValue) && isPlainObject(localValue)) {
        const out = {};
        let changed = false;
        for (const key of new Set([...Object.keys(localValue), ...Object.keys(serverValue)])) {
            const local = localValue[key], server = serverValue[key];
            const base = baseValue?.[key];
            const la = asRecordArray(local), sa = asRecordArray(server);
            if (la && (sa || server === undefined)) {
                const merged = mergeRecordArray(asRecordArray(base) || [], sa || [], la);
                out[key] = merged ?? local;
                if (merged) changed = true;
            } else if (local !== undefined) {
                out[key] = local;   // scalars and mismatched shapes: local wins
            } else { out[key] = server; changed = true; }
        }
        return changed ? out : null;
    }
    return null;
}

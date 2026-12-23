// @ts-check
/**
 * Three-way record merge as the engine uses it per pack, with deletion
 * tombstones ({ id, _del }) taking part as ordinary records.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { mergeServerValue, mergeRecordArray } = await import('../src/store/merge.js');

/** null means "local already is the answer". */
const settled = (base, server, local) => mergeServerValue(base, server, local) ?? local;
const ids = list => list.map(r => r.id).sort();

test('merge: additions on both sides survive and a remote edit lands', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 1 }];
    const server = [...base, { id: 'b', v: 1, updatedAt: 2 }];
    const local = [{ id: 'a', v: 2, updatedAt: 3 }, { id: 'c', v: 1, updatedAt: 4 }];
    const out = settled(base, server, local);
    assert.deepEqual(ids(out), ['a', 'b', 'c']);
    assert.equal(out.find(r => r.id === 'a').v, 2);
    assert.equal(out.find(r => r.id === 'b').v, 1);
});

test('merge: nothing to change answers null', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 1 }];
    assert.equal(mergeServerValue(base, base, base), null);
});

test('merge: a remote tombstone beats a local record nobody touched here', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 10 }];
    const server = [{ id: 'a', _del: 20 }];
    assert.deepEqual(mergeServerValue(base, server, base), [{ id: 'a', _del: 20 }]);
});

test('merge: a local edit made after the deletion beats the tombstone', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 10 }];
    const server = [{ id: 'a', _del: 20 }];
    const local = [{ id: 'a', v: 2, updatedAt: 30 }];
    assert.deepEqual(settled(base, server, local), local);
});

test('merge: a local tombstone beats a remote edit made before the deletion', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 10 }];
    const server = [{ id: 'a', v: 2, updatedAt: 15 }];
    const local = [{ id: 'a', _del: 20 }];
    assert.deepEqual(settled(base, server, local), local);
});

test('merge: a remote edit made after the deletion beats the local tombstone', () => {
    const base = [{ id: 'a', v: 1, updatedAt: 10 }];
    const server = [{ id: 'a', v: 3, updatedAt: 25 }];
    const local = [{ id: 'a', _del: 20 }];
    assert.deepEqual(settled(base, server, local), server);
});

test('merge: a whole stale copy does not drag records back or delete them', () => {
    const base = [{ id: 'a', v: 2, updatedAt: 20 }, { id: 'b', v: 1, updatedAt: 20 }];
    const server = [{ id: 'a', v: 1, updatedAt: 5 }];   // rollback: old a, b gone
    assert.equal(mergeRecordArray(base, server, base), null);
});

test('merge: an object value merges record arrays per key and keeps scalars local', () => {
    const base = { refs: [{ id: 'a', v: 1, updatedAt: 1 }], mode: 'x' };
    const server = { refs: [{ id: 'a', v: 1, updatedAt: 1 }, { id: 'b', v: 1, updatedAt: 2 }], mode: 'y' };
    const local = { refs: [{ id: 'a', v: 1, updatedAt: 1 }], mode: 'z' };
    const out = settled(base, server, local);
    assert.deepEqual(ids(out.refs), ['a', 'b']);
    assert.equal(out.mode, 'z');
});

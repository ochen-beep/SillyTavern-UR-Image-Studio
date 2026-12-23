// @ts-check
/**
 * The single table of URIS-owned file names in user/files (src/store/names.js):
 * blobs, store files and strangers.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { PREFIX, BLOB_KINDS, LEGACY, classify } = await import('../src/store/names.js');

test('names: classify tells blobs, store files, their corrupt copies and strangers apart', () => {
    assert.deepEqual(classify('uris_thumb_uris_abc_thumb_1z1.webp'), { type: 'blob', blobKind: 'thumb' });
    assert.deepEqual(classify('uris_ref_ref_1794733130080_0_hi64tv.webp'), { type: 'blob', blobKind: 'ref' });
    assert.deepEqual(classify('uris_gallery.json'), { type: 'legacy', collection: 'cards' });
    assert.deepEqual(classify('uris_gallery_manifest.json'), { type: 'legacy', collection: 'cards' });
    assert.deepEqual(classify('uris_gallery_shard_s0001.json'), { type: 'legacy', collection: 'cards' });
    assert.deepEqual(classify('uris_refs_shard_s0000.json'), { type: 'legacy', collection: 'refs' });
    assert.deepEqual(classify('uris_refs_meta.json'), { type: 'legacy', collection: 'refFolders' });
    assert.deepEqual(classify('uris_templates.json'), { type: 'legacy', collection: 'templates' });
    assert.deepEqual(classify('uris_templates.json.corrupt'), { type: 'legacy', collection: 'templates', corrupt: true });
    assert.deepEqual(classify('uris_studio.json'), { type: 'legacy', collection: 'studio' });
});

test('names: strangers are unknown — hand-made backups, other extensions and shapes this build does not know', () => {
    assert.deepEqual(classify('uris_templates.backup-pre-SYNC-UNION.json'), { type: 'unknown' });
    assert.deepEqual(classify('copilot_sess_1.json'), { type: 'unknown' });
    assert.deepEqual(classify('uris_cards_p0000.json'), { type: 'unknown' });
    assert.deepEqual(classify('uris_thumb_thumb_x.webp.corrupt'), { type: 'unknown' });
    assert.deepEqual(classify(''), { type: 'unknown' });
});

test('names: every known store file is recognised and every blob kind keeps its own prefix', () => {
    for (const [owner, patterns] of Object.entries(LEGACY)) {
        for (const pattern of patterns) {
            const file = pattern.endsWith('.json') ? pattern : `${pattern}s0000.json`;
            assert.equal(classify(file).type, 'legacy', file);
            assert.equal(classify(file).collection, owner, file);
        }
    }
    assert.ok(PREFIX === 'uris_');
    assert.equal(Object.values(BLOB_KINDS).length, 2);
    for (const kind of Object.values(BLOB_KINDS)) assert.ok(kind.prefix.startsWith(PREFIX));
});

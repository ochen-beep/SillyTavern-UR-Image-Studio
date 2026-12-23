// @ts-check
/**
 * The single table of URIS-owned file names in `data/<user>/user/files`.
 * Nothing else in the extension spells out a storage file name: the shield,
 * the cleanup and the uninstall all ask here.
 *
 *   uris_<store>_shard_s<NNNN>.json       a shard of a collection (gallery, references)
 *   uris_gallery.json, uris_refs.json…    single-document stores and old monoliths
 *   uris_thumb_*, uris_ref_*              binary blobs (thumbnails, reference images)
 *   *.corrupt                             a file parked by a repair
 *
 * A name that matches nothing here is a stranger and is never touched.
 */
export const PREFIX = 'uris_';

/** Binary file kinds and their name prefixes. */
export const BLOB_KINDS = Object.freeze({
    thumb: Object.freeze({ prefix: 'uris_thumb_' }),
    ref: Object.freeze({ prefix: 'uris_ref_' }),
});

/**
 * Known store files: every shard prefix and single-document store of the
 * extension, so `classify` recognises them as ours (the shield protects them,
 * the listing never mistakes them for a blob).
 */
export const LEGACY = Object.freeze({
    cards: Object.freeze(['uris_gallery.json', 'uris_gallery_manifest.json', 'uris_gallery_shard_']),
    refs: Object.freeze(['uris_refs.json', 'uris_refs_manifest.json', 'uris_refs_shard_']),
    refFolders: Object.freeze(['uris_refs_meta.json']),
    galleryFolders: Object.freeze(['uris_gallery_folders.json']),
    templates: Object.freeze(['uris_templates.json']),
    presets: Object.freeze(['uris_presets.json']),
    studio: Object.freeze(['uris_studio.json']),
});

const LEGACY_SHARD_RE = /^(uris_(?:gallery|refs)_shard_)s\d{4}\.json$/;

/**
 * Sort every `uris_*` name into what it is. Strangers — including a `uris_*`
 * name of a shape this build does not know — come back as `unknown`.
 * @returns {{ type: 'blob'|'legacy'|'unknown', collection?: string, blobKind?: string, corrupt?: boolean }}
 */
export function classify(fileName) {
    const name = String(fileName ?? '');
    const corrupt = name.endsWith('.corrupt');
    const base = corrupt ? name.slice(0, -'.corrupt'.length) : name;
    if (!corrupt) {
        for (const [blobKind, kind] of Object.entries(BLOB_KINDS)) {
            if (name.startsWith(kind.prefix)) return { type: 'blob', blobKind };
        }
    }
    for (const [owner, patterns] of Object.entries(LEGACY)) {
        const hit = patterns.some(pattern => pattern.endsWith('.json') ? base === pattern : LEGACY_SHARD_RE.test(base) && base.startsWith(pattern));
        if (hit) return corrupt ? { type: 'legacy', collection: owner, corrupt: true } : { type: 'legacy', collection: owner };
    }
    return { type: 'unknown' };
}

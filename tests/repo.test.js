// @ts-check
/**
 * src/repo.js — the single interface application modules use to reach stored
 * entities (stage B2/B3 of the storage refactor): every uniform verb lands on
 * the entity's own function, and a card round trip goes through the repo.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { makeUserFileServer } from './_helpers.js';

const { repo } = await import('../src/repo.js');
const cards = await import('../src/gallery-index.js');
const storage = await import('../src/storage.js');
const refs = await import('../src/refs-library.js');
const galleryFolders = await import('../src/gallery-folders.js');
const templates = await import('../src/prompt-templates.js');
const templateStore = await import('../src/template-file-store.js');
const presets = await import('../src/param-presets.js');
const studio = await import('../src/studio-scope.js');
const files = await import('../src/user-files-storage.js');
const native = await import('../src/native-image-storage.js');
const transport = await import('../src/store/transport.js');
const shield = await import('../src/store/shield.js');
const care = await import('../src/data-care.js');
const backup = await import('../src/data-port.js');

let fileServer;

beforeEach(() => {
    fileServer = makeUserFileServer();
    globalThis.SillyTavern = {
        getContext: () => ({
            extensionSettings: {},
            getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
            saveSettingsDebounced: () => {},
            saveMetadata: () => {},
        }),
    };
    globalThis.toastr = { error() {} };
    globalThis.fetch = fileServer.fetch;
});

test('every repo member is defined; no namespace has an undefined slot', () => {
    const walk = (obj, prefix) => {
        assert.ok(obj && typeof obj === 'object', prefix || 'repo');
        for (const [key, value] of Object.entries(obj)) {
            const path = prefix ? `${prefix}.${key}` : key;
            if (value && typeof value === 'object' && !Array.isArray(value)) { walk(value, path); continue; }
            assert.notEqual(value, undefined, `${path} is undefined`);
            assert.ok(['function', 'string', 'number'].includes(typeof value) || Array.isArray(value), `${path} has a plain type`);
        }
    };
    walk(repo, '');
    assert.deepEqual(Object.keys(repo).sort(), ['backup', 'cards', 'care', 'files', 'galleryFolders', 'native', 'presets', 'refFolders', 'refs', 'studio', 'templates']);
});

test('uniform verbs land on the entity functions', () => {
    const expected = [
        ['cards.list', cards.listCards], ['cards.put', cards.addCard], ['cards.patch', cards.updateCard], ['cards.delete', cards.removeCard],
        ['cards.folder', storage.getFolderGallery], ['cards.addTo', storage.addToGallery], ['cards.deleteFrom', storage.deleteGalleryCard],
        ['cards.clearForChat', storage.clearGallery], ['cards.gcChat', storage.removeGalleryForChat],
        ['refs.list', refs.listRefs], ['refs.get', refs.getRef], ['refs.put', refs.createRef], ['refs.patch', refs.updateRef], ['refs.delete', refs.deleteRef],
        ['refs.chat.get', refs.getChatRefs], ['refs.chat.save', refs.saveChatRefs], ['refs.chat.setPinned', refs.setChatPinnedRef],
        ['refFolders.list', refs.listFolders], ['refFolders.put', refs.createFolder], ['refFolders.patch', refs.updateFolder], ['refFolders.delete', refs.deleteFolder],
        ['refFolders.preferences.get', refs.getFolderPrefs], ['refFolders.preferences.save', refs.saveFolderPrefs],
        ['galleryFolders.list', galleryFolders.listGalleryFolders], ['galleryFolders.put', galleryFolders.createGalleryFolder],
        ['galleryFolders.patch', galleryFolders.updateGalleryFolder], ['galleryFolders.delete', galleryFolders.deleteGalleryFolder],
        ['galleryFolders.viewPrefs.get', galleryFolders.getGalleryViewPrefs], ['galleryFolders.viewPrefs.save', galleryFolders.saveGalleryViewPrefs],
        ['templates.list', templates.listTemplates], ['templates.get', templates.getTemplate], ['templates.put', templates.saveTemplate],
        ['templates.delete', templates.deleteTemplate], ['templates.ready', templateStore.ensureTemplateStoreReady],
        ['presets.list', presets.listImageParams], ['presets.put', presets.createImageParam], ['presets.patch', presets.saveImageParam], ['presets.delete', presets.deleteImageParam],
        ['studio.get', studio.getStudioBinding], ['studio.put', studio.saveStudioBinding], ['studio.isActive', studio.isStudioActive],
        ['files.put', files.uploadNamedUserFile], ['files.delete', files.deleteStoredServerFile], ['files.referenced', shield.isReferencedBlob],
        ['native.folder', native.getCharacterImageFolder], ['native.listFolder', native.listNativeImages], ['native.uploadImage', native.uploadGeneratedImage],
        ['native.materialize', native.materializeImageResult], ['native.thumbnail', native.makeThumbnailForPath], ['native.deleteFile', transport.deleteNativeImage],
        ['care.findOrphans', care.findOrphanRefFiles], ['care.deleteOrphans', care.deleteOrphanFiles], ['care.restoreFromPng', cards.restoreCardsFromSidecars],
        ['backup.export', backup.runExport], ['backup.import', backup.runImportInteractive],
    ];
    for (const [path, fn] of expected) {
        const got = path.split('.').reduce((obj, key) => obj?.[key], repo);
        assert.equal(got, fn, path);
    }
    assert.equal(repo.studio.CHAT_ID, studio.STUDIO_CHAT_ID);
    assert.equal(repo.native.THUMBNAIL_FOLDER, native.THUMBNAIL_FOLDER);
    assert.equal(repo.refFolders.palette, refs.FOLDER_COLOR_PALETTE);
});

test('a card goes put → list → patch → delete through the repo and reaches the server', async () => {
    const card = { id: 'rc1', imagePath: 'user/images/Seraphina/uris_rc1.png', prompt: 'repo test', createdAt: 1 };
    await repo.cards.put(card);
    const shard = JSON.parse(fileServer.serverFiles.get('uris_gallery_shard_s0000.json'));
    assert.equal(shard.records[0].id, 'rc1', 'the card is in the shard file');

    const listed = await repo.cards.list({ reconcile: false });
    assert.deepEqual(listed.map(c => c.id), ['rc1']);

    await repo.cards.patch('rc1', { favorite: true });
    assert.equal(JSON.parse(fileServer.serverFiles.get('uris_gallery_shard_s0000.json')).records[0].favorite, true);

    await repo.cards.delete('rc1');
    assert.equal(JSON.parse(fileServer.serverFiles.get('uris_gallery_shard_s0000.json')).records[0]._del > 0, true);

    // the gallery flows are reachable through the same namespace
    const folder = await repo.cards.folder({ scope: 'all' });
    assert.ok(Array.isArray(folder));
});

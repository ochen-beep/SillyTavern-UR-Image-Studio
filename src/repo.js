// @ts-check
/**
 * The storage repo: the ONE interface application modules use to reach stored
 * entities (storage unification design §5.7; plan
 * docs/plans/2026-12-23-stage-b-repo.md). Every namespace uses the same verbs
 * where they make sense — list, get, put, patch, delete — and keeps the
 * domain-specific names for the rest. This file only groups and names: the
 * modules behind it stay the implementation, and the tests exercise them
 * directly.
 */
import {
    addCard, updateCard, removeCard, listCards,
    ensureGalleryStoreReady, galleryStoreMode, reconcileCards,
    importGalleryCards, getCardsForExport, detachFolderFromCards,
    countCardsByImagePath, mergeFolderWithCards, restoreCardsFromSidecars,
} from './gallery-index.js';
import {
    addToGallery, deleteGalleryCard, getFolderGallery, updateGalleryEntry,
    clearGallery, removeGalleryForChat,
} from './storage.js';
import {
    listRefs, getRef, getRefSync, createRef, updateRef, deleteRef, cloneRef,
    createReferenceFromGalleryCard, withPinnedRefs, persistPoolOrThrow,
    releaseRefImage, refreshPoolCache, ensureRefsStoreReady,
    getChatRefs, saveChatRefs, setChatPinnedRef,
    listFolders, createFolder, updateFolder, deleteFolder, mergeFolders,
    getFolderPrefs, saveFolderPrefs, FOLDER_COLOR_PALETTE, FOLDER_PREFS_MAX_PINNED,
    filterRefsByFolder, filterRefsByFolders, filterRefsByFolderTree,
    folderChildFolders, folderChildrenMap, folderHasChildren, expandFolderIdsToSubtrees,
} from './refs-library.js';
import {
    listGalleryFolders, createGalleryFolder, updateGalleryFolder, deleteGalleryFolder,
    getGalleryViewPrefs, saveGalleryViewPrefs,
} from './gallery-folders.js';
import {
    listTemplates, getTemplate, saveTemplate, deleteTemplate,
    createInstructionTemplate, reorderTemplates, importTemplates, classifyTemplate,
} from './prompt-templates.js';
import { ensureTemplateStoreReady } from './template-file-store.js';
import {
    listImageParams, createImageParam, saveImageParam, deleteImageParam,
    ensureParamPresetStoreReady,
} from './param-presets.js';
import {
    isStudioActive, resolveActiveChatId, ensureStudioStoreReady,
    getStudioBinding, saveStudioBinding,
    STUDIO_CHAT_ID, STUDIO_MSG_ID, STUDIO_IMAGE_FOLDER,
} from './studio-scope.js';
import { uploadNamedUserFile, deleteStoredServerFile } from './user-files-storage.js';
import {
    getCharacterImageFolder, listNativeImages, uploadGeneratedImage,
    materializeImageResult, makeThumbnailForPath, THUMBNAIL_FOLDER,
} from './native-image-storage.js';
import { deleteNativeImage } from './store/transport.js';
import { isReferencedBlob } from './store/shield.js';
import { findOrphanRefFiles, deleteOrphanFiles } from './data-care.js';
import { runExport, runImportInteractive } from './data-port.js';

export const repo = {
    /** Gallery cards — the index, plus the chat-bound gallery flows. */
    cards: {
        list: listCards,
        put: addCard,
        patch: updateCard,
        delete: removeCard,
        ready: ensureGalleryStoreReady,
        mode: galleryStoreMode,
        reconcile: reconcileCards,
        importAll: importGalleryCards,
        exportAll: getCardsForExport,
        detachFolder: detachFolderFromCards,
        countByImagePath: countCardsByImagePath,
        mergeWithFolder: mergeFolderWithCards,
        folder: getFolderGallery,
        addTo: addToGallery,
        deleteFrom: deleteGalleryCard,
        patchEntry: updateGalleryEntry,
        clearForChat: clearGallery,
        gcChat: removeGalleryForChat,
    },

    /** Reference pool, its per-chat binding and the folders it lives in. */
    refs: {
        list: listRefs,
        get: getRef,
        getSync: getRefSync,
        put: createRef,
        patch: updateRef,
        delete: deleteRef,
        clone: cloneRef,
        fromGalleryCard: createReferenceFromGalleryCard,
        withPinned: withPinnedRefs,
        persist: persistPoolOrThrow,
        releaseImage: releaseRefImage,
        refresh: refreshPoolCache,
        ready: ensureRefsStoreReady,
        chat: {
            get: getChatRefs,
            save: saveChatRefs,
            setPinned: setChatPinnedRef,
        },
    },
    refFolders: {
        list: listFolders,
        put: createFolder,
        patch: updateFolder,
        delete: deleteFolder,
        merge: mergeFolders,
        preferences: { get: getFolderPrefs, save: saveFolderPrefs },
        get palette() { return FOLDER_COLOR_PALETTE; },
        get maxPinned() { return FOLDER_PREFS_MAX_PINNED; },
        filter: { refs: filterRefsByFolder, refsByFolders: filterRefsByFolders, tree: filterRefsByFolderTree },
        tree: {
            childFolders: folderChildFolders,
            childrenMap: folderChildrenMap,
            hasChildren: folderHasChildren,
            expandIds: expandFolderIdsToSubtrees,
        },
    },

    /** Gallery folders and the device-local view preferences. */
    galleryFolders: {
        list: listGalleryFolders,
        put: createGalleryFolder,
        patch: updateGalleryFolder,
        delete: deleteGalleryFolder,
        viewPrefs: { get: getGalleryViewPrefs, save: saveGalleryViewPrefs },
    },

    /** Prompt templates. */
    templates: {
        list: listTemplates,
        get: getTemplate,
        put: saveTemplate,
        delete: deleteTemplate,
        createInstruction: createInstructionTemplate,
        reorder: reorderTemplates,
        importAll: importTemplates,
        classify: classifyTemplate,
        ready: ensureTemplateStoreReady,
    },

    /** Parameter presets. */
    presets: {
        list: listImageParams,
        put: createImageParam,
        patch: saveImageParam,
        delete: deleteImageParam,
        ready: ensureParamPresetStoreReady,
    },

    /** The welcome-screen scope ("studio") and its chat binding. */
    studio: {
        get: getStudioBinding,
        put: saveStudioBinding,
        ready: ensureStudioStoreReady,
        isActive: isStudioActive,
        resolveChatId: resolveActiveChatId,
        get CHAT_ID() { return STUDIO_CHAT_ID; },
        get MSG_ID() { return STUDIO_MSG_ID; },
        get IMAGE_FOLDER() { return STUDIO_IMAGE_FOLDER; },
    },

    /** Blobs in user/files (thumbnails, reference images) and the live-record rule. */
    files: {
        put: uploadNamedUserFile,
        delete: deleteStoredServerFile,
        referenced: isReferencedBlob,
    },

    /** Generated images in SillyTavern's native gallery. */
    native: {
        folder: getCharacterImageFolder,
        listFolder: listNativeImages,
        uploadImage: uploadGeneratedImage,
        materialize: materializeImageResult,
        thumbnail: makeThumbnailForPath,
        deleteFile: deleteNativeImage,
        get THUMBNAIL_FOLDER() { return THUMBNAIL_FOLDER; },
    },

    /** Orphan sweep, restore from PNG sidecars and the uninstall wipe. */
    care: {
        findOrphans: findOrphanRefFiles,
        deleteOrphans: deleteOrphanFiles,
        restoreFromPng: restoreCardsFromSidecars,
    },

    /** Backup export and import (the interactive UI flows). */
    backup: {
        export: runExport,
        import: runImportInteractive,
    },
};

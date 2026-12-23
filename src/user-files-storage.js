// @ts-check
/**
 * Blob routes over SillyTavern's user-files surface: a whole-file upload of a
 * named server file and a delete routed by path shape (user/files →
 * /api/files/delete, user/images → /api/images/delete). The Data Maid shield
 * is not maintained here anymore — it is derived from the listing and the
 * live records in src/store/shield.js (storage unification design §5.3).
 */
import { canonicalizeUserFilePath, canonicalizeNativeImagePath } from './native-image-path.js';
import { deleteFile, deleteNativeImage, uploadFile } from './store/transport.js';

/**
 * Upload base64 bytes to `user/files/<name>`. user/files is flat — the caller
 * owns the name prefix (uris_ref_/uris_thumb_/...). Returns the canonical
 * stored path.
 */
export async function uploadNamedUserFile(name, base64, deps = {}) {
    await uploadFile(name, base64, { signal: deps.signal });
    const path = canonicalizeUserFilePath(`user/files/${name}`);
    if (!path) throw new Error(`Unusable user file name: ${name}`);
    return path;
}

/**
 * Delete a stored server file, routing by path shape: user/files →
 * /api/files/delete, user/images → /api/images/delete. A 404 counts as
 * success (already in target state). @returns {Promise<boolean>}
 */
export async function deleteStoredServerFile(path, deps = {}) {
    const filePath = canonicalizeUserFilePath(path);
    const imagePath = filePath ? null : canonicalizeNativeImagePath(path);
    if (!filePath && !imagePath) return false;
    try {
        if (filePath) return await deleteFile(filePath.slice('user/files/'.length), { signal: deps.signal });
        const response = await deleteNativeImage(imagePath, { signal: deps.signal });
        return response.ok || response.status === 404;
    } catch {
        return false;
    }
}

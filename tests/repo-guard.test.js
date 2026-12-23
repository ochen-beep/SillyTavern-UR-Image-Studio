// @ts-check
/**
 * Stage B3 guard: application modules reach storage ONLY through src/repo.js.
 * They must not import the implementation modules (the entity stores, the
 * fetch transport, the care/backup modules) — only repo.js and the storage
 * layer itself do. index.js is the composition root (store init, flush hooks,
 * startup migrations) and is exempt. Tests exercise the modules directly.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Files that make up the storage layer (implementation) plus repo.js itself. */
const STORAGE_LAYER = new Set([
    'file-store', 'sharded-file-store', 'gallery-index', 'refs-library', 'gallery-folders',
    'template-file-store', 'prompt-templates', 'param-presets', 'studio-scope', 'storage',
    'native-image-storage', 'user-files-storage', 'data-care', 'data-port', 'binaries-migration',
    'png-sidecar', 'native-image-path', 'repo',
]);

function* walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'vendor' || entry.name === 'node_modules' || entry.name === 'store') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.name.endsWith('.js')) yield full;
    }
}

const IMPORT_RE = /(?:import\s[^'"]*from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;

test('application modules import storage only through src/repo.js', () => {
    const offenders = [];
    for (const file of walk(path.join(ROOT, 'src'))) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        const base = path.basename(file, '.js');
        if (STORAGE_LAYER.has(base)) continue;
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(IMPORT_RE)) {
            const spec = match[1];
            if (!spec.startsWith('.')) continue;
            const target = path.basename(spec, '.js');
            if (STORAGE_LAYER.has(target) && target !== 'native-image-path' && target !== 'repo') offenders.push(`${rel} → ${spec}`);
        }
    }
    assert.deepEqual(offenders, [], 'app modules importing storage implementation directly');
});

test('the facade is the only entry: it exists and exports the repo', async () => {
    const { repo } = await import('../src/repo.js');
    for (const ns of ['cards', 'refs', 'refFolders', 'galleryFolders', 'templates', 'presets', 'studio', 'files', 'native', 'care', 'backup']) {
        assert.ok(repo[ns] && typeof repo[ns] === 'object', `repo.${ns}`);
    }
});

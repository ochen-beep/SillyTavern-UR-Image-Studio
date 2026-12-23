// @ts-check
/**
 * Stage B1 guard: src/store/transport.js is the ONLY module that names the
 * SillyTavern file routes (`/api/files/*`, `/api/images/*`). Everything else
 * asks transport. (`/user/files/...` GET reads go through transport too, but
 * `/user/images` URLs are plain static references and are not routes.)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRANSPORT = path.join(ROOT, 'src', 'store', 'transport.js');

function* walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.name.endsWith('.js')) yield full;
    }
}

/** Strip comments so a route named in prose does not count as a call. */
function codeOnly(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const ROUTE = /\/api\/(?:files|images)\//;

test('only src/store/transport.js names a /api/files or /api/images route', () => {
    const offenders = [];
    for (const file of [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'index.js')]) {
        if (path.resolve(file) === path.resolve(TRANSPORT)) continue;
        const text = codeOnly(fs.readFileSync(file, 'utf8'));
        if (ROUTE.test(text)) offenders.push(path.relative(ROOT, file));
    }
    assert.deepEqual(offenders, [], 'modules still issuing their own requests to the file routes');
});

test('the transport itself does name the routes (the guard is not vacuous)', () => {
    const text = fs.readFileSync(TRANSPORT, 'utf8');
    for (const route of ['/api/files/list', '/api/files/upload', '/api/files/delete', '/api/files/verify', '/api/images/upload', '/api/images/list', '/api/images/delete', '/api/images/folders']) {
        assert.ok(text.includes(route), `transport names ${route}`);
    }
});

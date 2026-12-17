// @ts-check
// Code comments reference provider docs (docs/providers/*.md). docs/ is
// gitignored by design (kept local), so this check only pins references when
// the directory exists — a fresh CI clone stays green.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const docsDir = join(repo, 'docs', 'providers');

test('provider docs referenced from code exist', () => {
    if (!existsSync(docsDir)) return; // local-only docs absent (fresh clone)
    const sources = [
        join(repo, 'src', 'provider-descriptors.js'),
        ...readdirSync(join(repo, 'src', 'providers')).map(f => join(repo, 'src', 'providers', f)),
    ];
    const refs = new Set();
    for (const file of sources) {
        for (const m of readFileSync(file, 'utf8').matchAll(/docs\/providers\/[a-z0-9\-/]+\.md/gi)) {
            refs.add(m[0]);
        }
    }
    assert.ok(refs.size > 0, 'scanner found doc references to verify');
    for (const ref of refs) {
        assert.ok(existsSync(join(repo, ref)), `referenced doc missing: ${ref}`);
    }
});

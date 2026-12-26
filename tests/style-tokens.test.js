// @ts-check
// Colors in component sheets must come from --uris-* tokens (theme-adaptive
// palette lives in style.css :root and is overridden by theme-tokens.js).
// Vendor zones (PhotoSwipe/Croppr) and the :root token block are exempt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Remove the first balanced `selector { ... }` block. */
function removeRuleBlock(css, selector) {
    const idx = css.indexOf(selector);
    if (idx === -1) return css;
    const open = css.indexOf('{', idx);
    if (open === -1) return css;
    let depth = 0;
    for (let i = open; i < css.length; i++) {
        if (css[i] === '{') depth++;
        else if (css[i] === '}') {
            depth--;
            if (depth === 0) return css.slice(0, idx) + css.slice(i + 1);
        }
    }
    return css;
}

function stripComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Remove vendor CSS zones that intentionally keep upstream literal colors. */
function stripVendorZones(css) {
    let out = css;
    const pswpStart = out.indexOf('/*! PhotoSwipe main CSS');
    const pswpEnd = out.indexOf('/* ════ URIS: adapting PhotoSwipe');
    if (pswpStart !== -1 && pswpEnd > pswpStart) out = out.slice(0, pswpStart) + out.slice(pswpEnd);
    const cropprStart = out.indexOf('.croppr-container * {');
    const cropprEnd = out.indexOf('/* ════ URIS: crop dialog');
    if (cropprStart !== -1 && cropprEnd > cropprStart) out = out.slice(0, cropprStart) + out.slice(cropprEnd);
    return out;
}

function offenses(css) {
    const hits = [];
    const re = /#[0-9a-fA-F]{3,8}\b|rgba?\(/g;
    let m;
    while ((m = re.exec(css))) {
        const line = css.slice(0, m.index).split('\n').length;
        hits.push(`line ${line}: ${css.slice(Math.max(0, m.index - 20), m.index + 40).replace(/\s+/g, ' ')}`);
    }
    return hits;
}

test('component sheets: цвета только через --uris-* токены', () => {
    const all = [];
    const rootCss = readFileSync(join(root, 'style.css'), 'utf8');
    const rootNoTokens = stripComments(removeRuleBlock(rootCss, ':root {'));
    const rootHits = offenses(rootNoTokens);
    assert.deepEqual(rootHits, [], `style.css вне :root содержит raw-цвета:\n${rootHits.join('\n')}`);

    const styleDir = join(root, 'styles');
    for (const file of readdirSync(styleDir).filter(f => f.endsWith('.css'))) {
        const raw = readFileSync(join(styleDir, file), 'utf8');
        const prepared = stripComments(file === 'overlays.css' ? stripVendorZones(raw) : raw);
        all.push(...offenses(prepared).map(h => `${file}: ${h}`));
    }
    assert.deepEqual(all, [], `raw-цвета в компонентных листах:\n${all.join('\n')}`);
});

test('в :root объявлены ключевые адаптивные токены', () => {
    const css = stripComments(readFileSync(join(root, 'style.css'), 'utf8'));
    const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')));
    for (const token of [
        '--uris-bg', '--uris-surface-header', '--uris-surface-card', '--uris-surface-btn',
        '--uris-border', '--uris-text-strong', '--uris-accent', '--uris-accent-ink',
        '--uris-control-h', '--uris-control-h-sm', '--uris-control-h-lg', '--uris-radius',
        '--uris-radius-card', '--uris-radius-window', '--uris-shadow-window', '--uris-shadow-pop',
    ]) {
        assert.match(rootBlock, new RegExp(`${token.replace(/-/g, '\\-')}\\s*:`), `нет токена ${token}`);
    }
});

test('CSS-листы сбалансированы по фигурным скобкам (опечатка не съедает следующие правила)', () => {
    const styleDir = join(root, 'styles');
    const files = [join(root, 'style.css'), ...readdirSync(styleDir).filter(f => f.endsWith('.css')).map(f => join(styleDir, f))];
    for (const file of files) {
        const css = stripComments(readFileSync(file, 'utf8'));
        let depth = 0;
        for (const ch of css) {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            assert.ok(depth >= 0, `${file}: лишняя закрывающая скобка }`);
        }
        assert.equal(depth, 0, `${file}: не закрыта фигурная скобка`);
    }
});

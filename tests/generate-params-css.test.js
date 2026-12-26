// @ts-check
// Params-row control harmony: selects and the seed input inside .uris-gen-params
// share the compact surface of the aspect-ratio trigger (surface-btn fill,
// hairline border, 8px radius, control-h-sm height, custom token-colored caret).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAllStyles } from './_helpers.js';

const css = readAllStyles().replace(/\/\*[\s\S]*?\*\//g, '');

test('params row gives selects and inputs one compact surface', () => {
    const idx = css.indexOf('.uris-gen-params .text_pole {');
    assert.notEqual(idx, -1, 'params-row .text_pole rule is missing');
    const body = css.slice(css.indexOf('{', idx), css.indexOf('}', idx));
    assert.match(body, /min-width:\s*70px/);
    assert.match(body, /height:\s*var\(--uris-control-h-sm\)/);
    assert.match(body, /padding:\s*0 8px/);
    assert.match(body, /font-size:\s*var\(--uris-font-sm\)/);
    assert.match(body, /background-color:\s*var\(--uris-surface-btn\)/);
    assert.match(body, /border:\s*var\(--uris-border-w\) solid var\(--uris-border-soft\)/);
    assert.match(body, /border-radius:\s*var\(--uris-radius\)/);
});

test('params selects draw the token-colored caret instead of native appearance', () => {
    const idx = css.indexOf('.uris-gen-params select.text_pole {');
    assert.notEqual(idx, -1, 'params-row select rule is missing');
    const body = css.slice(css.indexOf('{', idx), css.indexOf('}', idx));
    assert.match(body, /appearance:\s*none/);
    assert.match(body, /padding-right:\s*26px/);
    assert.match(body, /background-image:[^;]*var\(--uris-text-mut\)/);
});

test('seed input width lands at the select visual width (border-box)', () => {
    const idx = css.indexOf('.uris-gen-params input.uris-w-num {');
    assert.notEqual(idx, -1, 'seed input width rule is missing');
    const body = css.slice(css.indexOf('{', idx), css.indexOf('}', idx));
    assert.match(body, /box-sizing:\s*border-box/);
    assert.match(body, /width:\s*70px/);
});

test('prompt card is one thin frame (chromeless textarea inside)', () => {
    const cardIdx = css.indexOf('.uris-prompt-card {');
    assert.notEqual(cardIdx, -1, 'prompt card rule is missing');
    const card = css.slice(css.indexOf('{', cardIdx), css.indexOf('}', cardIdx));
    assert.match(card, /padding:\s*6px/);
    assert.match(card, /gap:\s*6px/);
    const areaIdx = css.indexOf('.uris-prompt-card .uris-prompt-area {');
    assert.notEqual(areaIdx, -1, 'chromeless prompt textarea rule is missing');
    const area = css.slice(css.indexOf('{', areaIdx), css.indexOf('}', areaIdx));
    assert.match(area, /border:\s*0/);
    assert.match(area, /background:\s*transparent/);
});

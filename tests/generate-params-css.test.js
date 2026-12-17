// @ts-check
// Params-row control harmony: selects and the seed input inside .uris-gen-params
// must share one sizing tune, otherwise the input renders taller/wider than its
// select neighbors (observed live: 37px/18px font vs 30.5px/13.75px).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAllStyles } from './_helpers.js';

const css = readAllStyles().replace(/\/\*[\s\S]*?\*\//g, '');

test('params row sizes selects and inputs with one rule', () => {
    const idx = css.indexOf('.uris-gen-params .text_pole {');
    assert.notEqual(idx, -1, 'params-row .text_pole rule is missing');
    const body = css.slice(css.indexOf('{', idx), css.indexOf('}', idx));
    assert.match(body, /min-width:\s*70px/);
    assert.match(body, /padding:\s*3px 6px/);
    assert.match(body, /font-size:\s*var\(--uris-font-sm\)/);
});

test('seed input width lands at the select visual width (border-box)', () => {
    const idx = css.indexOf('.uris-gen-params input.uris-w-num {');
    assert.notEqual(idx, -1, 'seed input width rule is missing');
    const body = css.slice(css.indexOf('{', idx), css.indexOf('}', idx));
    assert.match(body, /box-sizing:\s*border-box/);
    assert.match(body, /width:\s*70px/);
});

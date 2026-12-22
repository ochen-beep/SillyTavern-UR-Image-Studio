// @ts-check
// Геометрия плавающего окна (src/ui/window.js, находка 2.1 deep-review 2026-09-25).
//
// SillyTavern ставит на <html> `-webkit-transform: translateZ(0)` (public/style.css),
// и это делает <html> содержащим блоком для position:fixed. Замерено в headless
// Chrome 2026-09-25: элемент с top:80px после scrollY=500 оказывается на -420px,
// а без transform остаётся на 80px. Поэтому окно, открытое при ненулевом скролле
// чата, уезжает вместе со страницей, и шапка с кнопками может уйти за вьюпорт.
// Кламп раньше выполнялся только при восстановлении сохранённой геометрии.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { _testWindowGeometry } from '../src/ui/window.js';
import { readAllStyles } from './_helpers.js';

const { clampWindowGeometry, MIN_WIDTH, MIN_HEIGHT } = _testWindowGeometry;

const VP = { width: 1280, height: 800 };

test('clampWindowGeometry возвращает окно, уехавшее со скроллом, во вьюпорт', () => {
    // scrollY=500 сдвинул окно (top 80) на -420 — шапка целиком за верхним краем.
    const clamped = clampWindowGeometry(
        { left: 20, top: -420, width: 460, height: 560 },
        VP,
        { topInset: 40 },
    );
    assert.ok(clamped.top >= 40, 'шапка не должна уезжать под топ-бар ST');
    assert.ok(clamped.left >= 0, 'левый край не уходит за экран');
    assert.ok(clamped.top + clamped.height <= VP.height, 'нижний край не уходит за экран');
    assert.ok(clamped.left + clamped.width <= VP.width, 'правый край не уходит за экран');
});

test('clampWindowGeometry не трогает окно, которое и так на экране', () => {
    const onScreen = { left: 200, top: 120, width: 460, height: 560 };
    assert.deepEqual(clampWindowGeometry(onScreen, VP, { topInset: 40 }), onScreen);
});

test('clampWindowGeometry выталкивает окно из-под топ-бара ST', () => {
    // Топ-бар (z 3005) рисуется поверх окна — шапка в верхней полосе некликабельна.
    const clamped = clampWindowGeometry(
        { left: 100, top: 5, width: 460, height: 560 },
        VP,
        { topInset: 40 },
    );
    assert.equal(clamped.top, 40);
    assert.equal(clamped.left, 100, 'валидная горизонталь не двигается');
});

test('clampWindowGeometry с нулевым inset не поднимает окно от верхнего края', () => {
    // Вне SillyTavern топ-бара нет — окно может стоять вплотную к краю.
    const clamped = clampWindowGeometry(
        { left: 100, top: 0, width: 460, height: 560 },
        VP,
        { topInset: 0 },
    );
    assert.equal(clamped.top, 0);
});

test('clampWindowGeometry не даёт окну стать меньше минимума и шире вьюпорта', () => {
    const clamped = clampWindowGeometry(
        { left: -900, top: -900, width: 5000, height: 5000 },
        { width: 600, height: 500 },
        { topInset: 0 },
    );
    assert.equal(clamped.width, 600);
    assert.equal(clamped.height, 500);
    assert.ok(clamped.width >= Math.min(MIN_WIDTH, 600));
    assert.ok(clamped.height >= Math.min(MIN_HEIGHT, 500));
    assert.ok(clamped.left >= 0 && clamped.top >= 0);
});

test('CSS min-width/min-height never exceed the viewport (min(Xpx, 100%))', () => {
    // Extreme browser zoom can shrink the CSS viewport below 320×360; a bare
    // min-height: 360px would override the height clampWindowGeometry wrote
    // inline (when CSS min > max fight, min wins — the window would overflow).
    assert.match(ruleBlock('.uris-window {'), /min-width:\s*min\(320px,\s*100%\)/);
    assert.match(ruleBlock('.uris-window {'), /min-height:\s*min\(360px,\s*100%\)/);
});

test('CSS max-width/max-height cap the window to the viewport', () => {
    // Geometry saved under a bigger viewport (drag-resize, another monitor,
    // browser zoom-out) must not overflow the screen during the gap before
    // the JS re-clamp runs (resize listener is debounced) or if a theme
    // breaks the listeners. JS clampWindowGeometry stays the exact enforcer;
    // the CSS ceiling only bounds the worst case.
    const block = ruleBlock('.uris-window {');
    assert.match(block, /max-width:\s*100%/);
    assert.match(block, /max-height:\s*100%/);
});

test('clampWindowGeometry caps size to a sub-minimum viewport (extreme zoom)', () => {
    // Extreme zoom-in: viewport smaller than MIN_WIDTH/MIN_HEIGHT — the clamp
    // hands back the viewport size, never a minimum bigger than the screen.
    // The top inset wins over full coverage: the ST top bar paints over the
    // window, a header under it is worse than a bottom hanging off.
    const clamped = clampWindowGeometry(
        { left: 10, top: 20, width: 460, height: 560 },
        { width: 200, height: 150 },
        { topInset: 40 },
    );
    assert.equal(clamped.width, 200);
    assert.equal(clamped.height, 150);
    assert.equal(clamped.top, 40, 'inset wins when vh - inset < height');
});

test('clampWindowGeometry полностью возвращает окно после сжатия вьюпорта (зум)', () => {
    // Browser zoom shrank 1280x800 to 640x400 while the window (900x700, left
    // 600) stayed inline. Size caps to the viewport AND the position pulls
    // fully inside — no edge may hang off-screen after a viewport change.
    const vw = 640, vh = 400;
    const next = clampWindowGeometry(
        { left: 600, top: 100, width: 900, height: 700 },
        { width: vw, height: vh },
        { topInset: 40 },
    );
    assert.equal(next.width, vw, 'size capped to the viewport');
    assert.equal(next.height, vh);
    assert.equal(next.left, 0, 'window pulled fully inside horizontally');
    assert.equal(next.top, 40, 'header stays below the ST top bar');
});

// ── Жест перетаскивания не отдаётся скроллу страницы ──

const rawCss = readAllStyles();
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

function ruleBlock(selector) {
    const idx = css.indexOf(selector);
    assert.notEqual(idx, -1, `селектор ${selector} не найден в style.css`);
    const open = css.indexOf('{', idx);
    const close = css.indexOf('}', open);
    return css.slice(open + 1, close);
}

test('шапка и ресайзер забирают жест себе (touch-action: none)', () => {
    // Иначе палец на шапке листает чат под окном, а ресайз пальцем невозможен.
    assert.match(ruleBlock('.uris-header {'), /touch-action:\s*none/);
    assert.match(ruleBlock('.uris-resizer {'), /touch-action:\s*none/);
});

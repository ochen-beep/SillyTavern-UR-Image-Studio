// @ts-check
// Adaptive theme palette: every --uris-* color token must stay readable on
// dark, light and translucent SillyTavern themes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseCssColor, relativeLuminance, contrastRatio, flattenColor, ensureContrastOn,
    resolveThemeTokens,
} from '../src/ui/theme-tokens.js';

const THEMES = {
    darkLite: {
        blurTint: 'rgba(23, 23, 23, 1)',
        body: 'rgba(220, 220, 210, 1)',
        quote: 'rgba(80, 149, 91, 1)',
    },
    memoLight: {
        blurTint: 'rgba(234, 240, 242, 1)',
        body: 'rgba(106, 125, 140, 1)',
        quote: 'rgba(108, 148, 136, 1)',
    },
    azure: {
        blurTint: 'rgba(23, 30, 33, 0.61)',
        body: 'rgba(171, 198, 223, 1)',
        quote: 'rgba(111, 133, 253, 1)',
    },
    cappuccino: {
        blurTint: 'rgba(34, 30, 32, 0.95)',
        body: 'rgba(235, 235, 235, 1)',
        quote: 'rgba(165, 140, 115, 1)',
    },
};

test('parseCssColor: hex и rgb/rgba формы', () => {
    assert.deepEqual(parseCssColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(parseCssColor('#00000080'), { r: 0, g: 0, b: 0, a: 128 / 255 });
    assert.deepEqual(parseCssColor('rgba(23, 30, 33, 0.61)'), { r: 23, g: 30, b: 33, a: 0.61 });
    assert.deepEqual(parseCssColor('rgb(80, 149, 91)'), { r: 80, g: 149, b: 91, a: 1 });
    assert.equal(parseCssColor('not-a-color'), null);
    assert.equal(parseCssColor(''), null);
});

test('flattenColor всегда даёт непрозрачную поверхность', () => {
    const flat = flattenColor(parseCssColor('rgba(23, 30, 33, 0.61)'), parseCssColor('#0b0d0e'));
    assert.equal(flat.a, 1);
    assert.ok(flat.r > 11 && flat.r < 23, 'alpha смешивается с тёмной базой');
});

test('ensureContrastOn поднимает контраст до порога, сохраняя уже годный цвет', () => {
    const white = parseCssColor('#fff'), black = parseCssColor('#000');
    assert.equal(contrastRatio(white, black) >= 4.5, true);
    assert.deepEqual(ensureContrastOn(white, [black], 4.5), white);
    const bg = parseCssColor('#eaf0f2');
    const muted = ensureContrastOn(parseCssColor('#b8c4cc'), [bg], 4.5);
    assert.ok(contrastRatio(muted, bg) >= 4.5);
});

for (const [name, vars] of Object.entries(THEMES)) {
    test(`тема ${name}: токены полны, поверхности непрозрачны, контраст ≥ AA`, () => {
        const tokens = resolveThemeTokens(vars);

        for (const key of [
            '--uris-bg', '--uris-surface-header', '--uris-surface-card', '--uris-surface-btn',
            '--uris-surface-btn-hover', '--uris-border', '--uris-border-soft',
            '--uris-text-strong', '--uris-text-mut', '--uris-text-dim',
            '--uris-accent', '--uris-accent-ink',
            '--uris-accent-soft', '--uris-accent-line', '--uris-accent-hover',
            '--uris-err', '--uris-warn', '--uris-tint-hover', '--uris-backdrop',
            '--uris-shadow-window', '--uris-shadow-pop',
        ]) {
            assert.match(tokens[key] ?? '', /rgba?\(/, `${name}: ${key} должен быть CSS-цветом`);
        }

        const bg = parseCssColor(tokens['--uris-bg']);
        const card = parseCssColor(tokens['--uris-surface-card']);
        const btn = parseCssColor(tokens['--uris-surface-btn']);
        const surfaces = [bg, card, btn];
        for (const s of surfaces) assert.equal(s.a, 1, `${name}: поверхность должна быть непрозрачной`);

        const strong = parseCssColor(tokens['--uris-text-strong']);
        const mut = parseCssColor(tokens['--uris-text-mut']);
        const dim = parseCssColor(tokens['--uris-text-dim']);
        for (const [label, fg] of [['strong', strong], ['mut', mut], ['dim', dim]]) {
            for (const s of surfaces) {
                assert.ok(contrastRatio(fg, s) >= 4.5,
                    `${name}: text-${label} на фоне даёт ${contrastRatio(fg, s).toFixed(2)}`);
            }
        }

        const accent = parseCssColor(tokens['--uris-accent']);
        const ink = parseCssColor(tokens['--uris-accent-ink']);
        assert.ok(contrastRatio(ink, accent) >= 4.5,
            `${name}: accent-ink на accent даёт ${contrastRatio(ink, accent).toFixed(2)}`);

        const err = parseCssColor(tokens['--uris-err']);
        const warn = parseCssColor(tokens['--uris-warn']);
        assert.ok(contrastRatio(err, card) >= 4.5, `${name}: err на card`);
        assert.ok(contrastRatio(warn, card) >= 4.5, `${name}: warn на card`);
    });
}

test('светлая тема получает светлый фон и тёмный текст/ink, тёмная — наоборот', () => {
    const dark = resolveThemeTokens(THEMES.darkLite);
    const light = resolveThemeTokens(THEMES.memoLight);
    assert.ok(relativeLuminance(parseCssColor(dark['--uris-bg'])) < 0.2);
    assert.ok(relativeLuminance(parseCssColor(light['--uris-bg'])) > 0.7);
    assert.ok(relativeLuminance(parseCssColor(dark['--uris-text-strong'])) > 0.5);
    assert.ok(relativeLuminance(parseCssColor(light['--uris-text-strong'])) < 0.3);
});

test('полупрозрачный Azure не просвечивает: фон — результат alpha-композиции', () => {
    const tokens = resolveThemeTokens(THEMES.azure);
    const bg = parseCssColor(tokens['--uris-bg']);
    assert.equal(bg.a, 1);
    assert.ok(relativeLuminance(bg) < 0.05, 'тёмный tint остаётся тёмным после flatten');
});

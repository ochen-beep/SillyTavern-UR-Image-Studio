// @ts-check
/**
 * Adaptive theme tokens: derive the extension's --uris-* palette from the active
 * SillyTavern theme instead of hard-coding a single dark/mint scheme.
 *
 * SillyTavern stores theme colors as CSS variables on <html> and may re-apply
 * them at runtime (Power User theme switch writes documentElement.style).
 * Themes vary a lot:
 *   - light themes (MEMO) have a light BlurTintColor and a muted BodyColor;
 *   - translucent themes (Azure) have BlurTintColor alpha < 1;
 *   - accents (QuoteColor) range from light mint to dark blue/brown.
 * We flatten translucent surfaces to opaque, keep surfaces/readable text
 * contrast-checked, and pick the accent ink by contrast. The result is written
 * back to documentElement.style so CSS only ever reads --uris-* tokens.
 */

const BLACK = { r: 0, g: 0, b: 0, a: 1 };
const WHITE = { r: 255, g: 255, b: 255, a: 1 };

/** @typedef {{r:number,g:number,b:number,a:number}} Rgba */

/**
 * Parse a CSS color (hex 3/4/6/8, rgb/rgba). Returns null for unsupported input.
 * @param {string | null | undefined} value
 * @returns {Rgba | null}
 */
export function parseCssColor(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    const hex = s.match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
        const h = hex[1];
        const toNum = (part) => parseInt(part, 16);
        if (h.length === 3 || h.length === 4) {
            return {
                r: toNum(h[0] + h[0]),
                g: toNum(h[1] + h[1]),
                b: toNum(h[2] + h[2]),
                a: h.length === 4 ? toNum(h[3] + h[3]) / 255 : 1,
            };
        }
        if (h.length === 6 || h.length === 8) {
            return {
                r: toNum(h.slice(0, 2)),
                g: toNum(h.slice(2, 4)),
                b: toNum(h.slice(4, 6)),
                a: h.length === 8 ? toNum(h.slice(6, 8)) / 255 : 1,
            };
        }
        return null;
    }
    const rgb = s.match(/^rgba?\(\s*([+-]?[\d.]+)\s*[, ]\s*([+-]?[\d.]+)\s*[, ]\s*([+-]?[\d.]+)(?:\s*[,/]\s*([+-]?[\d.]+%?))?\s*\)$/i);
    if (!rgb) return null;
    const channel = (n) => Math.max(0, Math.min(255, Number(n)));
    const r = channel(rgb[1]), g = channel(rgb[2]), b = channel(rgb[3]);
    let alpha = 1;
    if (rgb[4] !== undefined) {
        alpha = rgb[4].endsWith('%') ? Number(rgb[4].slice(0, -1)) / 100 : Number(rgb[4]);
    }
    if (![r, g, b, alpha].every(Number.isFinite)) return null;
    return { r, g, b, a: Math.max(0, Math.min(1, alpha)) };
}

/** @param {Rgba} c */
function formatCssColor(c) {
    const r = Math.round(c.r), g = Math.round(c.g), b = Math.round(c.b);
    const a = Math.round(Math.max(0, Math.min(1, c.a)) * 1000) / 1000;
    return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
}

/**
 * WCAG relative luminance of an opaque color (alpha ignored).
 * @param {{r:number,g:number,b:number}} c
 * @returns {number}
 */
export function relativeLuminance(c) {
    const lin = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/**
 * WCAG contrast ratio between two opaque colors.
 * @param {{r:number,g:number,b:number}} a
 * @param {{r:number,g:number,b:number}} b
 * @returns {number}
 */
export function contrastRatio(a, b) {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    const hi = Math.max(la, lb);
    const lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
}

/**
 * Composite a possibly translucent color over an opaque base.
 * @param {Rgba} color
 * @param {Rgba} base
 * @returns {Rgba}
 */
export function flattenColor(color, base) {
    const a = Math.max(0, Math.min(1, color.a));
    return {
        r: color.r * a + base.r * (1 - a),
        g: color.g * a + base.g * (1 - a),
        b: color.b * a + base.b * (1 - a),
        a: 1,
    };
}

/**
 * Mix two colors in sRGB space. `t` = weight of `b`.
 * @param {Rgba} a
 * @param {Rgba} b
 * @param {number} t
 * @returns {Rgba}
 */
function mixColor(a, b, t) {
    const w = Math.max(0, Math.min(1, t));
    return {
        r: a.r + (b.r - a.r) * w,
        g: a.g + (b.g - a.g) * w,
        b: a.b + (b.b - a.b) * w,
        a: 1,
    };
}

/**
 * @param {Rgba} color
 * @param {number} alpha
 * @returns {Rgba}
 */
function withAlpha(color, alpha) {
    return { ...color, a: Math.max(0, Math.min(1, alpha)) };
}

/**
 * Make `fg` meet `min` contrast against every surface by mixing it toward the
 * black/white pole with the best contrast against the first surface.
 * @param {Rgba} fg
 * @param {Rgba[]} surfaces
 * @param {number} [min]
 * @returns {Rgba}
 */
export function ensureContrastOn(fg, surfaces, min = 4.5) {
    const list = surfaces.length ? surfaces : [BLACK];
    const worst = (c) => Math.min(...list.map(s => contrastRatio(c, s)));
    if (worst(fg) >= min) return { ...fg, a: 1 };
    const base = list[0];
    const pole = contrastRatio(BLACK, base) >= contrastRatio(WHITE, base) ? BLACK : WHITE;
    let lo = 0, hi = 1, best = mixColor(fg, pole, 1);
    for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        const cand = mixColor(fg, pole, mid);
        if (worst(cand) >= min) { best = cand; hi = mid; }
        else lo = mid;
    }
    return { ...best, a: 1 };
}

/**
 * @param {string | null | undefined} value
 * @param {Rgba} fallback
 */
function parsedOr(value, fallback) {
    return parseCssColor(value) ?? fallback;
}

/**
 * Derive the complete --uris-* palette from SillyTavern theme variables.
 * Pure function (no DOM) — exported for unit tests.
 * @param {{blurTint?:string, body?:string, quote?:string, warning?:string}} vars
 * @returns {Record<string, string>}
 */
export function resolveThemeTokens(vars = {}) {
    const rawBlur = parsedOr(vars.blurTint, parseCssColor('#1b1d1e'));
    const rawBody = parsedOr(vars.body, parseCssColor('#e8ecea'));
    const rawQuote = parsedOr(vars.quote, parseCssColor('#7fe0ba'));

    // Flatten translucent BlurTintColor over a pole matching its own tone: a
    // dark glass tint stays dark, a light tint stays light (Azure vs MEMO).
    const tintLum = relativeLuminance(rawBlur);
    const base = tintLum > 0.4 ? parseCssColor('#f4f6f6') : parseCssColor('#0b0d0e');
    const bg = flattenColor(rawBlur, base);
    const isLight = relativeLuminance(bg) > 0.4;
    const body = flattenColor(rawBody, bg);

    const header = mixColor(bg, BLACK, 0.06);
    const card = mixColor(bg, body, 0.06);
    const btn = mixColor(bg, body, 0.11);
    const btnHover = mixColor(bg, body, 0.17);
    const surfaces = [bg, card, btn, btnHover];

    const strong = ensureContrastOn(body, surfaces, 4.5);
    const mut = ensureContrastOn(mixColor(strong, bg, 0.3), surfaces, 4.5);
    const dim = ensureContrastOn(mixColor(strong, bg, 0.48), surfaces, 4.5);

    const accent = ensureContrastOn(flattenColor(rawQuote, bg), surfaces, 4.5);
    const darkInk = parseCssColor('#0b1512');
    const lightInk = parseCssColor('#ffffff');
    const ink = contrastRatio(lightInk, accent) > contrastRatio(darkInk, accent) ? lightInk : darkInk;

    const errBase = parsedOr(isLight ? '#b42318' : '#f08a8a', parseCssColor('#f08a8a'));
    const warnParsed = parseCssColor(vars.warning);
    const warnBase = warnParsed
        ? ensureContrastOn(flattenColor(warnParsed, bg), surfaces, 4.5)
        : parsedOr(isLight ? '#8a5a00' : '#e7c15d', parseCssColor('#e7c15d'));
    const err = ensureContrastOn(errBase, surfaces, 4.5);
    const warn = ensureContrastOn(warnBase, surfaces, 4.5);

    const shadowRgb = isLight ? '20, 24, 24' : '0, 0, 0';
    const backdrop = isLight ? 'rgba(20, 24, 24, .35)' : 'rgba(7, 9, 9, .68)';

    return {
        '--uris-bg': formatCssColor(bg),
        '--uris-surface-header': formatCssColor(header),
        '--uris-surface-tabs': formatCssColor(header),
        '--uris-surface-card': formatCssColor(card),
        '--uris-surface-btn': formatCssColor(btn),
        '--uris-surface-btn-hover': formatCssColor(btnHover),

        '--uris-border': formatCssColor(withAlpha(body, 0.22)),
        '--uris-border-soft': formatCssColor(withAlpha(body, 0.11)),

        '--uris-text-strong': formatCssColor(strong),
        '--uris-text-mut': formatCssColor(mut),
        '--uris-text-dim': formatCssColor(dim),

        '--uris-accent': formatCssColor(accent),
        '--uris-accent-ink': formatCssColor(ink),
        '--uris-accent-soft': formatCssColor(withAlpha(accent, 0.12)),
        '--uris-accent-line': formatCssColor(withAlpha(accent, 0.38)),
        '--uris-accent-hover': formatCssColor(withAlpha(accent, 0.18)),

        '--uris-err': formatCssColor(err),
        '--uris-err-soft': formatCssColor(withAlpha(err, 0.12)),
        '--uris-err-line': formatCssColor(withAlpha(err, 0.38)),
        '--uris-err-hover': formatCssColor(withAlpha(err, 0.20)),

        '--uris-warn': formatCssColor(warn),
        '--uris-warn-soft': formatCssColor(withAlpha(warn, 0.12)),
        '--uris-warn-line': formatCssColor(withAlpha(warn, 0.38)),

        '--uris-tint-hover': formatCssColor(withAlpha(body, 0.045)),
        '--uris-backdrop': backdrop,
        '--uris-shadow-window': isLight
            ? `0 20px 50px rgba(${shadowRgb}, .20), 0 2px 8px rgba(${shadowRgb}, .10)`
            : `0 24px 70px rgba(${shadowRgb}, .55), 0 2px 8px rgba(${shadowRgb}, .35)`,
        '--uris-shadow-pop': isLight
            ? `0 14px 36px rgba(${shadowRgb}, .16)`
            : `0 18px 50px rgba(${shadowRgb}, .45)`,
    };
}

/**
 * Apply the derived palette to documentElement and keep it in sync when the
 * SillyTavern theme changes. Returns a cleanup function.
 * @param {Document} [doc]
 * @returns {() => void}
 */
export function applyThemeTokens(doc = document) {
    const root = doc?.documentElement;
    if (!root || !root.style) return () => {};
    let timerId = null;
    let cancelled = false;

    const readVars = () => {
        if (typeof getComputedStyle !== 'function') return {};
        const cs = getComputedStyle(root);
        return {
            blurTint: cs.getPropertyValue('--SmartThemeBlurTintColor'),
            body: cs.getPropertyValue('--SmartThemeBodyColor'),
            quote: cs.getPropertyValue('--SmartThemeQuoteColor'),
            warning: cs.getPropertyValue('--warning-color'),
        };
    };

    const apply = () => {
        if (cancelled) return;
        const tokens = resolveThemeTokens(readVars());
        for (const [key, value] of Object.entries(tokens)) {
            if (root.style.getPropertyValue(key) !== value) root.style.setProperty(key, value);
        }
    };

    apply();

    let observer = null;
    if (typeof MutationObserver !== 'undefined' && root) {
        // st-host: SillyTavern writes --SmartTheme* onto documentElement.style;
        // observing style/class keeps the palette live when the user switches themes.
        const schedule = () => {
            if (cancelled || timerId != null) return;
            // setTimeout instead of requestAnimationFrame: theme switch must
            // still apply while the tab is hidden/occluded (rAF is frozen).
            timerId = setTimeout(() => { timerId = null; apply(); }, 16);
        };
        observer = new MutationObserver(schedule);
        observer.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    }

    return () => {
        cancelled = true;
        observer?.disconnect();
        if (timerId != null) clearTimeout(timerId);
        timerId = null;
    };
}

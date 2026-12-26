// @ts-check
// Structure guard: visual restyling may change colors/sizes inside blocks, but
// must not move blocks, change their DOM order, switch flex/grid direction,
// hide them or alter stacking. Baseline is generated with UPDATE_STRUCTURE=1.
import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINES = join(HERE, 'baselines');

const SELECTORS = [
    '.lab-window',
    '.uris-header',
    '.uris-tabs',
    '.uris-header-actions',
    '.uris-body',
    '.uris-gen',
    '.uris-postnav',
    '.uris-prompt-card',
    '.uris-gen-actions',
    '.uris-gen-params',
    '.uris-refs-panel',
    '.uris-references',
    '.uris-refs-sidebar',
    '.uris-refs-main',
    '.uris-references .uris-pool-grid',
    '.uris-gallery-toolbar',
    '.uris-gallery-grid',
    '.uris-settings-section',
    '.uris-picker-dialog',
    '.uris-action-menu',
];

async function snapshot(page) {
    return page.evaluate((selectors) => {
        const out = {};
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (!el) { out[sel] = null; continue; }
            const cs = getComputedStyle(el);
            const parent = el.parentElement;
            out[sel] = {
                tag: el.tagName,
                parent: parent ? `${parent.tagName}.${parent.className}`.trim() : null,
                index: parent ? [...parent.children].indexOf(el) : -1,
                display: cs.display,
                position: cs.position,
                flexDirection: cs.flexDirection,
                gridTemplateColumns: cs.gridTemplateColumns,
                zIndex: cs.zIndex,
                overflow: cs.overflow,
            };
        }
        return out;
    }, SELECTORS);
}

for (const width of [1280, 390]) {
    test(`layout structure stays put @${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto('/tests/visual/lab.html?theme=dark-lite');
        await page.waitForFunction(() => document.documentElement.dataset.theme);
        const current = await snapshot(page);
        const baselinePath = join(BASELINES, `structure-${width}.json`);
        if (process.env.UPDATE_STRUCTURE === '1' || !existsSync(baselinePath)) {
            mkdirSync(BASELINES, { recursive: true });
            writeFileSync(baselinePath, JSON.stringify(current, null, 2) + '\n');
        }
        const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
        expect(baseline).toBeTruthy();
        expect(current).toEqual(baseline);
    });
}

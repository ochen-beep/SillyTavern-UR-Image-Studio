// @ts-check
// Visual regression: the style lab in four SillyTavern themes (dark, light,
// translucent, warm dark) on desktop.
import { test, expect } from '@playwright/test';

const THEMES = ['dark-lite', 'memo', 'azure', 'cappuccino'];

for (const theme of THEMES) {
    test(`lab ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(`/tests/visual/lab.html?theme=${theme}`);
        await page.waitForFunction(() => document.documentElement.dataset.theme);
        await expect(page).toHaveScreenshot(`lab-${theme}.png`, { fullPage: true });
    });
}

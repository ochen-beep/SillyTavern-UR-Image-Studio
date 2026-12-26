// @ts-check
import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

// Local Windows runs can use the installed Chrome; CI installs Playwright's
// bundled Chromium (`npx playwright install chromium`) and omits PW_CHANNEL.
const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const channel = process.env.PW_CHANNEL || (process.platform === 'win32' && existsSync(chromePath) ? 'chrome' : undefined);

export default defineConfig({
    testDir: '.',
    testMatch: /.*\.spec\.mjs/,
    fullyParallel: true,
    // Chrome instances are heavy on the dev box: 8 parallel workers crashed
    // pages with "Target crashed" / exit code 0xC0000409.
    workers: 2,
    timeout: 60_000,
    expect: {
        toHaveScreenshot: {
            maxDiffPixelRatio: 0.002,
            animations: 'disabled',
            caret: 'hide',
            scale: 'css',
        },
    },
    snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
    use: {
        baseURL: 'http://127.0.0.1:8932',
        headless: true,
        ...(channel ? { channel } : {}),
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
        colorScheme: 'dark',
        reducedMotion: 'reduce',
    },
    projects: [{ name: 'chromium' }],
    webServer: {
        command: 'node serve.mjs',
        port: 8932,
        reuseExistingServer: true,
        timeout: 15_000,
    },
});

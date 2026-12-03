// @ts-check
/**
 * AniworldAI plugin attribution (novelai.aniworldai.org/developers): their
 * gateway counts per-plugin requests via the X-Title header and pays plugin
 * authors a revenue share. The header is sent ONLY to *.aniworldai.org hosts
 * and is user-disableable (settings.sendPluginName, default on).
 */
import { state } from './core.js';

const ATTRIBUTION_SUFFIX = '.aniworldai.org';
const PLUGIN_NAME = 'UR-Image-Studio';

let version = '0';
let versionRequested = false;
// One fire-and-forget manifest read on first use (the file sits at the
// extension root); a failure keeps the fallback — headers still carry the
// bare name. Deliberately NOT at module import: a module-level fetch would
// land in fetch mocks installed before the import in tests.
function requestVersion() {
    if (versionRequested) return;
    versionRequested = true;
    fetch(new URL('../manifest.json', import.meta.url))
        .then(r => r.ok ? r.json() : null)
        .then(m => { const v = String(m?.version || '').trim(); if (v) version = v; })
        .catch(() => {});
}

export function isAttributionHost(value) {
    try {
        const host = new URL(String(value), typeof location === 'undefined' ? undefined : location.href).hostname.toLowerCase();
        return host === ATTRIBUTION_SUFFIX.slice(1) || host.endsWith(ATTRIBUTION_SUFFIX);
    } catch { return false; }
}

/** X-Title headers for *.aniworldai.org hosts unless the user opted out; {} otherwise. */
export function attributionHeaders(value) {
    if (state.settings?.sendPluginName === false) return {};
    if (!isAttributionHost(value)) return {};
    requestVersion();
    return { 'X-Title': `${PLUGIN_NAME}/${version}` };
}

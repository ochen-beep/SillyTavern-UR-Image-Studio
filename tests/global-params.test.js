// @ts-check
// «Использовать параметры генерации для всех чатов»: запись параметра при
// включённом режиме. До фикса глобальные значения было некем задать —
// settings.globalGenerationDefaults оставался вечным null. Контракт:
//   - chat-значение ключа отсутствует → запись идёт в глобальный дефолт;
//   - chat-значение есть → обычный chat-оверрайд (patchChatConfig);
//   - режим выключен → всегда chat-конфиг.
// Чтение (chat ?? global) и проекция на переключении чатов — applyChatConfigToState.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeUserFileServer } from './_helpers.js';

const fileServer = makeUserFileServer({
    fallback(url, options) {
        return globalThis.__realFetch ? globalThis.__realFetch(url, options) : { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    },
});
globalThis.fetch = fileServer.fetch;

globalThis.document = { createElement: () => ({ getContext: () => ({ drawImage: () => {} }) }) };
globalThis.window = { location: { origin: 'http://localhost:8000' }, dispatchEvent: () => {} };

let chatMetadata;
let saveSettingsCalls;

beforeEach(() => {
    chatMetadata = {};
    saveSettingsCalls = 0;
    globalThis.SillyTavern = {
        libs: { localforage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } },
        getContext: () => ({
            extensionSettings: {},
            chatMetadata,
            chatId: 'chat-1',
            saveMetadata: () => {},
            saveSettingsDebounced: () => { saveSettingsCalls++; },
            getRequestHeaders: () => ({}),
        }),
    };
});

async function setup() {
    const core = await import('../src/core.js');
    core.state.settings = {
        useParametersForAllChats: false,
        globalGenerationDefaults: { modelId: null, aspectRatio: null, imageSize: null, quality: null, seed: null },
    };
    core.state.activeImageProfileId = null;
    core.state.activeTemplateId = null;
    core.state.generationDefaults = {};
    const tabGenerate = await import('../src/ui/tab-generate.js');
    const chatBinding = await import('../src/chat-binding.js');
    return { core, tabGenerate, loadChatConfig: chatBinding.loadChatConfig, applyChatConfigToState: chatBinding.applyChatConfigToState };
}

const META_KEY = 'uris_binding';

function putChatDefaults(defaults) {
    chatMetadata[META_KEY] = {
        schemaVersion: 5,
        config: {
            imageProfileId: null,
            templateId: null,
            generationDefaults: { modelId: null, aspectRatio: null, imageSize: null, quality: null, seed: null, ...defaults },
            automationMode: 'manual',
            generationFlow: 'ai-only',
        },
        refs: { referenceIds: [], folderIds: [] },
    };
}

test('глобальный режим + пустой chat-ключ: запись уходит в globalGenerationDefaults, chat не трогается', async () => {
    const { core, tabGenerate, loadChatConfig } = await setup();
    core.state.settings.useParametersForAllChats = true;
    putChatDefaults({});

    await tabGenerate.saveGenerationDefaultByKey('aspectRatio', '16:9');

    assert.equal(core.state.settings.globalGenerationDefaults.aspectRatio, '16:9');
    assert.ok(saveSettingsCalls > 0, 'глобальная запись сохраняется в настройки');
    const binding = await loadChatConfig();
    assert.equal(binding.config.generationDefaults.aspectRatio, null, 'chat-конфиг остался пустым');
    assert.equal(core.state.generationDefaults.aspectRatio, '16:9', 'runtime-проекция обновлена');
});

test('глобальный режим + существующий chat-ключ: обычный chat-оверрайд', async () => {
    const { core, tabGenerate, loadChatConfig } = await setup();
    core.state.settings.useParametersForAllChats = true;
    core.state.settings.globalGenerationDefaults.aspectRatio = '1:1';
    putChatDefaults({ aspectRatio: '9:16' });

    await tabGenerate.saveGenerationDefaultByKey('aspectRatio', '3:4');

    const binding = await loadChatConfig();
    assert.equal(binding.config.generationDefaults.aspectRatio, '3:4', 'перезаписано в чате');
    assert.equal(core.state.settings.globalGenerationDefaults.aspectRatio, '1:1', 'глобал не тронут');
});

test('режим выключен: запись всегда в chat-конфиг', async () => {
    const { core, tabGenerate, loadChatConfig } = await setup();
    core.state.settings.useParametersForAllChats = false;
    putChatDefaults({});

    await tabGenerate.saveGenerationDefaultByKey('quality', 'high');

    const binding = await loadChatConfig();
    assert.equal(binding.config.generationDefaults.quality, 'high');
    assert.equal(core.state.settings.globalGenerationDefaults.quality, null, 'глобал не тронут');
});

test('переключение чатов: applyChatConfigToState подставляет глобальные значения, где chat пуст', async () => {
    const { core, applyChatConfigToState, loadChatConfig } = await setup();
    core.state.settings.useParametersForAllChats = true;
    core.state.settings.globalGenerationDefaults = { modelId: null, aspectRatio: '21:9', imageSize: '2K', quality: 'high' };
    putChatDefaults({ aspectRatio: '1:1' }); // chat имеет только aspectRatio

    const binding = await loadChatConfig();
    applyChatConfigToState(binding);

    assert.equal(core.state.generationDefaults.aspectRatio, '1:1', 'chat-значение приоритетно');
    assert.equal(core.state.generationDefaults.imageSize, '2K', 'глобал подставлен');
    assert.equal(core.state.generationDefaults.quality, 'high', 'глобал подставлен');
    assert.equal(core.state.generationDefaults.modelId, null);
});

// loadSettings normalizes the persisted seed default through core normalizeSeed:
// garbage degrades to null ("random"), 0 stays a valid seed.
// Live-caught 2026-12-17: saveGenerationDefaultByKey wrote `value || null`,
// so a valid seed 0 collapsed into "random" before ever reaching the store.
test('saveGenerationDefaultByKey: seed 0 пишется в глобал как 0, пустая строка — как null', async () => {
    const { core, tabGenerate } = await setup();
    core.state.settings.useParametersForAllChats = true;
    await tabGenerate.saveGenerationDefaultByKey('seed', 0);
    assert.equal(core.state.settings.globalGenerationDefaults.seed, 0);
    await tabGenerate.saveGenerationDefaultByKey('seed', '');
    assert.equal(core.state.settings.globalGenerationDefaults.seed, null);
    // string keys keep their old clearing behavior
    await tabGenerate.saveGenerationDefaultByKey('quality', '');
    assert.equal(core.state.settings.globalGenerationDefaults.quality, null);
});

test('loadSettings: глобальный seed нормализуется (мусор → null, 0 сохраняется)', async () => {
    const { core } = await setup();
    // loadSettings reads ctx.extensionSettings (cloning defaults when absent),
    // so both cases must go through the persisted store, not state.settings.
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings: { ur_image_studio: { globalGenerationDefaults: { modelId: null, aspectRatio: null, imageSize: null, quality: null, seed: 'not-a-number' } } },
        saveSettingsDebounced: () => {},
    });
    core.loadSettings();
    assert.equal(core.state.settings.globalGenerationDefaults.seed, null);

    globalThis.SillyTavern.getContext = () => ({
        extensionSettings: { ur_image_studio: { globalGenerationDefaults: { modelId: null, aspectRatio: null, imageSize: null, quality: null, seed: 0 } } },
        saveSettingsDebounced: () => {},
    });
    core.loadSettings();
    assert.equal(core.state.settings.globalGenerationDefaults.seed, 0);
});

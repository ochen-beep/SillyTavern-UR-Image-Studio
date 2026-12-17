// @ts-check
/**
 * Технические метаданные всех семи контрактов (пункт 2.3 плана 2026-10-05):
 * endpoint-нормализация, пути, авторизация, поллинг, словари параметров.
 * Хранится только то, что реально читают адаптеры, connect-probe и UI
 * (ponytail-правка K4: operations/label/tokenPrefix/wire/catalog были
 * спекулятивной схемой без единого читателя и срезаны).
 *
 * Контракт на поведение: normalize выдают байт-в-байт те же base URL, что и
 * старые адаптерные нормализаторы (покрыто tests/endpoint-utils.test.js).
 */
import { stripTrailingSlashes, stripVersionSuffix, withVersionSuffix } from './endpoint-utils.js';

const POLLINATIONS_CONTRACT = 'pollinations-images';
const NAISTERA_CONTRACT = 'naistera';
const COMFYUI_CONTRACT = 'comfyui';
const OPENAI_IMAGES_CONTRACT = 'openai-images';
const GEMINI_NATIVE_CONTRACT = 'gemini-native';
const GEMINI_INTERACTIONS_CONTRACT = 'gemini-interactions';
const CHAT_COMPLETIONS_CONTRACT = 'chat-completions';
const OPENROUTER_IMAGES_CONTRACT = 'openrouter-images';
const CLOUDFLARE_CONTRACT = 'cloudflare-workers-ai';

export const PROVIDER_DESCRIPTORS = Object.freeze({
    [POLLINATIONS_CONTRACT]: Object.freeze({
        id: POLLINATIONS_CONTRACT,
        defaultEndpoint: 'https://gen.pollinations.ai',
        endpoint: Object.freeze({
            // Старый generationUrl: trim, хвостовые слэши, снять хвостовую /v1,
            // дописать /v1. Пустое значение — null (resolveEndpoint бросит).
            normalize: raw => {
                const base = stripVersionSuffix(raw);
                return base ? withVersionSuffix(base, '/v1') : null;
            },
            generationPath: '/images/generations',
            modelsPath: '/image/models',
            invalidMessage: 'Image provider endpoint is required.',
        }),
        auth: Object.freeze({
            required: true,
            scheme: 'bearer',
            statusCodes: Object.freeze({ 401: 'AUTH_INVALID', 403: 'AUTH_EXPIRED' }),
            missingError: Object.freeze({
                code: 'POLLINATIONS_TOKEN_REQUIRED',
                message: 'Pollinations requires an sk_ access token in the connection Key field.',
            }),
        }),
        parameters: Object.freeze({
            quality: Object.freeze(['standard', 'hd', 'low', 'medium', 'high']),
            resolution: Object.freeze(['1k', '2k', '360p', '480p', '720p', '768p', '1080p', '4k']),
        }),
    }),
    // Naistera tokens are issued by the Telegram bot and have no documented
    // prefix (unlike Pollinations sk_/pk_), so auth only requires non-empty
    // bearer material and never pattern-matches the token shape.
    [NAISTERA_CONTRACT]: Object.freeze({
        id: NAISTERA_CONTRACT,
        defaultEndpoint: 'https://naistera.org',
        endpoint: Object.freeze({
            // Старый baseUrl: trim, хвостовые слэши, снять хвостовой /api.
            normalize: raw => {
                const base = stripTrailingSlashes(raw).replace(/\/api$/i, '');
                return base || null;
            },
            generationPath: '/api/generate',
            jobPath: '/api/generate/jobs/:jobId',
            modelsPath: '/api/models',
            invalidMessage: 'Naistera endpoint is required.',
        }),
        auth: Object.freeze({
            required: true,
            scheme: 'bearer',
            statusCodes: Object.freeze({ 401: 'AUTH_INVALID', 403: 'AUTH_EXPIRED' }),
            missingError: Object.freeze({
                code: 'NAISTERA_TOKEN_REQUIRED',
                message: 'Naistera requires a token from the Telegram bot in the connection Key field.',
            }),
        }),
        parameters: Object.freeze({
            // From the /prompt constructor page; used only for validation,
            // the wire accepts whatever the API declares per model.
            aspectRatios: Object.freeze(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']),
            presets: Object.freeze(['digital', 'realism']),
        }),
        polling: Object.freeze({ intervalMs: 2500, maxMs: 0 }),  // maxMs 0 = connection timeoutMs is the deadline
    }),
    // Локальный ComfyUI: аутентификации нет, ключ опционален (Bearer уходит
    // только если задан — для reverse-proxy перед сервером). Каталога моделей
    // через «Проверить» нет: модель (чекпойнт) вводится вручную.
    [COMFYUI_CONTRACT]: Object.freeze({
        id: COMFYUI_CONTRACT,
        defaultEndpoint: 'http://127.0.0.1:8188',
        endpoint: Object.freeze({
            // Старый comfyBase: trim, хвостовые слэши, снять хвостовой /api.
            normalize: raw => {
                const base = stripTrailingSlashes(raw).replace(/\/api$/i, '');
                return base || null;
            },
            generationPath: '/prompt',
            modelsPath: '/models/checkpoints',
            invalidMessage: 'ComfyUI endpoint is required.',
        }),
        auth: Object.freeze({ required: false, scheme: null }),
        parameters: Object.freeze({}),
        polling: Object.freeze({ intervalMs: 900, maxMs: 0 }),
    }),
    [OPENAI_IMAGES_CONTRACT]: Object.freeze({
        id: OPENAI_IMAGES_CONTRACT,
        defaultEndpoint: 'https://api.openai.com',
        endpoint: Object.freeze({
            // Старый endpointBase: trim, хвостовые слэши, дописать /v1 если
            // её ещё нет.
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                return base ? withVersionSuffix(base, '/v1') : null;
            },
            generationPath: '/images/generations',
            editPath: '/images/edits',
            modelsPath: '/models',
            invalidMessage: 'Image provider endpoint is required.',
        }),
        auth: Object.freeze({ required: true, scheme: 'bearer' }),
    }),
    [GEMINI_NATIVE_CONTRACT]: Object.freeze({
        id: GEMINI_NATIVE_CONTRACT,
        defaultEndpoint: 'https://generativelanguage.googleapis.com',
        endpoint: Object.freeze({
            // Старый generationUrl gemini: /v1beta дописывается, если base
            // ещё не кончается /v1 или /v1beta.
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                return base ? withVersionSuffix(base, '/v1beta', /\/v1(?:beta)?$/i) : null;
            },
            generationPath: '/models/:model:generateContent',
            modelsPath: '/models',
            invalidMessage: 'Gemini Native endpoint is required.',
        }),
        auth: Object.freeze({
            // Стратегия выбирается пробой «Проверить» (x-goog-api-key у Google,
            // bearer у релеев); дескриптор требует только наличия материала.
            required: true,
            scheme: 'bearer|x-goog-api-key',
        }),
    }),
    // Interactions API (v1beta/interactions) — документированная поверхность
    // Nano Banana 2.1+: модель уходит в ТЕЛЕ (model), а не в пути; геометрия
    // живёт в response_format, а не в generationConfig. Тот же normalize/base
    // и та же двойная auth-стратегия, что у gemini-native.
    [GEMINI_INTERACTIONS_CONTRACT]: Object.freeze({
        id: GEMINI_INTERACTIONS_CONTRACT,
        defaultEndpoint: 'https://generativelanguage.googleapis.com',
        endpoint: Object.freeze({
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                return base ? withVersionSuffix(base, '/v1beta', /\/v1(?:beta)?$/i) : null;
            },
            generationPath: '/interactions',
            modelsPath: '/models',
            invalidMessage: 'Gemini Interactions endpoint is required.',
        }),
        auth: Object.freeze({
            required: true,
            scheme: 'bearer|x-goog-api-key',
        }),
    }),
    [CHAT_COMPLETIONS_CONTRACT]: Object.freeze({
        id: CHAT_COMPLETIONS_CONTRACT,
        defaultEndpoint: 'https://api.openai.com',
        endpoint: Object.freeze({
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                return base ? withVersionSuffix(base, '/v1') : null;
            },
            generationPath: '/chat/completions',
            modelsPath: '/models',
            invalidMessage: 'Image provider endpoint is required.',
        }),
        auth: Object.freeze({ required: true, scheme: 'bearer' }),
    }),
    [OPENROUTER_IMAGES_CONTRACT]: Object.freeze({
        id: OPENROUTER_IMAGES_CONTRACT,
        defaultEndpoint: 'https://openrouter.ai',
        endpoint: Object.freeze({
            // Старый base openrouter: официальный origin → /api/v1; иначе
            // строка обязана кончаться /api/v1 (строгий контракт OpenRouter).
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                if (!base) return null;
                if (base === 'https://openrouter.ai') return `${base}/api/v1`;
                if (/\/api\/v1$/i.test(base)) return base;
                return null; // строгий отказ — не «дописать», а упасть
            },
            generationPath: '/images',
            modelsPath: '/models',
            invalidMessage: 'OpenRouter endpoint must be the official origin or end in /api/v1.',
        }),
        auth: Object.freeze({ required: true, scheme: 'bearer' }),
    }),
    // Cloudflare Workers AI (docs/providers/cloudflare-workers-ai.md): канонический
    // base включает account ID — модель уходит в путь генерации (/ai/run/<model>),
    // каталог — /ai/models/search. Ответ JSON (base64) или бинарный — решает
    // адаптер по Content-Type + магическим байтам.
    [CLOUDFLARE_CONTRACT]: Object.freeze({
        id: CLOUDFLARE_CONTRACT,
        defaultEndpoint: 'https://api.cloudflare.com/client/v4/accounts/',
        endpoint: Object.freeze({
            // Принимает: origin + /client/v4/accounts/<id> (с хвостами типа
            // /ai/run/... — обрезаются до корня аккаунта). Без account ID —
            // null → invalidMessage.
            normalize: raw => {
                const base = stripTrailingSlashes(raw);
                if (!base) return null;
                const match = /^(https?:\/\/[^/]+)\/client\/v4\/accounts\/([^/]+)/i.exec(base);
                if (!match) return null;
                return `${match[1]}/client/v4/accounts/${match[2]}`;
            },
            // generationPath заканчивается слэшем: адаптер дописывает model id
            // БЕЗ интерполяции — id вида @cf/<org>/<name> содержат слэши.
            generationPath: '/ai/run/',
            modelsPath: '/ai/models/search',
            invalidMessage: 'Cloudflare endpoint must include the account ID: https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>.',
        }),
        auth: Object.freeze({
            required: true,
            scheme: 'bearer',
            statusCodes: Object.freeze({ 401: 'AUTH_INVALID', 403: 'AUTH_EXPIRED' }),
            missingError: Object.freeze({
                code: 'CLOUDFLARE_TOKEN_REQUIRED',
                message: 'Cloudflare Workers AI requires an API token (with Workers AI permissions) in the connection Key field.',
            }),
        }),
        parameters: Object.freeze({}),
    }),
});

export function getProviderDescriptor(contract) {
    return PROVIDER_DESCRIPTORS[contract] || null;
}

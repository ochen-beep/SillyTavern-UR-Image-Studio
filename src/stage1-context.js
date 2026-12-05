// @ts-check
/**
 * Chat context for Stage 1: the {{user}} card (persona), the {{char}} card,
 * lorebook entries and chat history — optional blocks appended to the Stage 1
 * Scene message.
 *
 * Each block is enabled by its own Settings toggle and clipped to a character
 * budget — Stage 1 gets a much smaller context than an RP preset:
 *  - persona: ctx.powerUserSettings.persona_description;
 *  - character: ctx.characters[ctx.characterId].description (+personality);
 *  - lore: books from chat_metadata.world_info + the character book, entries
 *    via ctx.loadWorldInfo;
 *  - history: the last N chat messages before the anchor post, skipping
 *    is_system/is_hidden, formatted as "Name: text".
 */
import { state, log, normalizeStage1Budget } from './core.js';

const PERSONA_MAX_CHARS = 2000;
const CHARACTER_MAX_CHARS = 4000;
const LORE_MAX_CHARS = 4000;
const HISTORY_MAX_CHARS = 8000;
const HISTORY_MSG_MAX_CHARS = 2000;
// A part left with less room than this is dropped whole — a tiny fragment is
// worse for the LLM than an absent block. The scene part never goes below it.
const BUDGET_MIN_PART_CHARS = 200;
const SCENE_TRUNCATED_MARKER = '\n…(scene truncated)';

/** Прочитанные тумблеры (строгие booleans, depth 0 = выключено). */
export function stage1ContextSettings() {
    const s = state.settings || {};
    return {
        persona: s.stage1IncludePersona === true,
        character: s.stage1IncludeCharacter === true,
        lore: s.stage1IncludeLore === true,
        historyDepth: Number.isFinite(s.stage1HistoryDepth) ? s.stage1HistoryDepth : 0,
    };
}

/** Effective Stage 1 user-payload budget in chars (0 = no limit). */
export function stage1BudgetChars() {
    return normalizeStage1Budget(state.settings?.stage1ContextBudget);
}

/**
 * Total-budget trim over the Stage 1 user payload: `[scenePart, ...extras]`.
 * Within budget (or budget 0) the list passes through unchanged; otherwise
 * parts are clipped last-to-first — history first, scene last — each with a
 * '…' marker (scene gets an explicit "(scene truncated)" marker). The scene
 * part is never trimmed below BUDGET_MIN_PART_CHARS.
 * @param {string[]} parts
 * @param {number} budget
 * @returns {string[]}
 */
export function applyStage1Budget(parts, budget) {
    const list = (Array.isArray(parts) ? parts : []).map(p => String(p ?? '')).filter(p => p.trim());
    if (!Number.isFinite(budget) || budget <= 0) return list;
    let total = list.reduce((sum, p) => sum + p.length, 0);
    if (total <= budget) return list;
    for (let i = list.length - 1; i >= 0 && total > budget; i--) {
        const allowance = i === 0
            ? Math.max(budget - (total - list[i].length), BUDGET_MIN_PART_CHARS)
            : budget - (total - list[i].length);
        if (allowance < BUDGET_MIN_PART_CHARS) {
            total -= list[i].length;
            list[i] = '';
            continue;
        }
        list[i] = list[i].slice(0, allowance) + (i === 0 ? SCENE_TRUNCATED_MARKER : '…');
        total = budget;
    }
    return list.filter(p => p.trim());
}

function clip(text, max) {
    const t = String(text || '').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
}

/** Карточка {{user}}: powerUserSettings.persona_description. */
export function buildPersonaPart(ctx) {
    try {
        const pd = ctx?.powerUserSettings?.persona_description;
        if (!pd || !String(pd).trim()) return '';
        return `[Persona ({{user}}):\n${clip(pd, PERSONA_MAX_CHARS)}]`;
    } catch { return ''; }
}

/** Карточка {{char}}: name + description (+personality) активного персонажа. */
export function buildCharacterPart(ctx) {
    try {
        const ch = ctx?.characters?.[ctx?.characterId];
        if (!ch) return '';
        const body = [ch.description, ch.personality].map(p => String(p || '').trim()).filter(Boolean).join('\n');
        if (!body) return '';
        return `[Character ({{char}}): ${String(ch.name || '—')}\n${clip(body, CHARACTER_MAX_CHARS)}]`;
    } catch { return ''; }
}

/** Источники лорбука: книга чата + книга, привязанная к персонажу. */
export function resolveLorebookSources(ctx) {
    const books = [];
    try {
        const chatBook = ctx?.chatMetadata?.world_info;
        if (typeof chatBook === 'string' && chatBook.trim()) books.push(chatBook);
        const ch = ctx?.characters?.[ctx?.characterId];
        const charBook = ch?.extensions?.world;
        if (typeof charBook === 'string' && charBook.trim() && !books.includes(charBook)) books.push(charBook);
    } catch { /* нет чата — нет книг */ }
    return books;
}

/** Записи одной книги через ctx.loadWorldInfo; отключённые и пустые — мимо. */
export async function loadLorebookEntries(ctx, book) {
    if (typeof ctx?.loadWorldInfo !== 'function') return [];
    try {
        const payload = await ctx.loadWorldInfo(book);
        const container = payload?.entries;
        const rows = Array.isArray(container)
            ? container.map(entry => [undefined, entry])
            : container && typeof container === 'object'
                ? Object.entries(container)
                : [];
        const entries = [];
        for (const [key, entry] of rows) {
            if (!entry || typeof entry !== 'object') continue;
            if (entry.disable === true || entry.disabled === true) continue;
            const content = String(entry.content || '').trim();
            if (!content) continue;
            const uid = entry.uid ?? (typeof key === 'string' && /^\d+$/.test(key) ? Number(key) : undefined);
            const label = entry.comment || (Array.isArray(entry.key) ? entry.key[0] : undefined) || `Entry ${uid ?? '?'}`;
            entries.push({ book, uid, label, content });
        }
        entries.sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
        return entries;
    } catch (e) {
        log('stage1-context: lorebook load failed for', book, e?.message || e);
        return [];
    }
}

/** Блок лорбука: все записи всех привязанных книг, суммарно ≤ LORE_MAX_CHARS. */
export async function buildLorePart(ctx) {
    const books = resolveLorebookSources(ctx);
    if (!books.length) return '';
    const lines = [];
    let budget = LORE_MAX_CHARS;
    for (const book of books) {
        for (const entry of await loadLorebookEntries(ctx, book)) {
            const line = `- ${entry.label}: ${entry.content}`;
            if (line.length > budget) {
                lines.push(clip(line, budget) + '…');
                return `[Lorebook:\n${lines.join('\n')}]`;
            }
            lines.push(line);
            budget -= line.length;
        }
    }
    return lines.length ? `[Lorebook:\n${lines.join('\n')}]` : '';
}

/**
 * Chat history: the last `depth` messages before the anchor (msgId), without
 * is_system/is_hidden. Text comes from m.mes.
 */
export function buildHistoryPart(ctx, depth, anchorMsgId = null) {
    const d = Number.isFinite(depth) ? Math.floor(depth) : 0;
    if (d <= 0) return '';
    try {
        const chat = ctx?.chat;
        if (!Array.isArray(chat) || !chat.length) return '';
        let endIdx = chat.length;
        if (anchorMsgId != null && Number.isFinite(Number(anchorMsgId))) {
            endIdx = Math.min(Number(anchorMsgId), chat.length);
        }
        const name1 = ctx?.name1 || 'User';
        const picked = [];
        for (let i = endIdx - 1; i >= 0 && picked.length < d; i--) {
            const m = chat[i];
            if (!m || m.is_system === true || m.is_hidden === true) continue;
            const text = String(m.mes || '').trim();
            if (!text) continue;
            const name = m.is_user ? name1 : (m.name || ctx?.name2 || 'Character');
            picked.push(`${name}: ${clip(text, HISTORY_MSG_MAX_CHARS)}`);
        }
        picked.reverse();
        if (!picked.length) return '';
        return `[Chat history (earlier messages; context only, do NOT react to these as current):\n${clip(picked.join('\n'), HISTORY_MAX_CHARS)}]`;
    } catch { return ''; }
}

/**
 * Собрать все включённые блоки. Возвращает массив строк — отдельных
 * user-сообщений для профильного пути (Connection Manager передаёт массив
 * as-is) или склеенных '\n\n' для кастомного (text-api).
 * @returns {Promise<string[]>}
 */
export async function buildStage1ContextParts(ctx, { msgId = null } = {}) {
    const cfg = stage1ContextSettings();
    const parts = [];
    if (cfg.persona) parts.push(buildPersonaPart(ctx));
    if (cfg.character) parts.push(buildCharacterPart(ctx));
    if (cfg.lore) parts.push(await buildLorePart(ctx));
    if (cfg.historyDepth > 0) parts.push(buildHistoryPart(ctx, cfg.historyDepth, msgId));
    return parts.filter(Boolean);
}

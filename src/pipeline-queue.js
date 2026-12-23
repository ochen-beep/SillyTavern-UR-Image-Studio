// @ts-check
/**
 * Batch generation queue: createQueueItem → enqueueGeneration → processQueue.
 * Extracted from pipeline.js (see docs
 * docs/archive/specs/2026-07-18-remove-descrefs-and-split-pipeline-design.md).
 *
 * processQueue orchestrates both stages, so it imports Stage 1 and Stage 2.
 */
import { state, getCtx, log, error, fnv1a32 } from './core.js';
import { recordDiagnosticEvent, hashDiagnosticId } from './diagnostic-events.js';
import { hashMessage, deepFreezeSnapshot } from './generation-drafts.js';
import { resolveChatConfigSnapshot } from './pipeline-config.js';
import { runStage2ForDraft } from './pipeline-stage2.js';
import { noteQueued, noteRunning, noteFinished } from './ui/queue-log.js';
import { repo } from './repo.js';

// ── Queue: explicit source identity and action ──

/**
 * Build a queue item with captured source identity. The queue only carries
 * submission snapshots (current-prompt-stage2): the auto full-pipeline runs in
 * the autolane, not here.
 *
 * @param {{chatId:string,msgId:number,messageText:string,requestedAction:'current-prompt-stage2',templateId:string|null,submission?:object|null,now?:()=>string}} input
 * `submission` is the submit-time snapshot
 * `{prompt, aspectRatio?, imageSize?, quality?, references?}` captured at
 * click time; the queue deep-freezes a copy so later draft edits cannot
 * change what a queued Stage 2 will submit.
 * @returns {import('./core.js').GenerationQueueItem}
 */
export async function createQueueItem({ chatId, msgId, messageText, requestedAction, templateId, submission = null, now = () => new Date().toISOString() }) {
    if (requestedAction !== 'current-prompt-stage2') {
        throw new Error(`Unknown requestedAction: ${requestedAction}`);
    }
    if (submission == null || typeof submission.prompt !== 'string' || !submission.prompt.trim()) {
        throw new Error('submission.prompt must be a non-empty string');
    }
    // Explicit field copy: the snapshot must not alias (or freeze) the caller's
    // object, and its shape is validated here rather than at paid-dispatch time.
    const submissionSnapshot = submission == null ? null : deepFreezeSnapshot({
        prompt: submission.prompt,
        aspectRatio: submission.aspectRatio ?? null,
        imageSize: submission.imageSize ?? null,
        quality: submission.quality ?? null,
        seed: submission.seed ?? null,
        references: {
            includedIds: [...(submission.references?.includedIds || [])],
            excludedIds: [...(submission.references?.excludedIds || [])],
            revision: submission.references?.revision || 0,
        },
    });
    // Resolve schema-v5 binding and route together at enqueue time. The route is
    // deep-cloned so later connection edits cannot change a queued Stage 2 call.
    const chatConfig = deepFreezeSnapshot(await resolveChatConfigSnapshot());
    // Studio items carry their scene text: there is no chat message to re-read
    // at execution time, and the studio scope survives chat switches.
    // Submission items deliberately do NOT: per the deferred-queue contract they
    // keep re-reading the live chat and are rejected on stale state before any
    // paid request.
    const item = {
        chatId,
        msgId,
        messageHash: hashMessage(messageText),
        requestedAction,
        templateId: templateId || null,
        chatConfig,
        enqueuedAt: now(),
        ...(chatId === repo.studio.CHAT_ID ? { messageText: String(messageText || '') } : {}),
        ...(submissionSnapshot ? { submission: submissionSnapshot } : {}),
    };
    recordDiagnosticEvent({
        event: 'queue-enqueue', stage: 'queue', chatHash: hashDiagnosticId(chatId), msgId,
        details: { requestedAction, submission: submissionSnapshot != null },
    });
    return item;
}

/**
 * Enqueue a generation action. Returns a promise resolved when the item is processed.
 *
 * @param {import('./core.js').GenerationQueueItem} item
 * @returns {Promise<object|null>}
 */
export function enqueueGeneration(item) {
    return new Promise((resolve, reject) => {
        const entry = { item, resolve, reject, queueId: uid() };
        state.queue.push(entry);
        // retry-снапшот для кнопки «Повторить» в ленте: поля пересборки item.
        // messageText для обычного поста сюда не попадает (item его не хранит) —
        // resubmitQueueRow читает живой чат, чтобы хэш-гвард осталась честной;
        // студийный текст сцены хранится в самом item. Тот же снапшот получает
        // строка авто-повтора (autoRetryAmbiguous), если задача упадёт доставкой.
        const retrySnapshot = Object.freeze({
            chatId: item.chatId,
            msgId: item.msgId,
            messageText: item.messageText ?? '',
            templateId: item.templateId,
            submission: item.submission,
        });
        noteQueued({
            id: entry.queueId,
            label: queueLabel(item),
            lane: 'queue',
            retry: retrySnapshot,
        });
        state.queueRetrySnapshots = state.queueRetrySnapshots || new Map();
        state.queueRetrySnapshots.set(entry.queueId, retrySnapshot);
        processQueue();
    });
}

let _queueSeq = 0;

function uid() {
    _queueSeq += 1;
    return `q${_queueSeq}`;
}

/**
 * Строка ленты завершена; retry-снапшот элемента больше не нужен в state —
 * кнопка «Повторить» читает его копию из самой строки ленты, а Map без чистки
 * росла всю сессию, удерживая промпт и submission каждого завершённого элемента
 * (строки ленты вытесняются по MAX_ROWS, снапшоты — нет).
 */
function finishItem(queueId, status, detail = '') {
    noteFinished(queueId, status, detail);
    state.queueRetrySnapshots?.delete(queueId);
}

/** Подпись строки очереди: пост, из которого пришла генерация. */
function queueLabel(item) {
    return item?.chatId === repo.studio.CHAT_ID ? 'Студия' : `Пост #${Number(item?.msgId) + 1}`;
}

// Элемент, который прямо сейчас исполняется очередью (уже вынут из
// state.queue) — участвует в guard'е двойного запуска (пункт 3.2).
let runningQueueItem = null;

async function processQueue() {
    if (state.queueRunning) return;
    state.queueRunning = true;
    state.queueAbort = new AbortController();

    try {
        while (state.queue.length && !state.queueAbort.signal.aborted) {
            const { item, resolve, reject, queueId } = state.queue.shift();
            runningQueueItem = item;
            try {
                const ctx = getCtx();
                // Studio items keep the text captured at enqueue time: there is
                // no source message, and their scope does not go stale when the
                // user opens another chat while the queue runs.
                const isStudioItem = item.chatId === repo.studio.CHAT_ID;
                const messageText = isStudioItem
                    ? (item.messageText || '')
                    : (ctx.chat?.[item.msgId]?.mes || '');
                if (!isStudioItem && state.currentChatId && state.currentChatId !== item.chatId) {
                    recordDiagnosticEvent({ event: 'queue-reject-stale-chat', level: 'warn', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId });
                    throw new Error('Queued item belongs to another chat');
                }
                if (!isStudioItem && hashMessage(messageText) !== item.messageHash) {
                    recordDiagnosticEvent({ event: 'queue-reject-message-changed', level: 'warn', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId });
                    throw new Error('Queued source message changed');
                }
                const input = {
                    chatId: item.chatId,
                    msgId: item.msgId,
                    messageText,
                    templateId: item.templateId,
                    chatConfig: item.chatConfig,
                };
                let entry;
                // The queue only carries submission snapshots; the auto
                // full-pipeline runs in the autolane (pipeline-stage1.js).
                // onStart fires when the run truly starts (past the per-post
                // chain): the лента row flips waiting → running then, not at
                // dequeue — a queued item may still wait behind a manual
                // generation on the same post.
                entry = await runStage2ForDraft(input, (s) => { log('Q:', s); }, state.queueAbort.signal,
                    {
                        ...(item.submission ? { submission: item.submission } : {}),
                        onStart: () => noteRunning(queueId),
                    });
                recordDiagnosticEvent({ event: 'queue-complete', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId, outcome: 'completed' });
                finishItem(queueId, 'success');
                resolve(entry);
            } catch (e) {
                if (e.name === 'AbortError') {
                    finishItem(queueId, 'cancelled');
                    reject(new DOMException('Aborted by user', 'AbortError'));
                    // A whole-queue stop aborts the shared controller; a per-item
                    // cancel (abortGeneration on this item's ownController) does
                    // not, so the queue continues with the next item.
                    if (state.queueAbort?.signal.aborted) break;
                    continue;
                }
                // Opt-in auto-retry (2026-09-28): one automatic resubmission for
                // IMAGE_DELIVERY_AMBIGUOUS only. By then the «Авто» ladder has
                // recorded the broken direct path, so the retry goes through the
                // ST proxy with no doomed direct attempt. Strictly once per item
                // (retriedAmbiguous marker), queue-lane only (these carry the
                // resubmit snapshot), and never for user aborts.
                const { autoRetryAmbiguous } = state.settings;
                if (autoRetryAmbiguous === true && e?.code === 'IMAGE_DELIVERY_AMBIGUOUS' && item.retriedAmbiguous !== true) {
                    // Guard 3.2 действует и для авто-повтора: если пользователь успел
                    // вручную поставить ту же генерацию, пока эта исполнялась, повтор
                    // дал бы вторую платную попытку. runningQueueItem не смотрим —
                    // в этот момент это сам упавший item с тем же отпечатком.
                    if (!canAutoRetry(item)) {
                        const skipNote = 'авто-повтор пропущен: та же генерация уже в очереди';
                        error('Q item failed:', `${e.message || ''} · ${skipNote}`.trim());
                        finishItem(queueId, 'error', `${e.message || ''} · ${skipNote}`.trim());
                        recordDiagnosticEvent({
                            event: 'queue-auto-retry-skipped', level: 'warn', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId,
                            details: { reason: 'IMAGE_DELIVERY_AMBIGUOUS', outcome: 'duplicate-queued' },
                        });
                        reject(e);
                        continue;
                    }
                    const retriedItem = { ...item, retriedAmbiguous: true };
                    const retryQueueId = uid();
                    state.queue.push({ item: retriedItem, resolve, reject, queueId: retryQueueId });
                    // Строке авто-повтора — тот же снапшот «Повторить»: если
                    // откажется и она, у пользователя останется ручная кнопка.
                    // Читается ДО finishItem, который снимает снапшот с state.
                    const retrySnapshot = state.queueRetrySnapshots?.get(queueId) || null;
                    finishItem(queueId, 'error', `${e.message || ''} · авто-повтор поставлен в очередь`.trim());
                    noteQueued({ id: retryQueueId, label: `${queueLabel(item)} · авто-повтор`, lane: 'queue', retry: retrySnapshot });
                    recordDiagnosticEvent({
                        event: 'queue-auto-retry', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId,
                        details: { reason: 'IMAGE_DELIVERY_AMBIGUOUS', retryQueueId },
                    });
                    continue;
                }
                error('Q item failed:', e.message);
                finishItem(queueId, 'error', e.message || '');
                recordDiagnosticEvent({ event: 'queue-error', level: 'error', stage: 'queue', chatHash: hashDiagnosticId(item.chatId), msgId: item.msgId, outcome: 'error', details: { errorName: e?.name || null } });
                reject(e);
            }
        }
    } finally {
        runningQueueItem = null;
        state.queueRunning = false;
        state.queueAbort = null;
        // Reject remaining tasks
        for (const remaining of state.queue) {
            finishItem(remaining.queueId, 'cancelled');
            remaining.reject(new DOMException('Queue stopped', 'AbortError'));
        }
        state.queue = [];
    }
}

/**
 * Отпечаток генерации для guard'а двойного запуска (пункт 3.2 плана
 * 2026-10-05): (connId, modelId, промпт, стороны, размер, quality).
 * fnv1a32 — не крипто: нужно только, чтобы два одинаковых клика совпали.
 * @param {object} item — очередь-элемент из createQueueItem
 * @returns {number}
 */
export function queueItemFingerprint(item) {
    const config = item?.chatConfig || {};
    const sub = item?.submission || {};
    return fnv1a32([
        config.imageProfileId ?? '',
        config.imageRoute?.modelId ?? config.generationDefaults?.modelId ?? '',
        String(sub.prompt || ''),
        sub.aspectRatio ?? '', sub.imageSize ?? '', sub.quality ?? '',
        sub.seed ?? '',
    ].join('\u0000'));
}

/**
 * Guard двойного запуска: та же генерация уже стоит в очереди или исполняется?
 * Возвращает найденный элемент-дубликат или null. Ручной явный повтор остаётся
 * возможным — решение за пользователем в подтверждении.
 * @param {object} item
 * @returns {object|null}
 */
export function findQueuedDuplicate(item) {
    if (!item) return null;
    const fingerprint = queueItemFingerprint(item);
    const candidates = [runningQueueItem, ...state.queue.map(entry => entry.item)].filter(Boolean);
    return candidates.find(other => other !== item && queueItemFingerprint(other) === fingerprint) || null;
}

/**
 * Разрешён ли авто-повтор неоднозначной доставки: та же генерация не должна уже
 * стоять в очереди — иначе повтор станет второй платной попыткой. Отличается от
 * findQueuedDuplicate тем, что не смотрит на runningQueueItem: блок catch всё ещё
 * исполняет упавший item (совпадающий отпечаток → ложный дубликат для любого
 * копии-item). Смотрит только на state.queue — то, что поставлено после падения.
 * @param {object} item — упавший элемент очереди
 * @returns {boolean} true — авто-повтор можно ставить
 */
export function canAutoRetry(item) {
    const fingerprint = queueItemFingerprint(item);
    return !state.queue.some(entry => queueItemFingerprint(entry.item) === fingerprint);
}

/**
 * Stop the batch queue. Aborting the shared queue controller cascades to every
 * queued Stage 2 (each links its own controller to this signal) and aborts the
 * in-flight Stage 1 directly, so the queue stops without touching unrelated
 * manual generations. Per-item cancellation uses abortGeneration(requestId).
 * @returns {void}
 */
export function stopQueue() {
    state.queueAbort?.abort();
}

/**
 * Снять одну ожидающую задачу очереди (крестик в ленте панели QUEUE).
 * Выполняющийся или неизвестный id — no-op: выполняющийся уже вне state.queue,
 * его отмена — «Пропустить»-семантика через abortGeneration(requestId).
 * @param {string} queueId
 * @returns {boolean} true, если ожидающий элемент был найден и снят
 */
export function cancelQueuedItem(queueId) {
    const index = state.queue.findIndex(entry => entry.queueId === queueId);
    if (index === -1) return false;
    const [entry] = state.queue.splice(index, 1);
    finishItem(entry.queueId, 'cancelled');
    entry.reject(new DOMException('Queue stopped', 'AbortError'));
    return true;
}

/**
 * Гасить ожидающие элементы чужого чата одним действием — вызов из
 * CHAT_CHANGED: одно уведомление вместо N ошибок stale-гварда по мере прогона.
 * Выполняющийся элемент не трогается (его проверка уже пройдена, платный
 * запрос в полёте), студийные элементы не привязаны к чату и переживают
 * переключение. Отклонение — 'Queue stopped' AbortError: сабмиттер молчит,
 * общий тост делает вызывающий код.
 * @param {string} currentChatId чат, в который переключился пользователь
 * @returns {number} сколько ожидающих элементов отменено
 */
export function cancelForeignQueueItems(currentChatId) {
    const foreign = state.queue.filter(({ item }) =>
        item.chatId !== repo.studio.CHAT_ID && item.chatId !== currentChatId);
    if (!foreign.length) return 0;
    const ids = new Set(foreign.map(entry => entry.queueId));
    state.queue = state.queue.filter(entry => !ids.has(entry.queueId));
    for (const { queueId, reject } of foreign) {
        finishItem(queueId, 'cancelled');
        reject(new DOMException('Queue stopped', 'AbortError'));
    }
    recordDiagnosticEvent({
        event: 'queue-cancel-foreign-chat', level: 'warn', stage: 'queue',
        chatHash: hashDiagnosticId(currentChatId),
        details: { count: foreign.length },
    });
    return foreign.length;
}

/**
 * Повторить упавшую задачу из ленты: пересобрать item из сохранённого снапшота
 * строки и поставить в очередь. Конфиг чата резолвится заново на момент
 * повтора (актуальное подключение), текст сообщения для обычного поста читается
 * живым — гварды stale-chat/message-changed работают как у первой отправки.
 * `deps.guard` — асинхронная проверка построенного item (UI-слой ставит гвард
 * дубликатов): false отменяет постановку, возвращается null.
 * @param {{chatId:string,msgId:number,messageText:string,templateId:string|null,submission:object}} retry
 * @param {{guard?:Function}} [deps]
 * @returns {Promise<object|null>}
 */
export async function resubmitQueueRow(retry, deps = {}) {
    const messageText = retry.chatId === repo.studio.CHAT_ID
        ? String(retry.messageText || '')
        : (getCtx().chat?.[retry.msgId]?.mes || '');
    const item = await createQueueItem({
        chatId: retry.chatId,
        msgId: retry.msgId,
        messageText,
        requestedAction: 'current-prompt-stage2',
        templateId: retry.templateId,
        submission: retry.submission,
    });
    if (deps.guard && !(await deps.guard(item))) return null;
    return enqueueGeneration(item);
}

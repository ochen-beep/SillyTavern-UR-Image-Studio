// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { supportedImageSizesFor, imageSizeSupported, unsupportedImageSizeReason, IMAGE_SIZE_TIERS, seedFieldFor } from '../src/image-model-capabilities.js';

test('lite-модель ограничена 1K — это документированная особенность, а не догадка', () => {
  // ai.google.dev: "Gemini 3.1 Flash Lite Image only supports 1K resolution."
  assert.deepEqual(supportedImageSizesFor('gemini-3.1-flash-lite-image'), ['1K']);
  assert.equal(imageSizeSupported('gemini-3.1-flash-lite-image', '1K'), true);
  assert.equal(imageSizeSupported('gemini-3.1-flash-lite-image', '2K'), false);
  assert.equal(imageSizeSupported('gemini-3.1-flash-lite-image', '4K'), false);
  assert.match(unsupportedImageSizeReason('gemini-3.1-flash-lite-image', '2K'), /поддерживает только 1K/);
});

test('2.x поколение не имеет параметра размера вовсе', () => {
  for (const id of ['gemini-2.5-flash-image', 'google/gemini-2.5-flash-image', 'nano-banana']) {
    assert.deepEqual(supportedImageSizesFor(id), [], id);
    assert.equal(imageSizeSupported(id, '1K'), false, id);
    assert.match(unsupportedImageSizeReason(id, '1K'), /не имеет параметра размера/, id);
  }
});

test('3.x pro и flash различаются наборами тиров', () => {
  assert.deepEqual(supportedImageSizesFor('gemini-3-pro-image-preview'), ['1K', '2K', '4K']);
  assert.deepEqual(supportedImageSizesFor('gemini-3.1-flash-image'), ['512', '1K', '2K', '4K']);
  assert.deepEqual(supportedImageSizesFor('gemini-3.1-flash-image-preview'), ['512', '1K', '2K', '4K']);
  // lite-правило должно проверяться раньше flash-правила, иначе lite получит 512
  assert.equal(imageSizeSupported('gemini-3.1-flash-lite-image', '512'), false);
  // NB3 (2026-12): 8K — новый тир; 512 у него нет
  assert.deepEqual(supportedImageSizesFor('gemini-nano-banana-3'), ['1K', '2K', '4K', '8K']);
  assert.equal(imageSizeSupported('gemini-nano-banana-3', '8K'), true);
  assert.equal(imageSizeSupported('gemini-nano-banana-3', '512'), false);
  // 1K — единственный тир, общий для всех: отправка его не должна предупреждать
  for (const [, tiers] of [['pro', ['1K', '2K', '4K']], ['flash', ['512', '1K', '2K', '4K']]]) {
    assert.ok(tiers.includes('1K'));
  }
});

test('алиасы nano-banana раскрываются в те же наборы', () => {
  assert.deepEqual(supportedImageSizesFor('nano-banana-pro'), ['1K', '2K', '4K']);
  assert.deepEqual(supportedImageSizesFor('nano-banana-2'), ['512', '1K', '2K', '4K']);
});

test('неизвестные модели не запираются: null = «нет знаний», а не запрет', () => {
  for (const id of ['gpt-image-2.5', 'flux-kontext-pro', 'some-new-image-model', '', null, undefined]) {
    assert.equal(supportedImageSizesFor(id), null, String(id));
    assert.equal(imageSizeSupported(id, '4K'), null, String(id));
    assert.equal(unsupportedImageSizeReason(id, '4K'), null, String(id));
  }
});

test('пустой или отсутствующий размер не даёт причины для отказа', () => {
  assert.equal(unsupportedImageSizeReason('gemini-3.1-flash-lite-image', ''), null);
  assert.equal(unsupportedImageSizeReason('gemini-3.1-flash-lite-image', '  '), null);
  assert.deepEqual(IMAGE_SIZE_TIERS, ['512', '1K', '2K', '4K', '8K']);
});

// ── Seed field gating (2026-12-16) ──
// The UI only offers a seed where the wire can carry it. Precedence: a
// non-empty manifest supportedParameters enum decides per-model (NanoGpt
// banana-2.1/3 declare seed; OpenRouter flux/qwen/seedream do); without one,
// the contract decides — pollinations/naistera/comfyui document seed for
// every model, while OpenAI (no seed in /images/generations reference),
// Chat Completions and Gemini document none. Unknown = hidden, not offered.

test('seedFieldFor: non-empty manifest enum decides per-model', () => {
  assert.equal(seedFieldFor('nano-banana-2.1', 'openai-images', ['seed', 'resolutions']), true);
  assert.equal(seedFieldFor('gpt-image-2', 'openai-images', ['resolution', 'quality']), false);
  // An empty manifest enum carries no knowledge — fall through to the contract.
  assert.equal(seedFieldFor('gpt-image-2', 'openai-images', []), false);
});

test('seedFieldFor: contracts with documented seed for every model', () => {
  assert.equal(seedFieldFor('flux', 'pollinations-images', null), true);
  assert.equal(seedFieldFor('nano-banana', 'naistera', null), true);
  assert.equal(seedFieldFor('dream.safetensors', 'comfyui', null), true);
});

test('seedFieldFor: contracts with no seed parameter at all stay closed', () => {
  assert.equal(seedFieldFor('gpt-image-2', 'openai-images', null), false);
  assert.equal(seedFieldFor('dall-e-3', 'openai-images', null), false);
  assert.equal(seedFieldFor('gemini-3-pro-image', 'gemini-native', null), false);
  assert.equal(seedFieldFor('x', 'chat-completions', null), false);
  // Unknown contract: nothing documented, nothing offered.
  assert.equal(seedFieldFor('m', 'custom-contract', null), false);
});

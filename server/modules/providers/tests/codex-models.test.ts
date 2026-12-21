import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CODEX_PREDEFINED_MODELS, CodexProviderModels } from '@/modules/providers/list/codex/codex-models.provider.js';

const require = createRequire(import.meta.url);

const findCodexModel = (value: string) =>
  CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

test('lists GPT-6 Sol and GPT-6 Luna with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6-sol');
  assert.equal(sol?.label, 'GPT-6 Sol');
  assert.equal(sol?.effort?.default, 'medium');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const luna = findCodexModel('gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort?.default, 'medium');
  assert.deepEqual(
    luna?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
});

test('bundles a Codex CLI new enough to know the GPT-6 Sol and Luna models', () => {
  // Codex only ships metadata for gpt-6-sol / gpt-6-luna from 0.155.0 on. An
  // older CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to `medium`.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 179, `bundled @openai/codex ${version} predates 0.179.0`);
});

test('includes the December 2026 models without losing saved legacy choices', () => {
  for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-terra']) {
    assert.ok(findCodexModel(id), `Missing ${id}`);
  }
  assert.equal(CODEX_PREDEFINED_MODELS.DEFAULT, 'gpt-6-sol');
});


test('ignores a models cache written by an older Codex CLI so newer models stay available', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-models-'));
  const cachePath = path.join(directory, 'models_cache.json');
  try {
    const models = [{ slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', visibility: 'list' }];
    await writeFile(cachePath, JSON.stringify({ client_version: '0.156.1', models }));
    const stale = await new CodexProviderModels(cachePath, '0.179.0').getSupportedModels();
    assert.ok(stale.OPTIONS.some((option) => option.value === 'gpt-6.3-astra'));
    // Same version: the account-specific cache is authoritative again.
    const fresh = await new CodexProviderModels(cachePath, '0.156.1').getSupportedModels();
    assert.ok(!fresh.OPTIONS.some((option) => option.value === 'gpt-6.3-astra'));
    await writeFile(cachePath, JSON.stringify({ client_version: '0.179.0', models: [...models, { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list' }] }));
    const current = await new CodexProviderModels(cachePath, '0.179.0').getSupportedModels();
    assert.ok(current.OPTIONS.some((option) => option.value === 'gpt-6.3-astra'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('adds listed Codex cache models and tolerates a missing or malformed cache', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-models-'));
  const cachePath = path.join(directory, 'models_cache.json');
  const models = new CodexProviderModels(cachePath, '0.179.0');
  try {
    assert.deepEqual(await models.getSupportedModels(), CODEX_PREDEFINED_MODELS);
    await writeFile(cachePath, JSON.stringify({ client_version: '0.179.0', models: [
      { slug: 'future-model', display_name: 'Future model', visibility: 'list' },
      { slug: 'internal-model', visibility: 'hide' },
      { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list' },
      null,
    ] }));
    const catalog = await models.getSupportedModels();
    assert.equal(catalog.OPTIONS.find((option) => option.value === 'future-model')?.label, 'Future model');
    assert.ok(!catalog.OPTIONS.some((option) => option.value === 'internal-model'));
    assert.ok(!catalog.OPTIONS.some((option) => option.value === 'gpt-6.3-astra'), 'public API models unavailable to this account stay out of its picker');
    assert.ok(catalog.OPTIONS.some((option) => option.value === catalog.DEFAULT));
    assert.equal(catalog.OPTIONS.filter((option) => option.value === 'gpt-6-luna').length, 1);
    await writeFile(cachePath, 'invalid json');
    assert.deepEqual(await models.getSupportedModels(), CODEX_PREDEFINED_MODELS);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

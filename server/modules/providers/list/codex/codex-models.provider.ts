import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createRequire } from 'node:module';

import TOML from '@iarna/toml';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/** Curated Codex catalog shipped as immutable CloudCLI defaults. */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    // Official model catalog, December 2026; actual access depends on the connected account.
    ...[
      { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
      { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    ].map((model) => ({
      ...model,
      effort: { default: 'medium', values: ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value })) },
    })),
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Workhorse model for coding and everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Latest frontier agentic coding model.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Fast and affordable agentic coding model.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Frontier model for complex coding, research, and real-world work.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'gpt-5.4',
      label: 'GPT-5.4',
      description: 'Strong model for everyday coding.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'gpt-5.4-mini',
      label: 'GPT-5.4 Mini',
      description: 'Small, fast, and cost-efficient model for simpler coding tasks.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'gpt-6-sol',
};

const requireFromHere = createRequire(import.meta.url);

/** Parses `major.minor.patch` into a comparable number triple; null when unparsable. */
function parseVersion(value: unknown): [number, number, number] | null {
  const match = typeof value === 'string' ? /^(\d+)\.(\d+)\.(\d+)/.exec(value) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Version of the Codex CLI Maestro launches sessions with (null when it cannot be read). */
function readBundledCodexVersion(): string | null {
  try {
    return readOptionalString(readObjectRecord(requireFromHere('@openai/codex/package.json'))?.version) ?? null;
  } catch {
    return null;
  }
}

/**
 * The Codex backend filters the model catalog by the client version that fetched it.
 * A cache written by an older CLI (e.g. a previous bundled CLI) silently omits newer
 * models such as gpt-6.3-astra, so it must not be used to hide models.
 */
function isCacheOlderThanBundledCli(cacheClientVersion: unknown, bundledVersion: string | null): boolean {
  const cached = parseVersion(cacheClientVersion);
  const bundled = parseVersion(bundledVersion);
  if (!bundled) return false;
  // Missing client_version means a cache we cannot vouch for.
  if (!cached) return true;
  for (let i = 0; i < 3; i += 1) {
    if (cached[i] !== bundled[i]) return cached[i] < bundled[i];
  }
  return false;
}

const CODEX_CONFIG_PATH = path.join(os.homedir(), '.codex', 'config.toml');

/** Provider registry model adapter for Codex predefined models and active config. */
export class CodexProviderModels implements IProviderModels {
  constructor(
    private readonly cachePath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json'),
    private readonly bundledVersion: string | null = readBundledCodexVersion(),
  ) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    try {
      const cache = JSON.parse(await readFile(this.cachePath, 'utf8'));
      if (!Array.isArray(cache.models) || !cache.models.length) return CODEX_PREDEFINED_MODELS;
      const availableIds = new Set(cache.models.map((raw: unknown) => readOptionalString(readObjectRecord(raw)?.slug)).filter(Boolean));
      if (!availableIds.size) return CODEX_PREDEFINED_MODELS;
      // Outdated cache: the curated catalog is the better source; the CLI refreshes the cache on next launch.
      if (isCacheOlderThanBundledCli(cache.client_version, this.bundledVersion)) return CODEX_PREDEFINED_MODELS;
      // A ChatGPT subscription can expose fewer models than the public API catalog.
      // Keep known legacy choices only when the account cache still contains them.
      const options = new Map(CODEX_PREDEFINED_MODELS.OPTIONS
        .filter((option) => availableIds.has(option.value))
        .map((option) => [option.value, option]));
      for (const raw of cache.models) {
        const model = readObjectRecord(raw);
        const value = readOptionalString(model?.slug);
        if (!value || model?.visibility !== 'list') continue;
        // Refresh labels without replacing curated reasoning settings with unvalidated cache data.
        options.set(value, { ...options.get(value), value, label: readOptionalString(model.display_name) || value });
      }
      if (!options.size) return CODEX_PREDEFINED_MODELS;
      return {
        DEFAULT: options.has(CODEX_PREDEFINED_MODELS.DEFAULT) ? CODEX_PREDEFINED_MODELS.DEFAULT : [...options.keys()][0],
        OPTIONS: [...options.values()],
      };
    } catch {
      return CODEX_PREDEFINED_MODELS;
    }
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    try {
      const raw = await readFile(CODEX_CONFIG_PATH, 'utf8');
      const parsed = readObjectRecord(TOML.parse(raw));
      const model = readOptionalString(parsed?.model);
      if (!model) {
        return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
      }

      return {
        model,
      };
    } catch {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }
  }
}

// src/backends/index.js — Pluggable Universal Backend Discovery Registry.
//
// Discovers usable providers beyond OpenCode so OpenBridge works even when
// OpenCode is not installed:
//   - env        : standard API keys (OpenAI, Anthropic, Gemini, OpenRouter,
//                  NVIDIA, Groq, Mistral, xAI, Together, AI API,
//                  MartLLM) + local Ollama/LM Studio
//   - codex      : ~/.codex/auth.json & config.toml (OpenAI Responses protocol)
//   - gemini     : ~/.gemini/settings.json & API key (Gemini native protocol)
//   - claude-cli : optional MCP-intercepted `claude -p` subprocess backend

import { existsSync, readFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { invokeClaudeCliBackend } from './claude-cli.js';
import { findClaudeExecutable } from '../runner.js';
import { findExecutable } from '../clients/index.js';
import { invokePrintBackend } from './print-cli.js';
import { createLimiter } from './subprocess.js';

// Per provider, so a slow account can't starve the others.
const MAX_CLI_PROCESSES = 4;

// Conversation sizes that fit each CLI, with room left for its own prompt.
// Clients don't know these models and would otherwise assume up to 1M tokens.
const CONTEXT_TOKENS = Object.freeze({ 'claude-cli': 900_000, codex: 230_000, agy: 180_000 });
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Effort levels per Codex model, from the catalog Codex keeps on disk. */
function readCodexEfforts(env, homedir) {
  const home = String(env.CODEX_HOME || '').trim() || join(homedir, '.codex');
  const efforts = new Map();
  const { models } = safeReadJson(join(home, 'models_cache.json')) || {};
  for (const m of Array.isArray(models) ? models : []) {
    const levels = (Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : []).map(l => l?.effort || l);
    if (m?.slug && levels.length) efforts.set(m.slug, levels);
  }
  return efforts;
}

const ENV_PROVIDER_SPECS = Object.freeze([
  {
    id: 'openai',
    label: 'OpenAI',
    envVars: ['OPENAI_API_KEY'],
    baseUrl: 'https://api.openai.com/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    envVars: ['ANTHROPIC_API_KEY'],
    baseUrl: 'https://api.anthropic.com/v1',
    compat: 'anthropic',
    authScheme: 'x-api-key',
    defaultModels: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    compat: 'gemini',
    authScheme: 'x-goog-api-key',
    defaultModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    envVars: ['OPENROUTER_API_KEY'],
    baseUrl: 'https://openrouter.ai/api/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet'],
  },
  {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    envVars: ['NVIDIA_API_KEY'],
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['meta/llama-3.3-70b-instruct'],
  },
  {
    id: 'groq',
    label: 'Groq',
    envVars: ['GROQ_API_KEY'],
    baseUrl: 'https://api.groq.com/openai/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['llama-3.3-70b-versatile'],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    envVars: ['MISTRAL_API_KEY'],
    baseUrl: 'https://api.mistral.ai/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['mistral-large-latest'],
  },
  {
    id: 'xai',
    label: 'xAI',
    envVars: ['XAI_API_KEY'],
    baseUrl: 'https://api.x.ai/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['grok-3-mini'],
  },
  {
    id: 'together',
    label: 'Together AI',
    envVars: ['TOGETHER_API_KEY'],
    baseUrl: 'https://api.together.xyz/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
  },
  {
    id: 'aiapi-network',
    label: 'AI API (aiapi.network)',
    envVars: ['AIAPI_NETWORK_API_KEY'],
    baseUrl: 'https://api.aiapi.network/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['glm-5.3-flash', 'gpt-6.1-terra'],
  },
  {
    id: 'martllm',
    label: 'MartLLM',
    envVars: ['MARTLLM_API_KEY'],
    baseUrl: 'https://api.martllm.com/v1',
    compat: 'openai',
    authScheme: 'bearer',
    defaultModels: ['z-ai/glm-5.3', 'deepseek/deepseek-v4-flash'],
  },
]);

function safeReadJson(path) {
  try {
    if (!existsSync(path)) return null;
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function makeModelEntry(provider, modelId, { name = null, source = 'universal' } = {}) {
  const context = CONTEXT_TOKENS[source];
  return {
    provider,
    modelId,
    id: `${provider}/${modelId}`,
    name: name || modelId,
    free: false,
    tools: true,
    source,
    ...(context ? { context } : {}),
  };
}

/** Backend adapter: standard env API keys + optional local Ollama / LM Studio. */
export const envBackendAdapter = {
  id: 'env',
  label: 'Environment API Keys & Local Servers',
  discover({ env = process.env } = {}) {
    const providers = new Map();
    const models = [];
    const notes = [];

    for (const spec of ENV_PROVIDER_SPECS) {
      let token = '';
      let tokenSource = '';
      for (const varName of spec.envVars) {
        const val = String(env[varName] || '').trim();
        if (val) {
          token = val;
          tokenSource = `env:${varName}`;
          break;
        }
      }
      if (!token) continue;
      providers.set(spec.id, {
        baseUrl: spec.baseUrl,
        token,
        authScheme: spec.authScheme,
        compat: spec.compat,
        nativeAnthropic: spec.compat === 'anthropic',
        label: spec.label,
        tokenSource,
        source: 'env',
      });
      for (const m of spec.defaultModels) {
        models.push(makeModelEntry(spec.id, m, { source: 'env' }));
      }
    }

    const ollamaHost = String(env.OLLAMA_HOST || env.OPENBRIDGE_OLLAMA_URL || '').trim();
    if (ollamaHost) {
      const base = ollamaHost.replace(/\/+$/, '');
      const baseUrl = base.endsWith('/v1') ? base : `${base}/v1`;
      providers.set('ollama', {
        baseUrl,
        token: 'ollama',
        authScheme: 'bearer',
        compat: 'openai',
        nativeAnthropic: false,
        label: 'Ollama (local)',
        tokenSource: env.OLLAMA_HOST ? 'env:OLLAMA_HOST' : 'env:OPENBRIDGE_OLLAMA_URL',
        source: 'env',
      });
      models.push(makeModelEntry('ollama', 'llama3.2', { source: 'env' }));
    }

    const lmStudioUrl = String(env.OPENBRIDGE_LMSTUDIO_URL || '').trim();
    if (lmStudioUrl) {
      const base = lmStudioUrl.replace(/\/+$/, '');
      const baseUrl = base.endsWith('/v1') ? base : `${base}/v1`;
      providers.set('lmstudio', {
        baseUrl,
        token: 'lm-studio',
        authScheme: 'bearer',
        compat: 'openai',
        nativeAnthropic: false,
        label: 'LM Studio (local)',
        tokenSource: 'env:OPENBRIDGE_LMSTUDIO_URL',
        source: 'env',
      });
      models.push(makeModelEntry('lmstudio', 'local-model', { source: 'env' }));
    }

    return { providers, models, notes };
  },
};

function discoverPrintClient(id, env, homedir = osHomedir()) {
  // Client launchers may override CODEX_HOME or the Gemini base URL later.
  env = { ...env };
  const providers = new Map();
  const models = [];
  const notes = [];
  const binary = findExecutable(id, { env, envVar: id.toUpperCase() + '_PATH' });
  if (!binary) {
    notes.push(id + ' executable missing from PATH');
  } else {
    const limiter = createLimiter(MAX_CLI_PROCESSES);
    const learned = id === 'codex' ? readCodexEfforts(env, homedir) : new Map();
    const effortLevels = id === 'codex' ? CODEX_EFFORTS : null;
    providers.set(id, {
      contextTokens: CONTEXT_TOKENS[id],
      baseUrl: 'subprocess://' + id, token: 'local', compat: 'openai-responses',
      source: id, label: id + ' CLI', nativeAnthropic: false,
      invoke: opts => limiter.run(() => invokePrintBackend({ ...opts, binary, id, env, learned, effortLevels }), opts.signal),
    });
    models.push(makeModelEntry(id, 'default', { source: id }));
  }
  return { providers, models, notes };
}

export const agyBackendAdapter = {
  id: 'agy',
  discover: ({ explicit, env = process.env }) => explicit
    ? discoverPrintClient('agy', env)
    : { providers: new Map(), models: [], notes: [] },
};

/** Keep ChatGPT session credentials inside Codex, even with a custom base_url. */
export const codexBackendAdapter = {
  id: 'codex',
  label: 'Codex CLI Credentials',
  discover({ env = process.env, homedir = osHomedir() } = {}) {
    const providers = new Map();
    const models = [];
    const notes = [];
    const codexHome = String(env.CODEX_HOME || '').trim() || join(homedir, '.codex');
    const auth = safeReadJson(join(codexHome, 'auth.json'));
    const token = String(auth?.OPENAI_API_KEY || '').trim();
    if (!token && (auth?.tokens?.access_token || auth?.access_token || auth?.auth_mode === 'chatgpt')) {
      return discoverPrintClient('codex', env, homedir);
    }
    if (!token) return { providers, models, notes };

    let baseUrl = 'https://api.openai.com/v1';
    const configTomlPath = join(codexHome, 'config.toml');
    if (existsSync(configTomlPath)) {
      try {
        const toml = readFileSync(configTomlPath, 'utf8');
        const m = toml.match(/^\s*base_url\s*=\s*"([^"]+)"/m);
        if (m && m[1]) baseUrl = m[1].replace(/\/+$/, '');
      } catch {
        /* ignore unreadable config */
      }
    }

    providers.set('codex', {
      baseUrl,
      token,
      authScheme: 'bearer',
      compat: 'openai-responses',
      nativeAnthropic: false,
      label: 'Codex (Responses API)',
      tokenSource: join(codexHome, 'auth.json'),
      source: 'codex',
    });
    for (const modelId of ['gpt-5', 'o3', 'gpt-4o']) {
      models.push(makeModelEntry('codex', modelId, { source: 'codex' }));
    }
    return { providers, models, notes };
  },
};

/** Backend adapter: Gemini CLI local config/credentials (~/.gemini/settings.json). */
export const geminiBackendAdapter = {
  id: 'gemini',
  label: 'Gemini CLI Credentials',
  discover({ env = process.env, homedir = osHomedir() } = {}) {
    const providers = new Map();
    const models = [];
    const notes = [];
    const geminiHome = String(env.GEMINI_HOME || '').trim() || join(homedir, '.gemini');
    const settings = safeReadJson(join(geminiHome, 'settings.json'));
    const token = String(
      env.GEMINI_API_KEY || env.GOOGLE_API_KEY || settings?.apiKey || '',
    ).trim();
    if (!token) return { providers, models, notes };

    providers.set('gemini', {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      token,
      authScheme: 'x-goog-api-key',
      compat: 'gemini',
      nativeAnthropic: false,
      label: 'Google Gemini (native)',
      tokenSource: env.GEMINI_API_KEY ? 'env:GEMINI_API_KEY' : env.GOOGLE_API_KEY ? 'env:GOOGLE_API_KEY' : join(geminiHome, 'settings.json'),
      source: 'gemini',
    });
    for (const modelId of ['gemini-2.5-pro', 'gemini-2.5-flash']) {
      models.push(makeModelEntry('gemini', modelId, { source: 'gemini' }));
    }
    return { providers, models, notes };
  },
};

/** Backend adapter: Claude Code CLI (`claude -p`) with MCP tool interception. */
export const claudeCliBackendAdapter = {
  id: 'claude-cli',
  label: 'Claude Code CLI (MCP-intercepted subprocess)',
  discover({ env = process.env, explicit = false, spawnImpl = undefined } = {}) {
    const providers = new Map();
    const models = [];
    const notes = [];
    const enabled = explicit || env.OPENBRIDGE_CLAUDE_BACKEND === '1';
    if (!enabled) return { providers, models, notes };

    const execPath = findClaudeExecutable({ env });
    if (!execPath) {
      notes.push('claude-cli backend skipped: claude executable not found on PATH');
      return { providers, models, notes };
    }

    // Client launchers may override the Anthropic variables later.
    env = { ...env };
    const limiter = createLimiter(MAX_CLI_PROCESSES);
    providers.set('claude-cli', {
      contextTokens: CONTEXT_TOKENS['claude-cli'],
      baseUrl: 'subprocess://claude-cli',
      token: 'local',
      authScheme: 'bearer',
      compat: 'anthropic',
      nativeAnthropic: false,
      label: 'Claude Code CLI (subprocess)',
      tokenSource: execPath,
      source: 'claude-cli',
      invoke: (opts) =>
        limiter.run(() => invokeClaudeCliBackend({
          ...opts,
          execPath,
          env,
          ...(spawnImpl ? { spawnImpl } : {}),
        }), opts.signal),
    });
    for (const modelId of ['sonnet', 'opus', 'haiku']) {
      models.push(makeModelEntry('claude-cli', modelId, { name: `Claude CLI (${modelId})`, source: 'claude-cli' }));
    }
    return { providers, models, notes };
  },
};

export const BUILTIN_BACKENDS = Object.freeze([
  agyBackendAdapter,
  envBackendAdapter,
  codexBackendAdapter,
  geminiBackendAdapter,
  claudeCliBackendAdapter,
]);

/**
 * Discover and merge providers/models from OpenCode (optional) and all
 * pluggable universal backends without clobbering existing OpenCode entries.
 */
export function discoverUniversalBackends({
  env = process.env,
  homedir = osHomedir(),
  sources = null,
  opencodeRegistry = null,
  opencodeModels = null,
  adapters = BUILTIN_BACKENDS,
} = {}) {
  const providers = new Map();
  const models = [];
  const notes = [];
  const seenModels = new Set();

  const addModel = (m) => {
    if (!m || !m.provider || !m.modelId) return;
    const key = `${m.provider}/${m.modelId}`;
    if (seenModels.has(key)) return;
    seenModels.add(key);
    models.push(m);
  };

  if (opencodeRegistry) {
    for (const [id, cfg] of opencodeRegistry.entries()) {
      providers.set(id, cfg);
    }
  }
  if (Array.isArray(opencodeModels)) {
    for (const m of opencodeModels) addModel(m);
  }

  const filterSet = Array.isArray(sources) && sources.length
    ? new Set(sources.map((s) => String(s).trim().toLowerCase()).filter(Boolean))
    : null;

  for (const adapter of adapters) {
    if (filterSet && !filterSet.has(adapter.id)) continue;
    const res = adapter.discover({
      env,
      homedir,
      explicit: Boolean(filterSet && filterSet.has(adapter.id)),
    });
    if (!res) continue;
    if (Array.isArray(res.notes)) notes.push(...res.notes);
    for (const [id, cfg] of res.providers?.entries?.() || []) {
      if (!providers.has(id)) providers.set(id, cfg);
    }
    for (const m of res.models || []) {
      if (providers.has(m.provider)) addModel(m);
    }
  }

  return { providers, models, notes };
}

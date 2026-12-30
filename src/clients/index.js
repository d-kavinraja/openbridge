// src/clients/index.js — Pluggable Client Harness Adapter Registry.
//
// Uniform interface for launching any coding harness (Codex CLI, Gemini CLI,
// OpenCode CLI, Aider, or headless `serve` mode for IDE harnesses like Cursor,
// Cline, Roo, and Continue) against OpenBridge's local universal gateway.
// Claude Code continues to use src/runner.js directly for 100% compatibility.

import { statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { buildClaudeEnv } from '../runner.js';
import { spawnSafe, spawnSyncSafe } from '../spawn.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Locate a binary on PATH (or via an explicit env var override). */
export function findExecutable(binaryName, { envVar = null, env = process.env, platform = process.platform } = {}) {
  if (envVar && env[envVar]) {
    try {
      if (statSync(env[envVar]).isFile()) return env[envVar];
    } catch {
      /* fall through to PATH scan */
    }
  }
  // A Windows process.env is case-insensitive, a spread copy is not.
  const pathStr = env.PATH || (platform === 'win32' ? env.Path : '') || '';
  const exts = platform === 'win32'
    ? ['', ...(env.PATHEXT || env.PathExt || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase())]
    : [''];
  const seen = new Set();
  for (const dir of pathStr.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${binaryName}${ext}`);
      const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

/** Merge OpenBridge as a custom OpenAI-compatible provider into OPENCODE_CONFIG_CONTENT. */
export function buildOpencodeConfigContent({ existing = '', baseUrl, models = [], model = null, contextTokens = null } = {}) {
  let parsed = {};
  if (typeof existing === 'string' && existing.trim()) {
    try {
      const obj = JSON.parse(existing);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
    } catch {
      parsed = {};
    }
  }
  // Without these OpenCode guesses the window and only offers low to high.
  const describe = (name, context) => ({
    name,
    reasoning: true,
    ...(context ? { limit: { context, output: 32000 } } : {}),
    variants: Object.fromEntries(EFFORTS.map(level => [level, { reasoningEffort: level }])),
  });
  const modelMap = {};
  for (const m of models) {
    const id = `${m.provider}/${m.modelId}`;
    modelMap[id] = describe(m.name || id, m.context);
  }
  // The selected model may be one the catalog doesn't list.
  if (model && !modelMap[model]) modelMap[model] = describe(model, contextTokens);
  const prevProviders = parsed.provider && typeof parsed.provider === 'object' ? parsed.provider : {};
  return JSON.stringify({
    ...parsed,
    ...(model ? { model: `openbridge/${model}` } : {}),
    provider: {
      ...prevProviders,
      openbridge: {
        npm: '@ai-sdk/openai-compatible',
        name: 'OpenBridge',
        options: {
          baseURL: baseUrl,
          apiKey: '{env:OPENAI_API_KEY}',
        },
        models: modelMap,
      },
    },
  });
}

/**
 * Codex model catalog entries for models served by the claude-cli backend.
 * Without a catalog Codex treats these models as unknown GPT-era defaults:
 * they vanish from /model, apply_patch is missing, and tool output is cut
 * far below the model's real limits (#242). Other providers are excluded:
 * their per-model Codex semantics are unknown, and the scalar
 * model_context_window fallback still applies to them.
 */
export function buildCodexModelCatalog(models = [], { model = null, contextTokens = null } = {}) {
  const entries = [];
  const seen = new Set();
  const describe = (slug, name, context) => {
    entries.push({
      slug,
      display_name: name || slug,
      description: `${name || slug} via OpenBridge (claude-cli backend)`,
      ...(context ? { context_window: context, max_context_window: context } : {}),
      default_reasoning_level: 'medium',
      supported_reasoning_levels: EFFORTS.map((effort) => ({ effort, description: `${effort[0].toUpperCase()}${effort.slice(1)} reasoning effort` })),
      supports_parallel_tool_calls: true,
      // The reporter's trial found `true` makes other tools disappear.
      supports_search_tool: false,
      input_modalities: ['text'],
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'tokens', limit: 10000 },
      visibility: 'list',
      supported_in_api: true,
    });
    seen.add(slug);
  };
  for (const m of models || []) {
    if (!m || m.provider !== 'claude-cli' || !m.modelId) continue;
    const slug = `${m.provider}/${m.modelId}`;
    if (!seen.has(slug)) describe(slug, m.name, m.context || contextTokens);
  }
  // The selected model may be one the discovered catalog doesn't list.
  if (model && model.startsWith('claude-cli/') && !seen.has(model)) describe(model, model, contextTokens);
  return { models: entries };
}

function hasFlag(args, names) {
  for (const a of args || []) {
    if (a === '--') break;
    if (typeof a !== 'string') continue;
    for (const n of names) {
      if (a === n || a.startsWith(`${n}=`)) return true;
      // Glued short form (-mvalue), accepted by commander-style CLIs.
      // Scoped to the actual short flags we guard (-m) to avoid false positives
      // like a hypothetical "-max-tokens" matching "-m".
      if (n === '-m' && a.startsWith('-m') && a.length > 2) return true;
    }
  }
  return false;
}

// OpenCode v2 global flags that may precede the subcommand (opencode --help).
// Value-taking globals consume their next token; unknown flags stop the scan
// so unusual shapes fall back to today's conservative behavior.
const OPENCODE_GLOBAL_BOOLS = new Set(['--print-logs', '--wizard', '--standalone']);
const OPENCODE_GLOBAL_TERMINALS = new Set(['--help', '-h', '--version', '-v']);
const OPENCODE_GLOBAL_VALUES = new Set(['--log-level', '--completions', '--server']);

function findOpenCodeSubcommand(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (typeof a !== 'string') return null;
    if (a === '--') return null;
    if (!a.startsWith('-')) return { index: i, name: a };
    const base = a.split('=', 1)[0];
    if (OPENCODE_GLOBAL_TERMINALS.has(a) || OPENCODE_GLOBAL_TERMINALS.has(base)) return null;
    if (OPENCODE_GLOBAL_BOOLS.has(a) || OPENCODE_GLOBAL_BOOLS.has(base)) continue;
    if (OPENCODE_GLOBAL_VALUES.has(base)) {
      // --flag value (separate) consumes next token; --flag=value is self-contained.
      if (!a.includes('=')) i++;
      continue;
    }
    return null; // unknown leading flag: stop scanning (conservative)
  }
  return null;
}

/** Read a CLI's major version, or null when it can't be determined. */
export function detectMajorVersion(execPath, { env = process.env, spawnSyncImpl = spawnSyncSafe } = {}) {
  const res = spawnSyncImpl(execPath, ['--version'], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
  const match = /(\d+)\.\d+/.exec(String(res?.stdout || ''));
  return match ? Number(match[1]) : null;
}

/** Generic child-process runner that guarantees proxy teardown on exit. */
export async function runClientHarness({
  execPath,
  args = [],
  env = process.env,
  proxyClose = null,
  platform = process.platform,
  spawnImpl = spawnSafe,
} = {}) {
  let code = 1;
  try {
    code = await new Promise((resolve) => {
      const child = spawnImpl(execPath, args, { env, stdio: 'inherit' }, { platform, env });
      const forward = (sig) => {
        try { child.kill(sig); } catch { /* ignore */ }
      };
      const onInt = () => forward('SIGINT');
      const onTerm = () => forward('SIGTERM');
      process.on('SIGINT', onInt);
      process.on('SIGTERM', onTerm);
      const cleanup = () => {
        process.removeListener('SIGINT', onInt);
        process.removeListener('SIGTERM', onTerm);
      };
      child.on('error', () => {
        cleanup();
        resolve(1);
      });
      child.on('close', (exitCode) => {
        cleanup();
        resolve(typeof exitCode === 'number' ? exitCode : 1);
      });
    });
  } finally {
    if (typeof proxyClose === 'function') {
      try { await proxyClose(); } catch { /* best effort */ }
    }
  }
  return code;
}

export const CLIENT_ADAPTERS = Object.freeze({
  agy: {
    id: 'agy',
    aliases: ['antigravity'],
    protocol: 'gemini',
    findExecutable: opts => findExecutable('agy', { envVar: 'AGY_PATH', ...opts }),
    notFoundHint: 'Antigravity CLI (agy) not found on PATH.',
    buildEnv: ({ env = process.env, port, token }) => ({
      ...env,
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
      GEMINI_API_KEY: token,
    }),
    // AGY validates model IDs locally. Let it use its native model label and
    // resolve that label to the selected route at the gateway.
    buildArgs: ({ args = [] }) => ['--settings', JSON.stringify({ modelProvider: 'gemini' }), ...args],
  },
  claude: {
    id: 'claude',
    aliases: ['claude-code'],
    protocol: 'anthropic',
    findExecutable: opts => findExecutable('claude', { envVar: 'CLAUDE_PATH', ...opts }),
    notFoundHint: 'Claude Code not found on PATH.',
    buildEnv: ({ env = process.env, port, token, model, contextTokens = null }) => {
      const e = buildClaudeEnv({ env, port, token, model, contextTokens });
      // For model names Claude Code recognizes (agy/claude-...), it ignores the
      // window above and only honors this one. A smaller user value still wins.
      if (contextTokens) {
        const own = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
        e.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(own > 0 ? Math.min(own, contextTokens) : contextTokens);
      }
      return e;
    },
    buildArgs: ({ args, model }) => hasFlag(args, ['--model']) ? args : ['--model', model, ...args],
  },
  codex: {
    id: 'codex',
    aliases: ['codex', 'codex-cli'],
    protocol: 'openai-responses',
    binaryName: 'codex',
    envPathVar: 'CODEX_PATH',
    findExecutable: (opts) => findExecutable('codex', { envVar: 'CODEX_PATH', ...opts }),
    notFoundHint: 'Codex CLI not found on PATH. Install with `npm i -g @openai/codex` or set CODEX_PATH.',
    buildEnv: ({ env = process.env, port, token }) => ({
      ...env,
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: token,
    }),
    buildArgs: ({ args = [], model = null, explicitModel = false, port, contextTokens = null, models = null, modelCatalogPath = null }) => {
      const userCatalog = (args || []).some((a) => typeof a === 'string' && a.includes('model_catalog_json='));
      const catalog = port && modelCatalogPath && !userCatalog
        && buildCodexModelCatalog(models || [], { model, contextTokens }).models.length
        ? ['-c', `model_catalog_json="${String(modelCatalogPath).replace(/\\/g, '/').replace(/"/g, '\\"')}"`]
        : [];
      const config = port ? [
        '-c', 'model_provider="openbridge"',
        '-c', 'model_providers.openbridge.name="OpenBridge"',
        '-c', `model_providers.openbridge.base_url="http://127.0.0.1:${port}/v1"`,
        '-c', 'model_providers.openbridge.env_key="OPENAI_API_KEY"',
        '-c', 'model_providers.openbridge.wire_api="responses"',
        ...catalog,
        ...(contextTokens ? ['-c', `model_context_window=${contextTokens}`] : []),
        // ChatGPT connectors add hundreds of tool schemas (600 KB on a real
        // account) to every request. `--enable apps` brings them back.
        ...(/(^|,)--enable[=,]apps(,|$)/.test(args.join(',')) ? [] : ['--disable', 'apps']),
      ] : [];
      if ((port || explicitModel) && model && !hasFlag(args, ['-m', '--model'])) {
        return [...config, '-m', model, ...args];
      }
      return [...config, ...args];
    },
  },
  gemini: {
    id: 'gemini',
    aliases: ['gemini', 'gemini-cli'],
    protocol: 'gemini',
    binaryName: 'gemini',
    envPathVar: 'GEMINI_PATH',
    findExecutable: (opts) => findExecutable('gemini', { envVar: 'GEMINI_PATH', ...opts }),
    notFoundHint: 'Gemini CLI not found on PATH. Install with `npm i -g @google/gemini-cli` or set GEMINI_PATH.',
    buildEnv: ({ env = process.env, port, token }) => ({
      ...env,
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
      GEMINI_API_KEY: token,
    }),
    buildArgs: ({ args = [], model = null, explicitModel = false }) => {
      if (explicitModel && model && !hasFlag(args, ['-m', '--model'])) {
        return ['-m', model, ...args];
      }
      return [...args];
    },
  },
  opencode: {
    id: 'opencode',
    aliases: ['opencode'],
    protocol: 'openai-chat',
    binaryName: 'opencode',
    envPathVar: 'OPENCODE_PATH',
    findExecutable: (opts) => findExecutable('opencode', { envVar: 'OPENCODE_PATH', ...opts }),
    notFoundHint: 'OpenCode CLI not found on PATH. Install with `npm i -g opencode-ai` or set OPENCODE_PATH.',
    buildEnv: ({ env = process.env, port, token, models = [], model = null, contextTokens = null }) => ({
      ...env,
      OPENAI_API_KEY: token,
      OPENCODE_CONFIG_CONTENT: buildOpencodeConfigContent({
        existing: env.OPENCODE_CONFIG_CONTENT || '',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        models,
        model,
        contextTokens,
      }),
    }),
    detectVersion: detectMajorVersion,
    // v2's TUI has no --model, so TUI launches rely on the config above.
    // `opencode run` does accept `-m`, which is needed to override the model
    // stored on a continued session (e.g. `opencode run --continue`).
    // v2 also attaches to a shared background server by default; that server
    // never sees this session's config, so ask for a private one.
    buildArgs: ({ args = [], model = null, explicitModel = false, majorVersion = null }) => {
      const sub = findOpenCodeSubcommand(args);
      const run = sub?.name === 'run';
      const tui = !sub || /[\\/.]/.test(sub.name); // no subcommand, or a path → TUI
      const standalone = majorVersion >= 2 && (run || tui) && !hasFlag(args, ['--standalone', '--server']);
      const runModel = run && explicitModel && model && !hasFlag(args, ['-m', '--model']);
      if (run) {
        const extra = [
          ...(standalone ? ['--standalone'] : []),
          ...(runModel ? ['-m', `openbridge/${model}`] : []),
        ];
        // Preserve any global flags the user placed before `run`.
        return extra.length ? [...args.slice(0, sub.index), 'run', ...extra, ...args.slice(sub.index + 1)] : [...args];
      }
      return standalone ? ['--standalone', ...args] : [...args];
    },
  },
  aider: {
    id: 'aider',
    aliases: ['aider'],
    protocol: 'openai-chat',
    binaryName: 'aider',
    envPathVar: 'AIDER_PATH',
    findExecutable: (opts) => findExecutable('aider', { envVar: 'AIDER_PATH', ...opts }),
    notFoundHint: 'Aider CLI not found on PATH. Install with `pip install aider-chat` or set AIDER_PATH.',
    buildEnv: ({ env = process.env, port, token }) => ({
      ...env,
      OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: token,
    }),
    buildArgs: ({ args = [], model = null, explicitModel = false }) => {
      if (explicitModel && model && !hasFlag(args, ['--model'])) {
        return ['--model', `openai/${model}`, ...args];
      }
      return [...args];
    },
  },
});

/** Resolve a client adapter by command name or alias. Returns null if unknown. */
export function resolveClientAdapter(name) {
  const key = String(name || '').trim().toLowerCase();
  for (const adapter of Object.values(CLIENT_ADAPTERS)) {
    if (adapter.id === key || adapter.aliases.includes(key)) return adapter;
  }
  return null;
}

/** Return the list of supported non-Claude client harness ids. */
export const SUPPORTED_CLIENT_HARNESSES = Object.freeze(Object.keys(CLIENT_ADAPTERS));

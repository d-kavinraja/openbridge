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

function hasFlag(args, names) {
  return (args || []).some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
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
    buildArgs: ({ args = [], model = null, explicitModel = false, port, contextTokens = null }) => {
      const config = port ? [
        '-c', 'model_provider="openbridge"',
        '-c', 'model_providers.openbridge.name="OpenBridge"',
        '-c', `model_providers.openbridge.base_url="http://127.0.0.1:${port}/v1"`,
        '-c', 'model_providers.openbridge.env_key="OPENAI_API_KEY"',
        '-c', 'model_providers.openbridge.wire_api="responses"',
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
    // The model comes from the config above, because v2's TUI has no --model.
    // v2 also attaches to a shared background server by default. That server
    // never sees this session's config, so ask for a private one.
    buildArgs: ({ args = [], majorVersion = null }) => {
      const run = args[0] === 'run';
      const tui = !args.length || args[0].startsWith('-') || /[\\/.]/.test(args[0]);
      if (!(majorVersion >= 2) || !(run || tui) || hasFlag(args, ['--standalone', '--server'])) return [...args];
      return run ? ['run', '--standalone', ...args.slice(1)] : ['--standalone', ...args];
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

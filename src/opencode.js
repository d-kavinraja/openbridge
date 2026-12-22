// src/opencode.js — local OpenCode discovery & auth reader.
//
// Zero-dependency. Every reader is defensive: malformed config files are
// recorded for diagnostics instead of crashing. All functions accept injected
// { homedir, env, platform } so tests can point discovery at mock files.

import { randomUUID } from 'node:crypto';
import { withFileLockAsync, withFileLockSync } from './file-lock.js';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  chmod as chmodAsync,
  mkdir as mkdirAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { resolveExecutablePath, spawnSafe, spawnSyncSafe } from './spawn.js';
import { SERVE_BRIDGE_AGENT, SERVE_BRIDGE_SERVER_NAME, mergeServeBridgeConfigContent } from './serve-tool-bridge.js';
import { VERSION as PACKAGE_VERSION } from './version.js';
import { extractContextTokens, extractOutputTokens, hasOverrideConflict } from './context.js';
export { createModelContextResolver, resolveModelContextInfoFromModels } from './context-resolver.js';

export const VERSION = PACKAGE_VERSION;
export { spawnSafe, spawnSyncSafe } from './spawn.js';

export const ZEN_BASE_URL = 'https://opencode.ai/inference/openai/v1';

/**
 * OpenCode Go gateway (OpenAI-compatible). OpenCode Console shares workspace
 * API keys between Zen and Go, so a Go session can reuse the "opencode" key.
 */
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';

/**
 * Preferred providers for the initial model when opencode.json has no
 * "model": subscription/paid providers first, the free Zen fallback last
 * (its key may be expired or its free tier may reject bridged traffic).
 */
export const PROVIDER_PRIORITY = ['opencode-go', 'nvidia', 'google', 'openrouter', 'anthropic', 'openai'];

/** Timeout (ms) for the one optional network call (live Zen /models probe). */
export const MODELS_FETCH_TIMEOUT_MS = 1500;

/** Curated Zen free coding models, used only when nothing can be discovered. */
export const CURATED_ZEN_FREE_MODELS = [
  'big-pickle',
  'mimo-v2.6-flash-free',
  'deepseek-v4.1-flash-free',
  'glm-5.3-flash-free',
  'minimax-m3.1-flash-free',
  'beam-free',
  'nemotron-3.5-lightning-free',
  'jev-1.13-free',
  'longcat-2.5-preview-free',
  'cat-jam-free',
];

/** Preference order for automatic default-model selection (free, tool-capable). */
const FREE_MODEL_PREFERENCE = [
  'big-pickle',
  'deepseek-v4.1-flash-free',
  'glm-5.3-flash-free',
  'minimax-m3.1-flash-free',
  'mimo-v2.6-flash-free',
  'beam-free',
  'nemotron-3.5-lightning-free',
  'jev-1.13-free',
  'longcat-2.5-preview-free',
  'cat-jam-free',
];

/**
 * Built-in directory for providers whose base URL / protocol is not in
 * OpenCode's models cache. `compat` is the wire protocol OpenBridge can speak:
 * 'openai' (chat-completions translation) or 'anthropic' (native passthrough).
 */
export const PROVIDER_DIRECTORY = {
  opencode: { baseUrl: ZEN_BASE_URL, compat: 'openai' },
  'opencode-go': { baseUrl: OPENCODE_GO_BASE_URL, compat: 'openai' },
  openai: { baseUrl: 'https://api.openai.com/v1', compat: 'openai' },
  google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', compat: 'openai' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', compat: 'openai' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', compat: 'openai' },
  xai: { baseUrl: 'https://api.x.ai/v1', compat: 'openai' },
  perplexity: { baseUrl: 'https://api.perplexity.ai', compat: 'openai' },
  together: { baseUrl: 'https://api.together.xyz/v1', compat: 'openai' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', compat: 'anthropic' },
};

/**
 * True when a model entry is a text/chat model. Image-generation, audio/TTS,
 * transcription and embedding models (output modalities without "text") are
 * excluded from default selection and --list.
 */
export function isChatModel(m) {
  const modalities = m?.modalities;
  if (!modalities || typeof modalities !== 'object') return true;
  const out = modalities.output;
  if (Array.isArray(out) && out.length && !out.includes('text')) return false;
  return true;
}

export class OpenBridgeError extends Error {
  constructor(message, { hint, code, ...extra } = {}) {
    super(message);
    this.name = 'OpenBridgeError';
    this.hint = hint;
    this.code = code;
    // Structured upstream detail (e.g. a serve run's outcome / error status)
    // travels with the error so the proxy can attribute the failure exactly.
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) this[key] = value;
    }
  }
}

/** User-Agent sent to upstreams (OPENBRIDGE_USER_AGENT overrides). */
export function userAgent(env = process.env) {
  return firstEnv(env, ['OPENBRIDGE_USER_AGENT']) || `openbridge/${VERSION}`;
}

// ---------------------------------------------------------------------------
// Path candidates (macOS / Linux / Windows, XDG-aware)
// ---------------------------------------------------------------------------

function firstEnv(env, names) {
  for (const n of names) {
    const v = env[n];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Like firstEnv, but a relative value is resolved against the given home
 * directory rather than the process cwd, so the result is the same no matter
 * where openbridge is launched from.
 */
function absoluteEnv(env, names, homedir) {
  const v = firstEnv(env, names);
  return v === undefined ? undefined : resolve(homedir, v);
}

/**
 * The user's home directory, shared by doctor, list and launch so they all
 * agree. HOME wins over USERPROFILE (Windows), then the OS-reported home.
 */
export function resolveHomedir(env = process.env) {
  const raw = firstEnv(env, ['HOME', 'USERPROFILE']);
  return raw ? resolve(raw) : osHomedir();
}

/**
 * Base URL for a provider whose endpoint can be overridden from the
 * environment, or null when the provider has no such override. This is the
 * single resolution chain shared by discovery (`providerConnection`) and
 * chat routing (`resolveProviderUpstream`), so the two can never disagree:
 * for `opencode-go`, `OPENCODE_GO_BASE_URL` wins over the built-in Go
 * gateway, and neither the models cache nor `OPENBRIDGE_UPSTREAM_URL`
 * applies to it.
 */
function envBaseUrlFor(pid, env) {
  if (pid === 'opencode-go') {
    return (firstEnv(env, ['OPENCODE_GO_BASE_URL']) || OPENCODE_GO_BASE_URL).replace(/\/+$/, '');
  }
  return null;
}

/**
 * Candidate OpenCode directories on this machine, in preference order.
 * OpenCode respects XDG_*_HOME; on macOS/Windows it also uses the platform
 * app-data locations, and `~/.opencode` is supported as a legacy fallback.
 */
export function candidateDirs({ env = process.env, homedir = resolveHomedir(env), platform = process.platform } = {}) {
  const config = [];
  const data = [];
  const cache = [];
  const add = (arr, p) => {
    if (p && !arr.includes(p)) arr.push(p);
  };

  const win = platform === 'win32';
  const mac = platform === 'darwin';

  // Explicit env overrides always win. Relative XDG values resolve against the
  // home directory so the result does not depend on the process cwd.
  add(config, absoluteEnv(env, ['XDG_CONFIG_HOME'], homedir));
  add(data, absoluteEnv(env, ['XDG_DATA_HOME'], homedir));
  add(cache, absoluteEnv(env, ['XDG_CACHE_HOME'], homedir));
  add(data, firstEnv(env, ['OPENCODE_HOME'])); // opencode "data root" style override

  const appData = firstEnv(env, win ? ['APPDATA'] : []);
  const localAppData = firstEnv(env, ['LOCALAPPDATA']);
  if (win) {
    add(config, appData);
    add(data, localAppData || appData);
    add(cache, localAppData || appData);
  } else if (mac) {
    add(config, join(homedir, 'Library', 'Application Support'));
    add(data, join(homedir, 'Library', 'Application Support'));
    add(cache, join(homedir, 'Library', 'Caches'));
  }

  // Plain-XDG defaults work on every platform (opencode respects XDG on mac/win too).
  add(config, join(homedir, '.config'));
  add(data, join(homedir, '.local', 'share'));
  add(cache, join(homedir, '.cache'));
  add(data, join(homedir, '.opencode')); // legacy

  return {
    config: config.map((d) => join(d, 'opencode')),
    data: data.map((d) => join(d, 'opencode')),
    cache: cache.map((d) => join(d, 'opencode')),
  };
}

/** Candidate paths for the running OpenCode service descriptor (`service.json`). */
export function opencodeServiceStatePaths({ env = process.env, homedir = resolveHomedir(env), platform = process.platform } = {}) {
  const paths = [];
  const add = (p) => {
    if (p && !paths.includes(p)) paths.push(p);
  };
  add(firstEnv(env, ['OPENCODE_SERVICE_JSON']));
  const stateDir = firstEnv(env, ['OPENCODE_STATE_DIR']);
  if (stateDir) add(join(stateDir, 'service.json'));
  const xdgState = absoluteEnv(env, ['XDG_STATE_HOME'], homedir);
  if (xdgState) add(join(xdgState, 'opencode', 'service.json'));
  if (platform === 'win32') {
    const localAppData = firstEnv(env, ['LOCALAPPDATA']);
    const appData = firstEnv(env, ['APPDATA']);
    if (localAppData) add(join(localAppData, 'opencode', 'service.json'));
    if (appData) add(join(appData, 'opencode', 'service.json'));
  } else if (platform === 'darwin') {
    add(join(homedir, 'Library', 'Application Support', 'opencode', 'service.json'));
  }
  add(join(homedir, '.local', 'state', 'opencode', 'service.json'));
  add(join(homedir, '.opencode', 'service.json'));
  return paths;
}

// ---------------------------------------------------------------------------
// JSON / JSONC readers
// ---------------------------------------------------------------------------

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

// Windows editors often save UTF-8 files with a leading byte-order mark,
// which JSON.parse rejects even though the document itself is valid.
export function stripUtf8Bom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readJsonFile(path) {
  // Windows briefly locks a file while it is being written/replaced, and a
  // reader may catch a partial write; retry a few times before giving up.
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return JSON.parse(stripUtf8Bom(readFileSync(path, 'utf8')));
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'ENOENT') return null;
      if (attempt < 4) {
        sleepSync(5 + attempt * 5);
        continue;
      }
    }
  }
  return null;
}

/** Minimal JSONC stripper that never touches string literals. */
export function stripJsoncComments(text) {
  let out = '';
  let mode = null; // null | "'" | '"' | 'line' | 'block'
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (mode === null) {
      if (c === '"' || c === "'") {
        mode = c;
        out += c;
        i++;
      } else if (c === '/' && n === '/') {
        mode = 'line';
        i += 2;
      } else if (c === '/' && n === '*') {
        mode = 'block';
        i += 2;
      } else {
        out += c;
        i++;
      }
    } else if (mode === 'line') {
      if (c === '\n') {
        mode = null;
        out += '\n';
      }
      i++;
    } else if (mode === 'block') {
      if (c === '*' && n === '/') {
        mode = null;
        out += ' ';
        i += 2;
      } else {
        if (c === '\n') out += '\n';
        i++;
      }
    } else {
      out += c;
      if (c === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (c === mode) mode = null;
      i++;
    }
  }
  return out;
}

function stripJsoncTrailingCommas(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

export function readJsoncFile(path) {
  try {
    const text = stripJsoncTrailingCommas(stripJsoncComments(stripUtf8Bom(readFileSync(path, 'utf8'))));
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function firstExisting(paths) {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Locate the local OpenCode installation: auth.json, opencode.json(.jsonc)
 * and the models.json cache. Never throws; `found` is false when neither an
 * auth file nor a config file exists.
 */
/**
 * Every OpenCode config file that exists, lowest precedence first:
 * global config dirs, then the project's working directory (./opencode.json[c]).
 */
export function findConfigPaths({ homedir = osHomedir(), env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const dirs = candidateDirs({ homedir, env, platform });
  const out = [];
  const push = (p) => {
    if (!p || out.includes(p)) return;
    try {
      if (existsSync(p)) out.push(p);
    } catch {
      /* unreadable path: ignore */
    }
  };
  // candidateDirs().config is ordered highest-precedence first; reverse so
  // lower-precedence global dirs load first and higher-precedence ones override.
  for (const d of [...dirs.config].reverse()) {
    push(join(d, 'opencode.json'));
    push(join(d, 'opencode.jsonc'));
  }
  if (cwd) {
    push(join(cwd, 'opencode.json'));
    push(join(cwd, 'opencode.jsonc'));
  }
  return out;
}

function mergeProviderMap(target, source) {
  for (const [pid, p] of Object.entries(source || {})) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const prev = target[pid] && typeof target[pid] === 'object' ? target[pid] : {};
    const next = { ...prev, ...p };
    for (const key of ['models', 'options']) {
      if (prev[key] && typeof prev[key] === 'object' && p[key] && typeof p[key] === 'object') {
        next[key] = { ...prev[key], ...p[key] };
      }
    }
    target[pid] = next;
  }
  return target;
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Merge `providers` (alias) and `provider` (canonical) with `provider` winning. */
function mergedProviderMap(config) {
  if (!isRecord(config)) return {};
  const out = {};
  if (isRecord(config.providers)) mergeProviderMap(out, config.providers);
  if (isRecord(config.provider)) mergeProviderMap(out, config.provider);
  return out;
}

/**
 * Merge one parsed opencode.json[c] into another using OpenCode's precedence:
 * later files (project > global) win for scalars, provider/providers normalize
 * into provider (provider wins within one config), and disabled_providers accumulate.
 */
export function mergeOpenCodeConfig(target = {}, source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  for (const key of ['model', 'small_model', 'smallModel', 'background_model', 'backgroundModel', 'default_agent']) {
    if (source[key] !== undefined && source[key] !== null) target[key] = source[key];
  }
  if (source.aliases != null) target.aliases = (typeof source.aliases === 'object' && !Array.isArray(source.aliases) && typeof target.aliases === 'object' && !Array.isArray(target.aliases)) ? { ...target.aliases, ...source.aliases } : source.aliases;
  if (Array.isArray(source.disabled_providers)) {
    target.disabled_providers = [...new Set([...(target.disabled_providers || []), ...source.disabled_providers])];
  }
  if (Array.isArray(source.enabled_providers) && source.enabled_providers.length) {
    target.enabled_providers = [...source.enabled_providers];
  }
  if (isRecord(target.providers) || isRecord(source.provider) || isRecord(source.providers)) {
    target.provider = mergeProviderMap(mergedProviderMap(target), mergedProviderMap(source));
    delete target.providers;
  }
  return target;
}

function readJsoncFileResult(path) {
  try {
    const text = stripJsoncTrailingCommas(stripJsoncComments(stripUtf8Bom(readFileSync(path, 'utf8'))));
    const config = JSON.parse(text);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { config: null, error: 'expected a JSON object' };
    }
    return { config, error: null };
  } catch (err) {
    return { config: null, error: err instanceof Error ? err.message : 'invalid JSONC' };
  }
}

/** Load and merge every global + project opencode.json[c]; JSONC comments allowed. */
export function loadOpenCodeConfigs({ homedir, env, platform, cwd } = {}) {
  const paths = findConfigPaths({ homedir, env, platform, cwd });
  const config = {};
  const loadedPaths = [];
  const errors = [];
  for (const path of paths) {
    const result = readJsoncFileResult(path);
    if (!result.config) {
      errors.push({ path, error: result.error });
      continue;
    }
    mergeOpenCodeConfig(config, result.config);
    loadedPaths.push(path);
  }
  return { config, paths, loadedPaths, errors };
}

const defaultLoadSqlite = () => createRequire(import.meta.url)('node:sqlite');

export function inspectOpencodeDbAuth({ homedir = osHomedir(), env = process.env, platform = process.platform, loadSqlite = defaultLoadSqlite } = {}) {
  const dirs = candidateDirs({ homedir, env, platform });
  const dbPath = firstExisting(dirs.data.map((d) => join(d, 'opencode.db')));
  if (!dbPath) return { dbPath: null, status: 'missing', auth: {}, error: null };
  let sqlite;
  try {
    sqlite = loadSqlite();
  } catch (err) {
    const msg = err?.message || String(err || 'node:sqlite unavailable');
    const unavailable = err?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || err?.code === 'MODULE_NOT_FOUND' || /node:sqlite/.test(msg);
    return { dbPath, status: unavailable ? 'sqlite-unavailable' : 'parse-error', auth: {}, error: msg };
  }
  if (!sqlite?.DatabaseSync) return { dbPath, status: 'sqlite-unavailable', auth: {}, error: 'node:sqlite DatabaseSync unavailable' };
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT integration_id, value FROM credential WHERE active = 1 ORDER BY time_updated DESC').all();
    const auth = {};
    let parseErrors = 0;
    for (const row of rows || []) {
      const pid = typeof row.integration_id === 'string' ? row.integration_id : '';
      if (!pid || auth[pid]) continue;
      let entry = row.value;
      if (typeof entry === 'string') {
        try { entry = JSON.parse(entry); } catch { parseErrors += 1; continue; }
      }
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) auth[pid] = entry;
    }
    if (!Object.keys(auth).length && parseErrors > 0) return { dbPath, status: 'parse-error', auth: {}, error: 'invalid credential JSON in opencode.db' };
    return { dbPath, status: Object.keys(auth).length ? 'ok' : 'empty', auth, error: null };
  } catch (err) {
    return { dbPath, status: 'parse-error', auth: {}, error: err?.message || String(err) };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function readOpencodeDbAuth(opts = {}) {
  return inspectOpencodeDbAuth(opts).auth;
}

/**
 * Overlay live-service active credentials onto discovery without mutating the
 * source object. `authSources` records where each provider credential came
 * from (`db`, `service`, or `auth.json`) so legacy inactive keys cannot win.
 */
export function mergeDiscoveryAuth(discovery, extraAuth, source = 'service') {
  const base = discovery && typeof discovery === 'object' ? discovery : {};
  const fileAuth = base.auth && typeof base.auth === 'object' && !Array.isArray(base.auth) ? base.auth : {};
  const extra = extraAuth && typeof extraAuth === 'object' && !Array.isArray(extraAuth) ? extraAuth : {};
  const auth = { ...fileAuth };
  const authSources = { ...(base.authSources && typeof base.authSources === 'object' ? base.authSources : {}) };
  for (const pid of Object.keys(fileAuth)) {
    if (!authSources[pid]) authSources[pid] = 'auth.json';
  }
  for (const [pid, value] of Object.entries(extra)) {
    if (!pid || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    // A service credential without a usable secret must not replace local auth.
    if (!findSecretDeep(value)) continue;
    auth[pid] = value;
    authSources[pid] = source;
  }
  return {
    ...base,
    found: Boolean(base.found || Object.keys(auth).length > 0),
    auth,
    authSources,
  };
}

export function findOpenCode({ homedir, env = process.env, platform = process.platform, cwd = process.cwd(), loadSqlite } = {}) {
  homedir ??= resolveHomedir(env);
  const dirs = candidateDirs({ homedir, env, platform });

  const authPath =
    firstExisting([firstEnv(env, ['OPENCODE_AUTH_JSON']), ...dirs.data.map((d) => join(d, 'auth.json'))]) || null;
  const loadedConfigs = loadOpenCodeConfigs({ homedir, env, platform, cwd });
  const configPaths = loadedConfigs.paths;
  const configPath = configPaths.length ? configPaths[configPaths.length - 1] : null;
  const modelsPath =
    firstExisting([
      firstEnv(env, ['OPENCODE_MODELS_PATH']),
      ...dirs.cache.map((d) => join(d, 'models.json')),
      ...dirs.data.map((d) => join(d, 'models.json')),
    ]) || null;

  const fileAuth = authPath ? readJsonFile(authPath) : null;
  const dbResult = inspectOpencodeDbAuth({ homedir, env, platform, ...(loadSqlite ? { loadSqlite } : {}) });
  const dbAuth = dbResult.auth;
  const auth = { ...(fileAuth && typeof fileAuth === 'object' && !Array.isArray(fileAuth) ? fileAuth : {}) };
  const authSources = {};
  for (const pid of Object.keys(auth)) authSources[pid] = 'auth.json';
  for (const [pid, value] of Object.entries(dbAuth)) {
    auth[pid] = value;
    authSources[pid] = 'db';
  }
  const config = loadedConfigs.config;
  const modelsCache = modelsPath ? readJsonFile(modelsPath) : null;

  return {
    found: Boolean(authPath || configPath || dbResult.dbPath || Object.keys(dbAuth).length),
    authPath,
    dbPath: dbResult.dbPath,
    dbAuthStatus: dbResult.status,
    dbAuthError: dbResult.error,
    configPath,
    configPaths,
    configLoadedPaths: loadedConfigs.loadedPaths,
    configErrors: loadedConfigs.errors,
    modelsPath,
    auth,
    authSources,
    config: config && typeof config === 'object' && !Array.isArray(config) ? config : {},
    modelsCache,
    dirs,
  };
}

// ---------------------------------------------------------------------------
// Credential extraction
// ---------------------------------------------------------------------------

const PLACEHOLDER_SECRETS = new Set(['', 'changeme', 'your-key-here', 'xxx', 'null', 'undefined', 'token']);

/** Pull the first plausible secret out of an auth entry, newest schemas first. */
function pickSecret(entry) {
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['key', 'access', 'access_token', 'apiKey', 'api_key', 'apikey', 'token', 'id_token']) {
    const v = entry[key];
    if (typeof v === 'string') {
      const t = v.trim();
      if (t.length >= 8 && !PLACEHOLDER_SECRETS.has(t.toLowerCase())) return t;
    }
  }
  return null;
}

/** Recursively find a plausible secret in nested auth shapes (legacy tokens.default.access_token). */
function findSecretDeep(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSecretDeep(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const direct = pickSecret(value);
  if (direct) return direct;
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') {
      const found = findSecretDeep(nested, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Extract the OpenCode/Zen bearer credential.
 * Priority: env keys > OPENCODE_AUTH_CONTENT blob > auth.json ("opencode"/"zen"
 * provider first, then anything with a usable secret). Supports current
 * ({type:"api",key} / {type:"oauth",access,...}) and legacy nested
 * ({tokens:{default:{access_token}}}) auth.json shapes.
 */
export function extractZenToken(auth, env = process.env) {
  for (const name of ['OPENBRIDGE_ZEN_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENCODE_API_KEY']) {
    const v = firstEnv(env, [name]);
    if (v) return { token: v, provider: 'opencode', source: 'env:' + name };
  }

  const blob = firstEnv(env, ['OPENCODE_AUTH_CONTENT']);
  if (blob) {
    try {
      const parsed = JSON.parse(blob);
      const fromBlob = extractZenToken(parsed, {});
      if (fromBlob) return { ...fromBlob, source: 'env:OPENCODE_AUTH_CONTENT' };
    } catch {
      /* fall through to disk */
    }
  }

  if (!auth || typeof auth !== 'object') return null;
  const keys = Object.keys(auth);
  const preferred = ['opencode', 'zen', 'opencode-zen', 'opencode-go'];
  const ordered = [
    ...preferred.filter((p) => keys.includes(p)),
    ...keys.filter((k) => !preferred.includes(k)),
  ];

  for (const providerId of ordered) {
    const entry = auth[providerId];
    if (!entry || typeof entry !== 'object') continue;
    const token = pickSecret(entry) || findSecretDeep(entry);
    if (token) {
      return {
        token,
        provider: providerId,
        kind: entry.type || (token.startsWith('oc_sk_') ? 'api' : 'oauth'),
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Model catalog: OpenCode's local models.json cache + live Zen /models
// ---------------------------------------------------------------------------

/**
 * Read OpenCode's models cache ({providerID:{name,models:{id:meta}}}) into a
 * flat list. With `{ provider }`, scope to that single provider (e.g. the
 * active one) instead of flattening every provider in the cache. Non-chat
 * models (image/audio/embedding output) are always filtered out.
 */
export function modelIdsFromCache(modelsCache, { provider } = {}) {
  const out = [];
  if (!modelsCache || typeof modelsCache !== 'object') return out;
  const entries = provider
    ? [[provider, modelsCache[provider]]]
    : Object.entries(modelsCache);
  for (const [provider, entry] of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let map = entry.models;
    if (!map || typeof map !== 'object') {
      // Tolerate a flat provider->models mapping without the wrapper object.
      map = entry.id || entry.name ? null : entry;
    }
    if (!map || typeof map !== 'object') continue;
    for (const [key, m] of Object.entries(map)) {
      if (!m || typeof m !== 'object') continue;
      if (!isChatModel(m)) continue; // skip image/audio/embedding models
      const id = m.id || key;
      const pricing = normalizeFreePricing(m);
      // Pricing metadata is authoritative when present; name heuristics are only
      // a documented fallback for catalogs that expose no pricing metadata.
      const free = pricing.known ? pricing.free : isFreeOpencodeModel(id, m);
      const context = extractContextTokens(m);
      out.push({
        id,
        name: m.name || id,
        provider,
        free,
        tools: m.tool_call ?? m.capabilities?.tools?.supported ?? true,
        context,
        contextSource: context === null ? 'unknown' : 'models-dev',
        upstreamContextTokens: context ?? null,
        outputTokens: extractOutputTokens(m),
        source: 'cache',
      });
    }
  }
  return out;
}

/** Fetch a live OpenAI-compatible /models catalog. Never throws; returns {ok, status?, models}. */
export async function fetchZenModels({ baseUrl = ZEN_BASE_URL, token, timeoutMs = MODELS_FETCH_TIMEOUT_MS, fetchImpl = fetch, env = process.env, authScheme = 'bearer', providerId = 'opencode', headers = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const authHeaders =
    authScheme === 'x-api-key'
      ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${token}` };
  const base = baseUrl.replace(/\/$/, '');
  const all = [];
  try {
    let cursor = null;
    for (let page = 0; page < 5; page += 1) {
      const url = `${base}/models${cursor ? `?after_id=${encodeURIComponent(cursor)}` : ''}`;
      const res = await fetchImpl(url, {
        headers: {
          ...(headers && typeof headers === 'object' ? headers : {}),
          ...authHeaders,
          accept: 'application/json',
          'user-agent': userAgent(env),
        },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        if (page === 0) return { ok: false, status: res.status };
        break;
      }
      const json = await res.json();
      const data = Array.isArray(json?.data) ? json.data : [];
      all.push(...data);
      const next = typeof json?.last_id === 'string' && json.last_id ? json.last_id : null;
      if (!json?.has_more || !next || next === cursor) break;
      cursor = next;
    }
    const data = all;
    const models = data
      .filter((m) => m && typeof m.id === 'string')
      .filter((m) => isChatModel(m))
      .map((m) => {
        const pricing = normalizeFreePricing(m);
        // Pricing metadata is authoritative when present; name heuristics are only
        // a documented fallback for catalogs that expose no pricing metadata.
        const free = pricing.known ? pricing.free : isFreeOpencodeModel(m.id, m);
        const context = extractContextTokens(m);
        return {
          id: m.id,
          name: m.name || m.id,
          provider: providerId,
          free,
          tools: m.capabilities?.tools?.supported ?? m.tool_call ?? true,
          context,
          contextSource: context === null ? 'unknown' : 'provider-models',
          upstreamContextTokens: context ?? null,
          outputTokens: extractOutputTokens(m),
          recommendedApi: m.recommended_api ?? null,
          source: 'live',
        };
      });
    return { ok: true, models };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Merge cache + live catalogs; live metadata wins on id collisions. */
export function mergeModelLists(cacheModels, liveModels) {
  const byId = new Map();
  for (const m of cacheModels || []) byId.set(m.id, m);
  for (const m of liveModels || []) byId.set(m.id, { ...byId.get(m.id), ...m, source: 'live' });
  return [...byId.values()].sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
}

const CODE_COMPLETION_MODEL_RE = /(starcoder|bigcode|codegen|code-completion|code_completion|bladecoder)/i;

/**
 * Determine whether a catalog entry counts as free for automatic default
 * selection. Pricing metadata is authoritative when present; otherwise an
 * explicit boolean `free` flag is authoritative, falling back to documented
 * name heuristics only when neither pricing nor `free` is supplied.
 */
function isFreeForDefaultSelection(m) {
  if (!m || typeof m !== 'object') return false;
  const pricing = normalizeFreePricing(m);
  if (pricing.known) return pricing.free;
  if (typeof m.free === 'boolean') return m.free;
  return isFreeOpencodeModel(m.modelId || m.id, m);
}

/** Pick a reliable free tool-capable coding model from a catalog. */
export function selectDefaultModel(models) {
  const all = (models || []).filter((m) => m && typeof m === 'object');
  const list = all.filter((m) => m.tools !== false);
  const pool = (list.length ? list : all).filter((m) => !CODE_COMPLETION_MODEL_RE.test(String(m.modelId || m.id || '')));
  if (!pool.length) return null;
  // Tier 1: curated free coding models win in preference order, but only when
  // pricing/free metadata authorizes them as free (never an explicitly paid entry).
  for (const id of FREE_MODEL_PREFERENCE) {
    const match = pool.find((m) => (m.id === id || m.modelId === id) && isFreeForDefaultSelection(m));
    if (match) return match.id;
  }
  // Tier 2: score the rest — free, tool-capable, coding-flavored ids first.
  let best = null;
  let bestScore = -Infinity;
  pool.forEach((m, idx) => {
    const id = (m.id || '').toLowerCase();
    const free = isFreeForDefaultSelection(m);
    let score = -idx; // stable: earlier catalog entry wins ties
    if (free) score += 500;
    if (free && /-free$/.test(id)) score += 200;
    if (/(coder|code|flash|glm|deepseek|minimax|kimi|qwen|pickle|beam)/.test(id)) score += 20;
    if (m.tools === true) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  });
  return best ? best.id : null;
}

// ---------------------------------------------------------------------------
// Upstream resolution (Zen gateway or an OpenAI-compatible custom provider)
// ---------------------------------------------------------------------------

/** Anthropic-family model ids get Zen's native /messages surface; others translate. */
export function modelFamily(modelId) {
  return /claude|anthropic/i.test(modelId || '') ? 'anthropic' : 'openai';
}

/**
 * Find a custom provider in opencode.json for an explicit `wantId`.
 * Base URL may live at the top level or under `options` (opencode's config shape).
 * Entries without a non-empty string base URL are ignored.
 */
function findCustomProvider(config, wantId) {
  if (!wantId || typeof wantId !== 'string') return null;
  const providers = mergedProviderMap(config);
  const p = Object.hasOwn(providers, wantId) ? providers[wantId] : null;
  if (!p || typeof p !== 'object') return null;
  const options = p.options && typeof p.options === 'object' ? p.options : {};
  const rawBase =
    p.baseURL || p.base_url || p.apiBase || p.api_base || p.base ||
    options.baseURL || options.base_url || options.apiBase || options.api_base;
  const baseUrl = typeof rawBase === 'string' ? rawBase.trim().replace(/\/+$/, '') : '';
  if (!baseUrl) return null;
  return {
    id: wantId,
    name: p.name || wantId,
    baseUrl,
    apiKey: p.apiKey || p.api_key || p.apikey || options.apiKey || options.api_key || options.apikey || null,
  };
}

/** Classify a models-cache provider entry's wire protocol. */
function classifyProviderCompat(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const npm = entry.npm || '';
  if (/anthropic/i.test(npm)) return 'anthropic';
  if (/openai/i.test(npm)) return 'openai';
  const api = entry.api || '';
  if (api && /\/(openai|v1|inference)/i.test(api)) return 'openai';
  return null;
}

function envKeyNamesFor(pid, cacheEntry) {
  const names = Array.isArray(cacheEntry?.env) ? cacheEntry.env.filter((n) => typeof n === 'string') : [];
  return [...names, `${String(pid).replace(/[^A-Z0-9]/gi, '_').toUpperCase()}_API_KEY`];
}

function stripExactPrefix(modelId, prefix) {
  return modelId && typeof modelId === 'string' && modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
}

/**
 * Resolve an explicitly requested `--provider <name>` upstream: credentials
 * from auth.json / env, base URL from the models cache (`api` field),
 * opencode.json custom providers, or the built-in directory. Protocol is
 * detected from the SDK package (`npm`) / URL shape: OpenAI-compatible
 * providers use chat-completions translation; Anthropic uses native
 * passthrough with x-api-key auth.
 */
async function resolveProviderUpstream({ pid, discovery, auth, config, configModelId, configSmallId, modelOverride, haikuOverride, envModel, envHaiku, env, log }) {
  const cacheEntry = discovery.modelsCache && typeof discovery.modelsCache[pid] === 'object' ? discovery.modelsCache[pid] : null;
  const custom = findCustomProvider(config, pid);
  const liveCatalog =
    discovery.liveCatalog && Array.isArray(discovery.liveCatalog.providers) && discovery.liveCatalog.providers.length > 0
      ? discovery.liveCatalog
      : null;
  const liveProvider = liveCatalog && liveCatalog.providerById ? liveCatalog.providerById[pid] : null;
  if (liveCatalog && !liveProvider) {
    throw new OpenBridgeError(
      `Provider "${pid}" is not available in the live OpenCode catalog (no enabled models or no workspace entitlement).`,
      {
        hint: 'Run `openbridge --list` to see connected providers with live models, or connect/entitle the provider in OpenCode first.',
        code: 'PROVIDER_NOT_AVAILABLE',
      },
    );
  }

  let baseUrl = null;
  let compat = null;
  let token = null;
  let tokenSource = null;

  if (liveProvider) {
    const liveIntegration = liveProvider.integrationID || pid;
    const protocol = modelProtocolFromPackage(liveProvider.package);
    if (
      liveIntegration !== 'opencode' &&
      protocol !== 'openai-chat' &&
      protocol !== 'anthropic-messages'
    ) {
      throw new OpenBridgeError(
        `Provider "${pid}" uses ${protocol || 'an unsupported protocol'} (${liveProvider.package || 'unknown package'}), which OpenBridge cannot call directly.`,
        {
          hint: 'Skip this provider for now or pick an OpenAI-compatible/Anthropic model with `openbridge --list`.',
          code: 'UNSUPPORTED_PROVIDER_PROTOCOL',
        },
      );
    }
    const envBase =
      pid === 'opencode'
        ? firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL'])
        : pid === 'opencode-go'
          ? firstEnv(env, ['OPENCODE_GO_BASE_URL'])
          : null;
    baseUrl = (envBase || liveProvider.baseUrl || (pid === 'opencode' || pid === 'opencode-go' ? ZEN_BASE_URL : null));
    compat = protocol === 'anthropic-messages' ? 'anthropic' : 'openai';
    const credential = resolveProviderCredential({ pid, auth, env, cacheEntry: null });
    token = custom?.apiKey || credential?.token || null;
    tokenSource = custom?.apiKey
      ? `opencode.json provider.${pid}`
      : credential
        ? credential.source
        : 'live-catalog';
  } else if (custom && !((cacheEntry?.api || PROVIDER_DIRECTORY[pid]?.baseUrl) && (PROVIDER_DIRECTORY[pid]?.compat || classifyProviderCompat(cacheEntry)))) {
    baseUrl = custom.baseUrl;
    compat = 'openai';
    token =
      custom.apiKey ||
      pickSecret(auth[pid]) ||
      findSecretDeep(auth[pid]) ||
      firstEnv(env, envKeyNamesFor(pid, cacheEntry)) ||
      null;
    tokenSource = custom.apiKey ? `opencode.json provider.${pid}` : auth[pid] ? 'auth.json' : 'env';
  } else {
    const directory = PROVIDER_DIRECTORY[pid] || {};
    // Providers with an env-overridable endpoint (opencode-go) resolve the
    // same way as in providerConnection; see envBaseUrlFor for precedence.
    baseUrl = envBaseUrlFor(pid, env) || cacheEntry?.api || directory.baseUrl || firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']) || null;
    if (!baseUrl) {
      throw new OpenBridgeError(`Unknown provider "${pid}": no API base URL found in OpenCode's models cache or OpenBridge's directory.`, {
        hint: `Built-in providers: ${Object.keys(PROVIDER_DIRECTORY).join(', ')}. For anything else, add a custom provider with a baseURL to opencode.json, or set OPENBRIDGE_UPSTREAM_URL.`,
        code: 'UNKNOWN_PROVIDER',
      });
    }
    compat = directory.compat || classifyProviderCompat(cacheEntry);
    if (!compat) {
      throw new OpenBridgeError(`Provider "${pid}" uses a wire protocol OpenBridge cannot bridge (only OpenAI-compatible and Anthropic endpoints are supported).`, {
        hint: `Pick an OpenAI-compatible provider (e.g. openrouter, nvidia, deepseek, groq) with --provider, or add a custom provider with a baseURL to opencode.json.`,
        code: 'UNSUPPORTED_PROVIDER_PROTOCOL',
      });
    }
    // Same credential rules as discovery (incl. the shared opencode-go key).
    const cred = resolveProviderCredential({ pid, auth, env, cacheEntry });
    token = cred ? cred.token : null;
    tokenSource = cred ? cred.source : null;
  }

  if (!token && !liveProvider) {
    throw new OpenBridgeError(`No credentials found for provider "${pid}".`, {
      hint: `Run \`opencode auth login\` and connect ${pid}, or export ${envKeyNamesFor(pid, cacheEntry)[0]}.`,
      code: 'NO_PROVIDER_TOKEN',
    });
  }
  if (!baseUrl) {
    throw new OpenBridgeError(`Provider "${pid}" has no live base URL in the OpenCode service catalog.`, {
      hint: 'Run `openbridge --list --verbose` to inspect the live catalog.',
      code: 'PROVIDER_UNAVAILABLE',
    });
  }

  const prefix = `${pid}/`;
  let catalog = [];
  let model = modelOverride || envModel || null;
  let modelSource = model ? (modelOverride ? '--model flag' : 'OPENBRIDGE_MODEL env') : null;
  if (!model && configModelId && configModelId.startsWith(prefix)) {
    model = configModelId.slice(prefix.length);
    modelSource = 'opencode.json "model"';
  }
  if (liveProvider) {
    catalog = liveProvider.models.map((m) => ({
      id: m.modelId,
      name: m.name,
      provider: pid,
      free: Boolean(m.free),
      tools: m.tools !== false,
      source: 'live',
    }));
    if (model && !catalog.some((m) => m.id === model)) {
      throw new OpenBridgeError(`Model "${model}" is not in the live OpenCode catalog for provider "${pid}".`, {
        hint: `Run \`openbridge --list\` (or \`openbridge --provider ${pid} --list\`) to see live model ids.`,
        code: 'MODEL_NOT_AVAILABLE',
      });
    }
    if (!model) {
      const picked = selectDefaultModel(catalog);
      if (picked) {
        model = picked;
        modelSource = 'live OpenCode service catalog';
      }
    }
  } else if (!model) {
    const scoped = modelIdsFromCache(discovery.modelsCache, { provider: pid });
    const picked = selectDefaultModel(scoped);
    if (picked) {
      model = picked;
      modelSource = 'opencode models cache';
      catalog = scoped;
    } else if (custom && !((cacheEntry?.api || PROVIDER_DIRECTORY[pid]?.baseUrl) && (PROVIDER_DIRECTORY[pid]?.compat || classifyProviderCompat(cacheEntry)))) {
      // Custom providers define their models in opencode.json, not the cache.
      const entry = mergedProviderMap(config)[pid];
      const map = entry && typeof entry === 'object' ? entry.models : null;
      if (map && typeof map === 'object') {
        catalog = Object.entries(map)
          .filter(([, m]) => isChatModel(m && typeof m === 'object' ? m : {}))
          .map(([id, m]) => ({
            id,
            name: m && typeof m === 'object' && m.name ? m.name : id,
            provider: pid,
            free: false,
            tools: m && typeof m === 'object' ? m.tool_call ?? true : true,
            source: 'config',
          }));
        const picked2 = selectDefaultModel(catalog);
        if (picked2) {
          model = picked2;
          modelSource = 'opencode.json provider models';
        }
      }
    } else if (!scoped.length) {
      // Cache had nothing for this provider: try its live /models endpoint.
      log(`no cached models for ${pid}; probing ${baseUrl}/models`);
      const live = await fetchZenModels({ baseUrl, token, authScheme: 'bearer', providerId: pid });
      if (live.ok && live.models.length) {
        catalog = live.models;
        const pickedLive = selectDefaultModel(catalog);
        if (pickedLive) {
          model = pickedLive;
          modelSource = `${pid} /models`;
        }
      }
    } else {
      catalog = scoped;
    }
  } else if (!custom) {
    catalog = modelIdsFromCache(discovery.modelsCache, { provider: pid });
  }
  if (!model) {
    throw new OpenBridgeError(`No usable chat model found for provider "${pid}".`, {
      hint: `Pass a model explicitly: openbridge --provider ${pid} -m <model-id> claude`,
      code: 'NO_PROVIDER_MODEL',
    });
  }

  return {
    kind: custom ? 'custom' : 'provider',
    providerId: pid,
    providerLabel: liveProvider?.label || liveProvider?.name || cacheEntry?.name || custom?.name || pid,
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    chatPath: '/chat/completions',
    token: token || '',
    tokenSource,
    model,
    modelSource,
    haikuModel: haikuOverride || envHaiku || (configSmallId?.startsWith(prefix) ? configSmallId.slice(prefix.length) : null) || model,
    family: modelFamily(model),
    anthropicNative: compat === 'anthropic',
    authScheme: compat === 'anthropic' ? 'x-api-key' : 'bearer',
    models: catalog,
  };
}

function stripProviderPrefix(modelId) {
  // Zen's raw API ids are bare ("big-pickle", "claude-sonnet-5"); OpenCode's
  // config-facing ids carry a provider prefix ("opencode/big-pickle").
  const i = String(modelId || '').indexOf('/');
  return i > 0 ? modelId.slice(i + 1) : modelId;
}

/**
 * Resolve the upstream OpenBridge will talk to.
 * Returns {kind:'zen'|'custom', baseUrl, chatPath, token, model, haikuModel,
 * family, anthropicNative, models, providerLabel, tokenSource}.
 * Throws OpenBridgeError (with .hint) when nothing usable was found.
 */
export async function resolveUpstream({ discovery, modelOverride, haikuOverride, providerOverride, env = process.env, log = () => {} } = {}) {
  const auth = discovery.auth || {};
  const config = discovery.config || {};
  const envModel = firstEnv(env, ['OPENBRIDGE_MODEL']);
  const envHaiku = firstEnv(env, ['OPENBRIDGE_HAIKU_MODEL']);
  const envBase = firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']);
  const configModelId = typeof config.model === 'string' ? config.model : null;
  const configSmallId = typeof config.small_model === 'string' ? config.small_model : typeof config.smallModel === 'string' ? config.smallModel : null;

  // --- Explicit --provider <name> (openrouter, google, nvidia, ...) ---
  if (providerOverride) {
    return resolveProviderUpstream({
      pid: providerOverride,
      discovery,
      auth,
      config,
      configModelId,
      configSmallId,
      modelOverride,
      haikuOverride,
      envModel,
      envHaiku,
      env,
      log,
    });
  }

  // --- Custom OpenAI-compatible provider selected by opencode.json "model"? ---
  const configProviderId = configModelId && configModelId.includes('/')
    ? configModelId.slice(0, configModelId.indexOf('/'))
    : null;
  const custom = configProviderId ? findCustomProvider(config, configProviderId) : null;

  if (custom && configModelId && configModelId.startsWith(custom.id + '/')) {
    const model = configModelId.slice(custom.id.length + 1);
    const token =
      custom.apiKey ||
      pickSecret(auth[custom.id]) ||
      firstEnv(env, [`${custom.id.replace(/[^A-Z0-9]/gi, '_').toUpperCase()}_API_KEY`]) ||
      '';
    if (!token) {
      throw new OpenBridgeError(
        `OpenCode config selects custom provider "${custom.id}" (${custom.baseUrl}) but no API key was found.`,
        {
          hint:
            'Add an apiKey to that provider in opencode.json, run `opencode` and reconnect the provider, or pass --model with a Zen model id instead.',
          code: 'NO_CUSTOM_PROVIDER_KEY',
        },
      );
    }
    return {
      kind: 'custom',
      providerId: custom.id,
      providerLabel: custom.name,
      baseUrl: custom.baseUrl,
      chatPath: '/chat/completions',
      token,
      tokenSource: `opencode.json provider.${custom.id}`,
      model: modelOverride || envModel || model,
      haikuModel: haikuOverride || envHaiku || model,
      family: 'openai', // custom OpenAI-compatible upstreams always go through translation
      anthropicNative: false,
      authScheme: 'bearer',
      models: null,
    };
  }

  // --- Zen gateway (default) ---
  const liveOpc = discovery.liveCatalog && discovery.liveCatalog.providerById
    ? discovery.liveCatalog.providerById.opencode
    : null;
  const baseUrl = (envBase || (liveOpc && liveOpc.baseUrl) || ZEN_BASE_URL).replace(/\/+$/, '');
  const creds = extractZenToken(auth, env);
  if (!creds?.token) {
    throw new OpenBridgeError('No OpenCode Zen credential found.', {
      hint: 'Run `opencode` and sign in with your OpenCode account (Zen free tier), or set OPENCODE_ZEN_API_KEY.',
      code: 'NO_ZEN_TOKEN',
    });
  }

  // Model catalog for Claude Code's /model picker (gateway discovery) and for
  // default selection: live OpenCode service catalog first (authoritative
  // names + presence), then local cache, live /models only as fallback.
  const liveOpcModels =
    discovery.liveCatalog && Array.isArray(discovery.liveCatalog.models)
      ? discovery.liveCatalog.models
          .filter((m) => m.provider === 'opencode')
          .map((m) => ({ id: m.modelId, name: m.name, free: m.free, tools: m.tools !== false, live: true }))
      : [];
  let catalog = liveOpcModels.length ? liveOpcModels : modelIdsFromCache(discovery.modelsCache, { provider: 'opencode' });

  let model = modelOverride || envModel || (configModelId ? stripProviderPrefix(configModelId) : null);
  let modelSource = model ? (modelOverride ? '--model flag' : envModel ? 'OPENBRIDGE_MODEL env' : 'opencode.json "model"') : null;
  if (model && liveOpcModels.length && !liveOpcModels.some((m) => m.id === model)) {
    throw new OpenBridgeError(`Model "${model}" is not in the live OpenCode catalog for provider "opencode".`, {
      hint: 'Run `openbridge --list` to see live model ids.',
      code: 'MODEL_NOT_AVAILABLE',
    });
  }

  // No explicit model: pick a free tool-capable model from cache, then live,
  // then a curated list. Cache/config paths stay offline and fast.
  if (!model) {
    const fromCache = selectDefaultModel(catalog);
    if (fromCache) {
      model = fromCache;
      modelSource = liveOpcModels.length ? 'live OpenCode service catalog (free tier)' : 'opencode models cache (free tier)';
    } else {
      log('no cached model list; probing Zen /models (1.5s budget)');
      const live = await fetchZenModels({ baseUrl, token: creds.token });
      catalog = mergeModelLists(catalog, live.ok ? live.models : []);
      const fromLive = selectDefaultModel(catalog);
      if (fromLive) {
        model = fromLive;
        modelSource = 'Zen /models (free tier)';
      } else {
        model = CURATED_ZEN_FREE_MODELS[0];
        modelSource = 'built-in fallback (could not reach Zen /models)';
      }
    }
  }

  const haikuModel =
    haikuOverride ||
    envHaiku ||
    (configSmallId ? stripProviderPrefix(configSmallId) : null) ||
    model;

  const family = modelFamily(model);
  // Zen serves Claude-family models on its native Anthropic /messages surface;
  // translating Claude<->OpenAI for those ids risks subtle tool-call drift.
  const anthropicNative = family === 'anthropic' && firstEnv(env, ['OPENBRIDGE_TRANSLATION']) !== 'always-openai';

  return {
    kind: 'zen',
    providerId: 'opencode',
    providerLabel: 'OpenCode Zen',
    baseUrl,
    chatPath: '/chat/completions',
    messagesPath: '/messages',
    token: creds.token,
    tokenSource: creds.source || 'auth.json',
    model,
    modelSource,
    haikuModel,
    family,
    anthropicNative,
    authScheme: 'bearer',
    models: catalog,
  };
}

// ---------------------------------------------------------------------------
// Human-facing output (setup hints, --list)
// ---------------------------------------------------------------------------

export function setupInstructions(discovery) {
  const tried = [];
  if (discovery?.dirs) {
    tried.push('auth.json candidates:');
    for (const d of discovery.dirs.data) tried.push(`  - ${join(d, 'auth.json')}`);
    tried.push('config candidates:');
    for (const d of discovery.dirs.config) tried.push(`  - ${join(d, 'opencode.json')}`);
  }
  return [
    'OpenBridge could not find a local OpenCode installation or credentials.',
    '',
    'To use OpenBridge:',
    '  1. Install OpenCode: https://opencode.ai/docs (e.g. `npm i -g opencode-ai`, brew, or a release binary).',
    '  2. Run `opencode` once and sign in with your OpenCode account (Zen free tier), or connect a provider.',
    '  3. Re-run `openbridge claude`.',
    '',
    'Alternatively, export OPENCODE_ZEN_API_KEY (or OPENBRIDGE_ZEN_API_KEY) with a Zen API key.',
    '',
    ...tried,
  ].join('\n');
}

/** Pretty-print what was detected, for `openbridge --list`. */
export function formatDetection(discovery, upstream, models) {
  const lines = [];
  lines.push('OpenCode installation:');
  lines.push(`  auth.json:  ${discovery.authPath || '(not found)'}`);
  lines.push(`  config:     ${discovery.configPath || '(not found)'}`);
  lines.push(`  models cache: ${discovery.modelsPath || '(not found)'}`);
  lines.push('');
  lines.push('Credentials in auth.json:');
  const authKeys = Object.keys(discovery.auth || {});
  if (!authKeys.length) lines.push('  (none)');
  for (const k of authKeys) {
    const entry = discovery.auth[k];
    const kind = entry && typeof entry === 'object' ? entry.type || 'unknown' : 'unknown';
    lines.push(`  - ${k} (type: ${kind})`);
  }
  lines.push('');
  if (upstream) {
    lines.push(`Upstream: ${upstream.providerLabel} ${upstream.baseUrl}`);
    lines.push(`Default model: ${upstream.model}${upstream.modelSource ? ` (${upstream.modelSource})` : ''}`);
    lines.push(`Haiku/background model: ${upstream.haikuModel}`);
    lines.push(`Routing: ${upstream.anthropicNative ? 'Anthropic-native passthrough (claude family)' : 'Anthropic -> OpenAI translation'}`);
  }
  if (models && models.length) {
    lines.push('');
    lines.push(`Models (${models.length}):`);
    for (const m of models.slice(0, 40)) {
      const tags = [m.free ? 'free' : null, m.tools === false ? null : 'tools'].filter(Boolean).join(', ');
      lines.push(`  ${m.id}${m.name && m.name !== m.id ? ` — ${m.name}` : ''}${tags ? ` [${tags}]` : ''}`);
    }
    if (models.length > 40) lines.push(`  … and ${models.length - 40} more`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Installation detection, connected-provider discovery, live catalog sync
// ---------------------------------------------------------------------------

/** Default per-provider live /models timeout (ms) — keeps startup snappy. */
export const SYNC_TIMEOUT_MS = 2000;

/** Find the `opencode` binary on PATH (PATHEXT-aware on Windows). */
export function findOpenCodeBinary({ env = process.env, platform = process.platform } = {}) {
  const pathStr = env.PATH || '';
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT || '').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  const seen = new Set();
  for (const dir of pathStr.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `opencode${ext}`);
      const key = platform === 'win32' ? p.toLowerCase() : p;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * Step 1 gate: is OpenCode installed? True only with positive evidence of a
 * usable installation: the binary on PATH, or an auth/config file found by
 * discovery. A leftover config/data directory on its own (stale or empty,
 * e.g. after uninstalling) does not count — `dirsFound` is reported only
 * as a diagnostic for the installation guide.
 */
export function detectInstallation({ homedir, env = process.env, platform = process.platform, loadSqlite } = {}) {
  homedir ??= resolveHomedir(env);
  const binary = findOpenCodeBinary({ env, platform });
  const discovery = findOpenCode({ homedir, env, platform, ...(loadSqlite ? { loadSqlite } : {}) });
  const dirsFound = [...discovery.dirs.data, ...discovery.dirs.config].some((d) => existsSync(d));
  const installed = Boolean(binary || discovery.found);
  return { installed, binary, discovery, dirsFound };
}

/**
 * Resolve a provider's upstream connection (base URL + wire protocol) without
 * touching credentials or models. Returns {} when the provider cannot be routed.
 */
export function providerConnection({ pid, discovery, env = process.env }) {
  const liveCatalog = discovery && discovery.liveCatalog && typeof discovery.liveCatalog === 'object' ? discovery.liveCatalog : null;
  const live = liveCatalog && liveCatalog.providerById ? liveCatalog.providerById[pid] : null;
  const liveIntegration = live ? live.integrationID || pid : null;
  const livePackage = live ? live.package : null;
  const liveProtocol = livePackage ? modelProtocolFromPackage(livePackage) : null;
  const liveBase = live && live.baseUrl ? String(live.baseUrl).replace(/\/+$/, '') : null;

  // All providers managed by OpenCode's own `opencode` integration (free
  // models, Console consoles, an entitled Go workspace) are executed by the
  // local OpenCode runtime. No keyless public/spoofed HTTP lane is involved.
  if (live && (liveIntegration === 'opencode' || pid === 'opencode' || pid === 'opencode-go' || /^console-/.test(pid))) {
    const envBase =
      pid === 'opencode'
        ? firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL'])
        : pid === 'opencode-go'
          ? firstEnv(env, ['OPENCODE_GO_BASE_URL'])
          : null;
    return {
      baseUrl: (envBase || liveBase || (pid === 'opencode-go' ? OPENCODE_GO_BASE_URL : ZEN_BASE_URL)).replace(/\/+$/, ''),
      compat: liveProtocol === 'anthropic-messages' ? 'anthropic' : 'openai',
      protocol: liveProtocol || 'serve',
      package: livePackage || null,
      integrationID: liveIntegration || 'opencode',
      authScheme: 'bearer',
      nativeAnthropic: false,
      viaServe: true,
      live: true,
      headers: live.headers || {},
    };
  }

  if (pid === 'opencode' || pid === 'zen') {
    return {
      baseUrl: (firstEnv(env, ['OPENBRIDGE_UPSTREAM_URL']) || liveBase || ZEN_BASE_URL).replace(/\/+$/, ''),
      compat: 'openai',
      protocol: liveProtocol || 'openai-chat',
      package: livePackage || null,
      integrationID: 'opencode',
      authScheme: 'bearer',
      nativeAnthropic: false,
      live: Boolean(live),
      headers: live?.headers || {},
    };
  }
  if (pid === 'opencode-go') {
    // Only advertised when the live catalog exposes an entitled Go workspace;
    // the constant is only a last-resort fallback for explicit env overrides.
    return {
      baseUrl: envBaseUrlFor(pid, env),
      compat: 'openai',
      protocol: liveProtocol || 'openai-chat',
      package: livePackage || null,
      integrationID: 'opencode',
      authScheme: 'bearer',
      nativeAnthropic: false,
      live: Boolean(live),
      headers: live?.headers || {},
    };
  }

  // Live third-party providers: honor the package's protocol. Providers whose
  // protocol OpenBridge cannot call directly are skipped (not sent to
  // /chat/completions); keyless custom providers run through `opencode serve`.
  if (live) {
    const protocol = liveProtocol || 'unknown';
    if (!liveBase) return {};
    const compat = protocol === 'anthropic-messages' ? 'anthropic' : protocol === 'openai-chat' ? 'openai' : null;
    if (!compat) return {};
    return {
      baseUrl: liveBase,
      compat,
      protocol,
      package: livePackage || null,
      integrationID: liveIntegration || pid,
      authScheme: compat === 'anthropic' ? 'x-api-key' : 'bearer',
      nativeAnthropic: compat === 'anthropic',
      live: true,
      headers: live.headers || {},
    };
  }

  const cache = discovery.modelsCache && typeof discovery.modelsCache === 'object' ? discovery.modelsCache : {};
  const config = discovery.config || {};
  const entry = cache[pid];
  const dir = PROVIDER_DIRECTORY[pid] || {};
  const builtInBase = entry?.api || dir.baseUrl || null;
  const builtInCompat = dir.compat || classifyProviderCompat(entry);
  if (builtInBase && builtInCompat) {
    return {
      baseUrl: String(builtInBase).replace(/\/+$/, ''),
      compat: builtInCompat,
      protocol: builtInCompat === 'anthropic' ? 'anthropic-messages' : 'openai-chat',
      integrationID: pid,
      authScheme: builtInCompat === 'anthropic' ? 'x-api-key' : 'bearer',
      nativeAnthropic: builtInCompat === 'anthropic',
    };
  }
  const custom = findCustomProvider(config, pid);
  if (custom) {
    return {
      baseUrl: custom.baseUrl,
      compat: 'openai',
      protocol: 'openai-chat',
      integrationID: pid,
      authScheme: 'bearer',
      nativeAnthropic: false,
    };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Live OpenCode service API catalog (the local CLI's own source of truth)
// ---------------------------------------------------------------------------

/** TTL for the live service catalog cache (5 minutes). */
export const LIVE_CATALOG_TTL_MS = 5 * 60 * 1000;
let liveCatalogCache = null;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseLoopbackServiceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, reason: 'invalid' };
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, reason: 'invalid' };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isIpv4Loopback = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(hostname);
  const isLoopback = hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || isIpv4Loopback;
  if (!isLoopback) {
    return { ok: false, reason: 'untrusted-origin' };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.origin}${path}` };
}

async function serviceApiFetch(baseUrl, password, apiPath, { fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json' };
    if (password) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    }
    const res = await fetchImpl(`${baseUrl}${apiPath}`, { method: 'GET', headers, redirect: 'error', signal: ctrl.signal });
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: Boolean(res.ok), status: res.status, json, text };
  } catch (err) {
    return { ok: false, status: 0, json: null, text: '', error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the running OpenCode service descriptor and verify it via `/api/info`.
 * Only loopback descriptor URLs are accepted so remote or tampered
 * `service.json` files cannot inject catalog entries or credentials.
 * The service password is never logged or included in diagnostics.
 */
export async function readOpencodeServiceInfo({
  homedir = osHomedir(),
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  timeoutMs = 800,
} = {}) {
  const paths = opencodeServiceStatePaths({ homedir, env, platform });
  let lastFailure = null;
  for (const servicePath of paths) {
    if (!servicePath || !existsSync(servicePath)) continue;
    const raw = readJsonFile(servicePath);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      lastFailure = { ok: false, reason: 'invalid', servicePath };
      continue;
    }
    const checked = parseLoopbackServiceUrl(raw.url);
    if (!checked.ok) {
      lastFailure = { ok: false, reason: checked.reason, servicePath };
      continue;
    }
    const url = checked.url;
    const password = typeof raw.password === 'string' ? raw.password : '';
    const info = await serviceApiFetch(url, password, '/api/info', { fetchImpl, timeoutMs });
    if (!info.ok || !info.json || typeof info.json !== 'object' || Array.isArray(info.json)) {
      lastFailure = { ok: false, reason: 'unreachable', servicePath, status: info.status };
      continue;
    }
    return { ok: true, url, password, info: info.json, servicePath };
  }
  return lastFailure || { ok: false, reason: 'missing', servicePath: null };
}

/** Map an OpenCode provider `package` to the wire protocol it speaks. */
export function modelProtocolFromPackage(pkg) {
  const p = String(pkg || '').toLowerCase();
  if (/google\/interactions|google-interactions/.test(p)) return 'google-interactions';
  if (/\/responses(?:$|\/)|openai-responses/.test(p)) return 'openai-responses';
  if (/anthropic/.test(p)) return 'anthropic-messages';
  if (/openrouter/.test(p)) return 'openai-chat';
  if (/openai-compatible|openai\//.test(p)) return 'openai-chat';
  return 'unknown';
}

/** Wire protocols OpenBridge can call directly (OpenAI chat or Anthropic messages). */
export function isDirectlyCallableProtocol(protocol) {
  return protocol === 'openai-chat' || protocol === 'anthropic-messages';
}

function unwrapServiceList(json, { strictKeys = null, allowObjectValues = true } = {}) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  const keys = strictKeys || ['data', 'models', 'providers', 'credentials'];
  for (const key of keys) {
    if (Object.hasOwn(json, key)) return Array.isArray(json[key]) ? json[key] : [];
  }
  if (Object.hasOwn(json, 'error')) return [];
  return allowObjectValues ? Object.values(json) : [];
}

function parseServiceValue(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeServiceCredentials(json) {
  const out = {};
  for (const entry of unwrapServiceList(json, { strictKeys: ['data', 'credentials'], allowObjectValues: false })) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.active === false) continue;
    const rawPid = entry.integrationID || entry.providerID || entry.id;
    const pid = typeof rawPid === 'string' ? rawPid.trim() : '';
    if (!pid || UNSAFE_OBJECT_KEYS.has(pid) || Object.hasOwn(out, pid)) continue;
    const value = parseServiceValue(entry.value);
    if (!value || !findSecretDeep(value)) continue;
    out[pid] = value;
  }
  return out;
}

function safeHeaderMap(...maps) {
  const out = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v !== 'string') continue;
      if (!/^[A-Za-z0-9-]+$/.test(k)) continue;
      if (/^(authorization|x-api-key|cookie|set-cookie)$/i.test(k)) continue;
      out[k] = v;
    }
  }
  return out;
}

function normalizeServiceCatalog({ modelsJson, providersJson, credentialsJson }) {
  const rawProviders = new Map();
  for (const p of unwrapServiceList(providersJson)) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) continue;
    const baseURL = p.settings && typeof p.settings.baseURL === 'string' ? p.settings.baseURL : p.baseURL || null;
    rawProviders.set(p.id, {
      id: p.id,
      integrationID: p.integrationID || p.id,
      name: p.name || p.id,
      label: p.name || p.id,
      package: p.package || null,
      activation: p.activation || null,
      enabled: p.enabled !== false && p.activation !== 'disabled',
      baseUrl: baseURL ? String(baseURL).replace(/\/+$/, '') : null,
      headers: safeHeaderMap(p.headers),
    });
  }

  const modelGroups = new Map();
  for (const raw of unwrapServiceList(modelsJson)) {
    if (!raw || typeof raw !== 'object' || raw.enabled === false) continue;
    const status = typeof raw.status === 'string' ? raw.status.toLowerCase() : '';
    if (status === 'disabled' || status === 'deprecated') continue;
    const pid = raw.providerID || raw.provider || raw.integrationID;
    if (!pid) continue;
    const pkg = raw.package || rawProviders.get(pid)?.package || null;
    const protocol = modelProtocolFromPackage(pkg);
    const type = raw.type;
    if (type && type !== 'chat') continue;
    if (!type && protocol === 'unknown') continue;
    let modelId = raw.modelID || raw.id || raw.model;
    if (typeof modelId !== 'string' || !modelId) continue;
    if (modelId.startsWith(`${pid}/`)) modelId = modelId.slice(pid.length + 1);
    const provider = rawProviders.get(pid) || {};
    const integrationID = raw.integrationID || provider.integrationID || pid;
    const rawBase = (raw.settings && typeof raw.settings.baseURL === 'string' && raw.settings.baseURL) || provider.baseUrl || null;
    const baseUrl = rawBase ? String(rawBase).replace(/\/+$/, '') : null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : modelId;
    const entry = {
      id: modelId,
      modelId,
      provider: pid,
      providerID: pid,
      integrationID,
      name,
      package: pkg,
      protocol,
      baseUrl,
      headers: safeHeaderMap(provider.headers, raw.headers),
      type: type || 'chat',
      status: status || 'active',
      free: pid === 'opencode' ? isFreeOpencodeModel(modelId, raw) : false,
      tools: raw.capabilities && raw.capabilities.tools === false ? false : true,
      context: extractContextTokens(raw),
      contextSource: extractContextTokens(raw) === null ? 'unknown' : 'live-api',
      upstreamContextTokens: extractContextTokens(raw),
      outputTokens: extractOutputTokens(raw),
      variants: raw.variants && typeof raw.variants === 'object' ? raw.variants : null,
    };
    const bucket = modelGroups.get(pid) || [];
    if (!bucket.some((m) => m.modelId === entry.modelId)) bucket.push(entry);
    modelGroups.set(pid, bucket);
  }

  const providers = [];
  const models = [];
  for (const [pid, list] of modelGroups) {
    // Hide providers whose live catalog has no chat-capable model (e.g. an
    // unentitled workspace or an empty console server).
    if (!list.length) continue;
    const rawProvider = rawProviders.get(pid) || {};
    const integrationID = rawProvider.integrationID || list[0].integrationID || pid;
    const baseUrl = rawProvider.baseUrl || list.find((m) => m.baseUrl)?.baseUrl || null;
    const provider = {
      id: pid,
      integrationID,
      name: rawProvider.name || pid,
      label: rawProvider.label || rawProvider.name || pid,
      package: rawProvider.package || list[0].package || null,
      baseUrl,
      headers: safeHeaderMap(rawProvider.headers),
      modelCount: list.length,
      models: list,
    };
    providers.push(provider);
    models.push(...list);
  }
  providers.sort((a, b) => a.id.localeCompare(b.id));
  models.sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.free) - Number(a.free) || a.modelId.localeCompare(b.modelId));

  const providerById = {};
  for (const p of providers) providerById[p.id] = p;
  return {
    providers,
    providerById,
    models,
    credentials: normalizeServiceCredentials(credentialsJson),
  };
}

/**
 * Query the live OpenCode service API (`/api/model`, `/api/provider`,
 * `/api/credential`) so OpenBridge shows exactly what the local OpenCode can
 * actually run. If the service is not running, a short-lived `opencode serve`
 * is spawned and closed after the catalog is read. Results are cached for
 * LIVE_CATALOG_TTL_MS; pass `forceRefresh` to bypass.
 */
export async function fetchOpencodeServiceCatalog({
  discovery = null,
  homedir = osHomedir(),
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  timeoutMs = 2500,
  binary = null,
  spawnImpl = null,
  allowSpawn = true,
  forceRefresh = false,
  log = () => {},
} = {}) {
  const cacheKey = `${homedir}|${platform}|${env.XDG_STATE_HOME || ''}|${env.LOCALAPPDATA || ''}|${env.OPENCODE_SERVICE_JSON || ''}`;
  if (!forceRefresh && liveCatalogCache && liveCatalogCache.key === cacheKey && liveCatalogCache.expiresAt > Date.now()) {
    return { ...liveCatalogCache.value, cached: true };
  }

  let serviceInfo = await readOpencodeServiceInfo({ homedir, env, platform, fetchImpl, timeoutMs: Math.min(timeoutMs, 800) });
  let spawned = null;
  let fetchError = null;
  const hasLocalIdentity =
    Boolean(discovery && ((discovery.auth && Object.keys(discovery.auth).length) || (discovery.config && Object.keys(discovery.config).length) || discovery.dbPath)) ||
    Object.keys(env || {}).some((k) => /^(OPENCODE|OPENBRIDGE)_.*(KEY|TOKEN|AUTH)$/.test(k) || k === 'OPENCODE_GO_API_KEY');
  try {
    if (!serviceInfo.ok && allowSpawn && hasLocalIdentity) {
      const bin = binary || (discovery && discovery.binary) || findOpenCodeBinary({ env, platform });
      if (bin) {
        try {
          spawned = await startOpencodeServer({ binary: bin, env, platform, spawnImpl, timeoutMs: 15000, log: () => {} });
          if (spawned && spawned.url) {
            const info = await serviceApiFetch(spawned.url, spawned.password, '/api/info', { fetchImpl, timeoutMs });
            if (info.ok && info.json && typeof info.json === 'object') {
              serviceInfo = {
                ok: true,
                url: spawned.url,
                password: spawned.password,
                info: info.json,
                servicePath: null,
                spawned: true,
              };
            }
          }
        } catch (err) {
          fetchError = err && err.message ? err.message : String(err);
        }
      }
    }
    if (!serviceInfo.ok) {
      const reason = serviceInfo.reason || 'unavailable';
      return { ok: false, reason, error: fetchError || reason, models: [], providers: [], providerById: {}, credentials: {} };
    }
    const [modelsRes, providersRes, credentialsRes] = await Promise.all([
      serviceApiFetch(serviceInfo.url, serviceInfo.password, '/api/model', { fetchImpl, timeoutMs }),
      serviceApiFetch(serviceInfo.url, serviceInfo.password, '/api/provider', { fetchImpl, timeoutMs }),
      serviceApiFetch(serviceInfo.url, serviceInfo.password, '/api/credential', { fetchImpl, timeoutMs }),
    ]);
    if (!modelsRes.ok || !modelsRes.json || typeof modelsRes.json !== 'object') {
      return { ok: false, reason: 'model-api-failed', status: modelsRes.status, models: [], providers: [], providerById: {}, credentials: {} };
    }
    const catalog = normalizeServiceCatalog({
      modelsJson: modelsRes.json,
      providersJson: providersRes.ok ? providersRes.json : null,
      credentialsJson: credentialsRes.ok ? credentialsRes.json : null,
    });
    if (!catalog.models.length || !catalog.providers.length) {
      return { ok: false, reason: 'empty-catalog', status: modelsRes.status, models: [], providers: [], providerById: {}, credentials: {} };
    }
    const value = {
      ok: true,
      url: serviceInfo.url,
      version: serviceInfo.info && serviceInfo.info.version ? serviceInfo.info.version : null,
      servicePath: serviceInfo.servicePath || null,
      spawned: Boolean(serviceInfo.spawned),
      fetchedAt: Date.now(),
      ...catalog,
    };
    // Cache real live results only; injected test/mock failures must not stick.
    if (fetchImpl === fetch) {
      liveCatalogCache = { key: cacheKey, expiresAt: Date.now() + LIVE_CATALOG_TTL_MS, value };
    }
    return value;
  } finally {
    if (spawned && typeof spawned.close === 'function') {
      try { spawned.close(); } catch { /* best effort */ }
    }
    if (fetchError) log(`[openbridge] live OpenCode catalog fallback unavailable: ${fetchError}`);
  }
}

/**
 * Choose the active live credential for a provider integration, ignoring
 * stale/inactive auth.json keys. Returns `{ auth, sources }` suitable for
 * findOpenCode/mergeDiscoveryAuth output.
 */
export function selectOpencodeCredential({ pid, discovery, serviceCredentials = null } = {}) {
  const auth = (discovery && discovery.auth) || {};
  const sources = (discovery && discovery.authSources) || {};
  const fromService = serviceCredentials && serviceCredentials[pid];
  if (fromService) return { credential: fromService, source: 'service' };
  if (auth[pid]) return { credential: auth[pid], source: sources[pid] || 'auth.json' };
  if (pid === 'opencode') {
    for (const alt of ['opencode', 'zen']) {
      if (auth[alt]) return { credential: auth[alt], source: sources[alt] || 'auth.json' };
    }
  }
  return null;
}

/**
 * Step 2: every provider that is connected — active auth credentials, provider
 * env vars, custom providers from opencode.json, and providers exposed by the
 * live OpenCode service catalog. Each entry carries its token, base URL,
 * protocol and a `routable` flag.
 */
export function listConnectedProviders({ discovery, env = process.env } = {}) {
  const auth = (discovery && discovery.auth) || {};
  const authSources = (discovery && discovery.authSources) || {};
  const config = (discovery && discovery.config) || {};
  const cache = discovery && discovery.modelsCache && typeof discovery.modelsCache === 'object' ? discovery.modelsCache : {};
  const liveCatalog = discovery && discovery.liveCatalog && typeof discovery.liveCatalog === 'object' ? discovery.liveCatalog : null;
  const liveProviders = liveCatalog && liveCatalog.providerById ? liveCatalog.providerById : null;
  const hasLiveCatalog = Boolean(liveProviders && liveCatalog.providers && liveCatalog.providers.length > 0);
  const byId = new Map();
  const labelOf = (pid) => {
    const lp = liveProviders && liveProviders[pid];
    return (lp && (lp.label || lp.name)) || (cache[pid] && cache[pid].name) || pid;
  };
  // opencode.json[c] is authoritative about which providers may be used.
  const { enabled: onlyProviders, disabled } = configProviderRules(config);

  const add = (pid, info) => {
    if (!pid || byId.has(pid)) return;
    if (disabled.has(pid)) return;
    if (onlyProviders && !onlyProviders.has(pid)) return;
    const lp = liveProviders ? liveProviders[pid] : null;
    // opencode-go exists only when the live catalog exposes an entitled Go
    // workspace; an env key or shared workspace key alone is not enough.
    if (pid === 'opencode-go' && !(lp && Array.isArray(lp.models) && lp.models.length > 0)) return;
    // When the live service catalog is available it is authoritative for
    // OpenCode-managed and auth-store entries; env and custom opencode.json
    // providers stay available unless explicitly disabled or opencode-go.
    const allowWithoutLiveCatalog = info.source === 'env' || info.source === 'opencode.json';
    if (hasLiveCatalog && !lp && !allowWithoutLiveCatalog) return;
    if (lp && (!Array.isArray(lp.models) || lp.models.length === 0)) return;
    const conn = providerConnection({ pid, discovery, env });
    const token = info.token || '';
    const liveModels = lp && Array.isArray(lp.models) ? lp.models : [];
    const integrationID = lp?.integrationID || conn.integrationID || pid;
    const viaServe = conn.viaServe === true || (Boolean(lp) && (integrationID === 'opencode' || !token));
    const modelMeta = {};
    for (const m of liveModels) {
      modelMeta[m.modelId] = {
        name: m.name,
        baseUrl: m.baseUrl,
        package: m.package,
        protocol: m.protocol,
        headers: { ...(lp?.headers || {}), ...(m.headers || {}) },
        integrationID: m.integrationID,
        free: m.free === true,
      };
    }
    const freeModels = new Set(liveModels.filter((m) => m.free === true).map((m) => m.modelId));
    byId.set(pid, {
      id: pid,
      label: info.label || labelOf(pid),
      connected: Boolean(token) || liveModels.length > 0,
      routable: Boolean(conn.baseUrl && (conn.compat || viaServe) && (token || viaServe)),
      ...conn,
      ...info,
      token,
      integrationID,
      viaServe,
      live: Boolean(lp),
      liveModels,
      modelMeta,
      freeModels,
    });
  };

  // 1) active auth/DB/service credentials with a usable secret
  for (const pid of Object.keys(auth)) {
    const token = pickSecret(auth[pid]) || findSecretDeep(auth[pid]);
    if (!token) continue;
    const source = authSources[pid] || 'auth.json';
    add(pid, { token, source, tokenSource: source });
  }

  // 2) provider API keys supplied through the environment
  const candidateIds = new Set([
    ...Object.keys(cache),
    ...Object.keys(PROVIDER_DIRECTORY),
    ...(liveProviders ? Object.keys(liveProviders) : []),
    'opencode',
  ]);
  for (const pid of candidateIds) {
    if (byId.has(pid)) continue;
    const names = envKeyNamesFor(pid, cache[pid]);
    const token = firstEnv(env, names);
    if (!token) continue;
    add(pid, { token, source: 'env', tokenSource: names.find((n) => env[n]) });
  }

  // 3) custom providers configured in opencode.json
  const providersCfg = mergedProviderMap(config);
  for (const pid of Object.keys(providersCfg)) {
    if (byId.has(pid)) continue;
    const entry = cache[pid];
    const dir = PROVIDER_DIRECTORY[pid] || {};
    if ((entry?.api || dir.baseUrl) && (dir.compat || classifyProviderCompat(entry))) continue;
    const custom = findCustomProvider(config, pid);
    if (!custom) continue;
    const token = custom.apiKey || pickSecret(auth[pid]) || findSecretDeep(auth[pid]) || firstEnv(env, envKeyNamesFor(pid, cache[pid])) || null;
    add(pid, {
      token,
      source: 'opencode.json',
      label: custom.name || labelOf(pid),
      baseUrl: custom.baseUrl,
      compat: 'openai',
      authScheme: 'bearer',
      nativeAnthropic: false,
    });
  }

  // 4) Zen credential (env blobs included) always counts as 'opencode'
  if (!byId.has('opencode')) {
    const zen = extractZenToken(auth, env);
    if (zen) add('opencode', { token: zen.token, source: zen.source || 'auth.json', tokenSource: zen.source || 'auth.json' });
  }

  // 5) opencode-go is advertised ONLY when the live /api/model catalog proves
  // the workspace is entitled to it. Never resurrect it from stale cache.
  if (!byId.has('opencode-go') && liveProviders && liveProviders['opencode-go'] && liveProviders['opencode-go'].models?.length) {
    const go = resolveProviderCredential({ pid: 'opencode-go', auth, env, cacheEntry: cache['opencode-go'] });
    add('opencode-go', { token: go?.token || '', source: go?.source || 'service', tokenSource: go?.tokenSource || 'live-catalog' });
  }

  // 6) keyless/console providers exposed by the live OpenCode service
  if (liveProviders) {
    for (const [pid, lp] of Object.entries(liveProviders)) {
      if (byId.has(pid)) continue;
      if (!lp || !Array.isArray(lp.models) || lp.models.length === 0) continue;
      const cachedToken = resolveProviderCredential({ pid, auth, env, cacheEntry: cache[pid] });
      add(pid, {
        token: cachedToken?.token || '',
        source: cachedToken?.source || 'service',
        tokenSource: cachedToken?.tokenSource || 'live-catalog',
        label: lp.label || lp.name || pid,
      });
    }
  }

  return [...byId.values()];
}

/**
 * Step 3 (single provider): live /models (2s cap) merged over OpenCode's cache
 * metadata. A successful live fetch is authoritative — new models appear, and
 * models the provider no longer serves disappear. On failure the cache is used.
 * Models are tagged `<provider>/<model-id>` and filtered to chat-capable ones.
 */
export async function syncProviderCatalog({ provider, discovery, timeoutMs = SYNC_TIMEOUT_MS, fetchImpl = fetch, allowedIds = null, config = null } = {}) {
  const cfg = config || (discovery && discovery.config) || {};
  // Live OpenCode service catalog entries are authoritative: their names,
  // presence and routing metadata override both stale models.json cache and
  // `opencode models` fallback output.
  const liveServiceModels = Array.isArray(provider.liveModels) && provider.liveModels.length ? provider.liveModels : null;
  if (liveServiceModels) {
    const source = 'opencode-service';
    const cfgForLive = config || (discovery && discovery.config) || {};
    const cachedForLive = new Map(applyConfigFilters(modelIdsFromCache(discovery && discovery.modelsCache, { provider: provider.id }), cfgForLive).map((m) => [m.id, m]));
    const configForLive = new Map(modelsFromProviderConfig(cfgForLive, provider.id).map((m) => [m.id, m]));
    let directById = new Map();
    if (provider.baseUrl && liveServiceModels.some((m) => m && m.tools !== false && extractContextTokens(m) === null)) {
      try {
        const direct = await fetchZenModels({
          baseUrl: provider.baseUrl,
          token: provider.token,
          authScheme: provider.authScheme,
          providerId: provider.id,
          timeoutMs,
          fetchImpl,
          headers: provider.headers || null,
        });
        if (direct.ok && Array.isArray(direct.models)) {
          directById = new Map(direct.models.map((m) => [m.id, m]));
        }
      } catch {
        /* direct provider metadata is best-effort enrichment */
      }
    }
    const models = liveServiceModels
      .filter((m) => m && m.tools !== false)
      .map((m) => {
        const cached = cachedForLive.get(m.modelId) || null;
        const conf = configForLive.get(m.modelId) || null;
        const direct = directById.get(m.modelId) || null;
        const meta = conf || direct || cached || {};
        const liveCtx = extractContextTokens(m);
        const directCtx = direct ? extractContextTokens(direct) : null;
        const cachedCtx = cached ? extractContextTokens(cached) : null;
        const configCtx = conf ? extractContextTokens(conf) : null;
        const upstreamCtx = liveCtx ?? directCtx ?? cachedCtx ?? null;
        const context = configCtx ?? liveCtx ?? directCtx ?? cachedCtx ?? null;
        const contextSource = configCtx !== null ? 'config-override' : liveCtx !== null ? 'live-api' : directCtx !== null ? 'provider-models' : cachedCtx !== null ? 'models-dev' : 'unknown';
        return {
          id: `${provider.id}/${m.modelId}`,
          modelId: m.modelId,
          provider: provider.id,
          name: m.name || meta.name || m.modelId,
          free: Boolean(m.free || meta.free),
          tools: m.tools !== false,
          context,
          contextSource,
          upstreamContextTokens: upstreamCtx,
          configContext: configCtx,
          overrideConflict: hasOverrideConflict(configCtx, upstreamCtx),
          outputTokens: extractOutputTokens(meta),
          live: true,
          source,
          baseUrl: m.baseUrl || provider.baseUrl || null,
          headers: { ...(provider.headers || {}), ...(m.headers || {}) },
          package: m.package || provider.package || null,
          protocol: m.protocol || provider.protocol || null,
          integrationID: m.integrationID || provider.integrationID || provider.id,
        };
      });
    return { provider: provider.id, ok: true, status: 200, source, models, count: models.length };
  }

  // Cache entries are config-filtered (disabled/enabled providers + allowlists).
  const cached = applyConfigFilters(modelIdsFromCache(discovery && discovery.modelsCache, { provider: provider.id }), cfg);
  const live = await fetchZenModels({
    baseUrl: provider.baseUrl,
    token: provider.token,
    authScheme: provider.authScheme,
    providerId: provider.id,
    timeoutMs,
    fetchImpl,
    headers: provider.headers || null,
  });

  const cachedById = new Map(cached.map((m) => [m.id, m]));
  const liveById = new Map((live.ok ? live.models : []).map((m) => [m.id, m]));
  const configModels = modelsFromProviderConfig(cfg, provider.id);
  const configById = new Map(configModels.map((m) => [m.id, m]));
  // Provider config models are explicit user choices; they fill gaps when the
  // CLI/live/cache lists do not mention them.
  const configExtras = (seen) => configModels.filter((m) => !seen.has(m.id));

  let entries;
  let source;
  if (allowedIds) {
    // `opencode models` is authoritative: only the ids it lists survive (so
    // disabled/expired/removed models disappear), metadata is enriched from
    // the live endpoint, models.json cache and opencode.json provider config.
    source = 'opencode';
    entries = [...allowedIds].map((id) => {
      const conf = configById.get(id) || {};
      const liveM = liveById.get(id) || {};
      const cacheM = cachedById.get(id) || {};
      // models.dev (cache) names are the friendliest; live/config fill gaps.
      const friendly = (m) => (m.name && m.name !== id ? m.name : null);
      const explicitFree = Boolean(liveM.free || cacheM.free || conf.free);
      const hasSource = Boolean(liveM.id || cacheM.id || conf.id);
      const liveCtx = extractContextTokens(liveM);
      const cacheCtx = extractContextTokens(cacheM);
      const configCtx = extractContextTokens(conf);
      const upstreamCtx = liveCtx ?? cacheCtx ?? null;
      const context = configCtx ?? liveCtx ?? cacheCtx ?? null;
      const contextSource = configCtx !== null ? 'config-override' : liveCtx !== null ? 'live-api' : cacheCtx !== null ? 'models-dev' : 'unknown';
      return {
        id,
        live: Boolean(liveM.id),
        name: friendly(cacheM) || friendly(liveM) || friendly(conf) || id,
        // Trust normalized parser results. Name heuristics are only a documented
        // fallback when no source metadata exists for this id at all.
        free: explicitFree || (!hasSource && isFreeOpencodeModel(id)),
        // `opencode models` already vetted what OpenCode can use, so only the
        // live endpoint may veto a model (stale cache flags must not).
        tools: liveM.tools !== false,
        context,
        contextSource,
        upstreamContextTokens: upstreamCtx,
        configContext: configCtx,
        overrideConflict: hasOverrideConflict(configCtx, upstreamCtx),
        outputTokens: extractOutputTokens(conf),
      };
    });
  } else if (live.ok && live.models.length) {
    source = 'live';
    entries = live.models.map((m) => {
      const cacheEntry = cachedById.get(m.id) || null;
      const confEntry = configById.get(m.id) || null;
      const meta = confEntry || cacheEntry;
      const liveCtx = extractContextTokens(m);
      const cacheCtx = cacheEntry ? extractContextTokens(cacheEntry) : null;
      const configCtx = confEntry ? extractContextTokens(confEntry) : null;
      const upstreamCtx = liveCtx ?? cacheCtx ?? null;
      const context = configCtx ?? liveCtx ?? cacheCtx ?? null;
      const contextSource = configCtx !== null ? 'config-override' : liveCtx !== null ? 'provider-models' : cacheCtx !== null ? 'models-dev' : 'unknown';
      return {
        id: m.id,
        name: meta && meta.name && meta.name !== m.id ? meta.name : m.name || m.id,
        free: Boolean(m.free || (meta && meta.free)),
        tools: m.tools !== false && (!meta || meta.tools !== false),
        context,
        contextSource,
        upstreamContextTokens: upstreamCtx,
        configContext: configCtx,
        overrideConflict: hasOverrideConflict(configCtx, upstreamCtx),
        outputTokens: extractOutputTokens(meta),
      };
    });
    entries.push(...configExtras(new Set(entries.map((m) => m.id))));
  } else {
    source = 'cache';
    entries = cached.map((m) => {
      const confEntry = configById.get(m.id) || null;
      const cacheCtx = extractContextTokens(m);
      const configCtx = confEntry ? extractContextTokens(confEntry) : null;
      const upstreamCtx = cacheCtx ?? null;
      return {
        ...m,
        context: configCtx ?? cacheCtx ?? null,
        contextSource: configCtx !== null ? 'config-override' : cacheCtx !== null ? 'models-dev' : 'unknown',
        upstreamContextTokens: upstreamCtx,
        configContext: configCtx,
        overrideConflict: hasOverrideConflict(configCtx, upstreamCtx),
        outputTokens: extractOutputTokens(confEntry),
      };
    });
    const extras = configExtras(new Set(entries.map((m) => m.id))).map((m) => ({
      ...m,
      contextSource: extractContextTokens(m) === null ? 'unknown' : 'config-override',
      configContext: extractContextTokens(m),
      overrideConflict: false,
    }));
    entries.push(...extras);
  }

  const models = entries
    .filter((m) => m.tools !== false)
    .map((m) => ({
      id: `${provider.id}/${m.id}`,
      modelId: m.id,
      provider: provider.id,
      name: m.name || m.id,
      free: Boolean(m.free),
      tools: m.tools !== false,
      context: m.context ?? m.limit?.context ?? m.context_window ?? null,
      contextSource: m.contextSource || 'unknown',
      upstreamContextTokens: m.upstreamContextTokens ?? null,
      configContext: m.configContext ?? null,
      overrideConflict: Boolean(m.overrideConflict),
      outputTokens: m.outputTokens ?? null,
      live: Boolean(m.live) || source === 'live',
      source,
    }));

  return { provider: provider.id, ok: live.ok, status: live.status, source, models, count: models.length };
}

/**
 * Step 3: sync every routable connected provider in parallel (2s per provider),
 * merging live results with cache metadata.
 */
export async function syncAllCatalogs({ providers, discovery, timeoutMs = SYNC_TIMEOUT_MS, fetchImpl = fetch, log = () => {}, cliModels = null, config = null } = {}) {
  const routable = (providers || []).filter((p) => p.connected && p.routable);
  const skipped = (providers || []).filter((p) => p.connected && !p.routable);
  for (const p of skipped) log(`skipping ${p.id}: unsupported wire protocol`);

  // When OpenCode's own catalog is available it decides which models exist.
  const hasCliCatalog = Array.isArray(cliModels) && cliModels.length > 0;
  const allowedByProvider = new Map();
  if (hasCliCatalog) {
    for (const m of cliModels) {
      const bucket = allowedByProvider.get(m.provider) || new Set();
      bucket.add(m.modelId);
      allowedByProvider.set(m.provider, bucket);
    }
    const routableIds = new Set(routable.map((p) => p.id));
    for (const pid of allowedByProvider.keys()) {
      if (!routableIds.has(pid)) log(`${pid}: listed by opencode models but not routable here; skipped`);
    }
  }

  const settled = await Promise.allSettled(
    routable.map((p) =>
      syncProviderCatalog({
        provider: p,
        discovery,
        timeoutMs,
        fetchImpl,
        config,
        // `opencode models` is authoritative for providers it lists; providers
        // it omits (e.g. opencode-go) still fall back to live/cache/config so
        // every connected provider contributes models to /v1/models.
        allowedIds: hasCliCatalog ? allowedByProvider.get(p.id) || null : null,
      }),
    ),
  );

  const models = [];
  const summary = [];
  settled.forEach((r, i) => {
    const pid = routable[i].id;
    if (r.status === 'fulfilled') {
      summary.push({ provider: pid, count: r.value.count, source: r.value.source, ok: r.value.ok, status: r.value.status });
      models.push(...r.value.models);
    } else {
      summary.push({ provider: pid, count: 0, source: 'error', ok: false });
      log(`${pid} catalog sync failed: ${r.reason && r.reason.message}`);
    }
  });

  // Provider order follows its configured priority; free models first within a provider.
  models.sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.free) - Number(a.free) || a.modelId.localeCompare(b.modelId));
  return { models, summary };
}

// ---------------------------------------------------------------------------
// OpenCode itself as the model source of truth (`opencode models`)
// ---------------------------------------------------------------------------

/**
 * Parse `opencode models` output: one `provider/model-id` per line. Tolerant of
 * ANSI colour, blank/notice lines and CRLF. OpenCode only lists models that are
 * enabled and available in the user's installation, so this list already
 * reflects auth.json, opencode.json[c] (incl. enabled/disabled providers),
 * project .env files and models.dev updates.
 */
export function parseOpencodeModelsOutput(text, { providerIds } = {}) {
  const out = [];
  const seen = new Set();
  const known = providerIds ? new Set([...providerIds]) : null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim();
    if (!line || /\s/.test(line)) continue;
    const slash = line.indexOf('/');
    if (slash <= 0 || slash === line.length - 1) continue;
    const provider = line.slice(0, slash);
    const modelId = line.slice(slash + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider)) continue;
    if (known && !known.has(provider)) continue;
    const id = `${provider}/${modelId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, provider, modelId });
  }
  return out;
}

/**
 * Run `opencode models` in the user's working directory so OpenCode resolves
 * its own config, credentials and provider settings. `--refresh` is attempted
 * first when requested; OpenCode versions that do not understand it are
 * retried without the flag. Never throws.
 */
export async function runOpencodeModels({
  binary,
  cwd = process.cwd(),
  refresh = false,
  timeoutMs = 20000,
  env = process.env,
  platform = process.platform,
  spawnImpl = null,
  argv = null,
} = {}) {
  if (!binary) return { ok: false, models: [], error: 'opencode binary not found' };

  // npm installs an extensionless shell shim next to opencode.cmd; resolve it
  // to the .exe/.cmd/.bat variant before spawning.
  const execPath = resolveExecutablePath(binary, platform);

  const exec = (args, ms) =>
    new Promise((resolve) => {
      let child;
      const spawnOpts = {
        cwd,
        env,
        windowsHide: true,
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      try {
        child = spawnSafe(execPath, args, spawnOpts, {
          platform,
          env,
          ...(spawnImpl ? { spawnImpl } : {}),
        });
      } catch (err) {
        resolve({ ok: false, code: null, stdout: '', stderr: '', error: err.message });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        killProcessTree(child, platform);
        done({ ok: false, code: null, stdout, stderr, error: `opencode models timed out after ${ms}ms` });
      }, ms);
      if (timer.unref) timer.unref();
      child.stdout?.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr?.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => done({ ok: false, code: null, stdout, stderr, error: err.message }));
      child.on('close', (code) => done({ ok: code === 0, code, stdout, stderr }));
    });

  const args = argv || (refresh ? ['models', '--refresh'] : ['models']);
  let res = await exec(args, timeoutMs);
  let note = null;
  if (!res.ok && !argv && refresh && /unrecognized flag|unknown (flag|option)|invalid option/i.test(res.stderr || '')) {
    // Older OpenCode builds have no --refresh; its cache is still the truth.
    note = 'opencode models --refresh is not supported by this OpenCode build; using its cached catalog';
    res = await exec(['models'], timeoutMs);
  }

  const models = res.ok ? parseOpencodeModelsOutput(res.stdout) : [];
  const error = res.ok
    ? models.length
      ? null
      : 'opencode models returned no models'
    : res.error || (res.stderr || '').trim().split('\n').filter(Boolean).pop() || `opencode models exited with code ${res.code}`;

  return { ok: Boolean(res.ok) && models.length > 0, models, note, error, code: res.code, raw: res.stdout };
}

// ---------------------------------------------------------------------------
// opencode.json[c] rules: enabled/disabled providers and model allowlists
// ---------------------------------------------------------------------------

/** Normalize OpenCode's provider config into filter rules. */
export function configProviderRules(config = {}) {
  const providers = mergedProviderMap(config);
  const enabled = Array.isArray(config?.enabled_providers) && config.enabled_providers.length
    ? new Set(config.enabled_providers)
    : null;
  const disabled = new Set(Array.isArray(config?.disabled_providers) ? config.disabled_providers : []);
  const allowlist = new Map();
  for (const [pid, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object' || !p.models || typeof p.models !== 'object') continue;
    const ids = Object.keys(p.models).filter((id) => isChatModel(p.models[id] && typeof p.models[id] === 'object' ? p.models[id] : {}));
    if (ids.length) allowlist.set(pid, new Set(ids));
  }
  return { enabled, disabled, allowlist };
}

/**
 * Drop models that OpenCode's config excludes: disabled providers, providers
 * outside enabled_providers, and models outside a provider's configured
 * `models` allowlist (used for the cache fallback; `opencode models` already
 * applies these rules itself).
 */
export function applyConfigFilters(models, config = {}) {
  const { enabled, disabled, allowlist } = configProviderRules(config);
  if (!enabled && !disabled.size && !allowlist.size) return models || [];
  return (models || []).filter((m) => {
    const pid = m.provider || String(m.id || '').split('/')[0];
    if (disabled.has(pid)) return false;
    if (enabled && !enabled.has(pid)) return false;
    const allow = allowlist.get(pid);
    if (allow && !allow.has(m.modelId || m.id)) return false;
    return true;
  });
}

/** Map a configured `provider.<pid>.models` map into catalog entries. */
export function modelsFromProviderConfig(config = {}, pid) {
  const providers = mergedProviderMap(config);
  const entry = providers[pid];
  const map = entry && typeof entry === 'object' ? entry.models : null;
  if (!map || typeof map !== 'object') return [];
  return Object.entries(map)
    .filter(([, m]) => isChatModel(m && typeof m === 'object' ? m : {}))
    .map(([id, m]) => {
      const meta = m && typeof m === 'object' ? m : {};
      const pricing = normalizeFreePricing(meta);
      const context = extractContextTokens(meta);
      return {
        id,
        modelId: id,
        provider: pid,
        name: typeof meta.name === 'string' && meta.name ? meta.name : id,
        free: pricing.known ? pricing.free : isFreeOpencodeModel(id, meta),
        tools: meta.tool_call !== false,
        context,
        contextSource: context === null ? 'unknown' : 'config-override',
        configContext: context,
        upstreamContextTokens: null,
        outputTokens: extractOutputTokens(meta),
        source: 'config',
      };
    });
}

// ---------------------------------------------------------------------------
// Credentials (incl. the opencode-go / opencode shared workspace key)
// ---------------------------------------------------------------------------

/**
 * Credential for one provider. OpenCode Go and Zen share workspace API keys,
 * so a Go route falls back to the `opencode`/`zen` key in auth.json and to the
 * OPENCODE_GO_API_KEY / OPENCODE_API_KEY / OPENCODE_ZEN_API_KEY env vars.
 */
export function resolveProviderCredential({ pid, auth = {}, env = process.env, cacheEntry = null } = {}) {
  const fromAuth = pickSecret(auth[pid]) || findSecretDeep(auth[pid]);
  if (fromAuth) return { token: fromAuth, tokenSource: 'auth.json', source: 'auth.json' };
  const fromEnv = firstEnv(env, envKeyNamesFor(pid, cacheEntry));
  if (fromEnv) return { token: fromEnv, tokenSource: envKeyNamesFor(pid, cacheEntry).find((n) => env[n]), source: 'env' };
  if (pid === 'opencode-go') {
    for (const alt of ['opencode', 'zen', 'opencode-zen']) {
      const t = pickSecret(auth[alt]) || findSecretDeep(auth[alt]);
      if (t) return { token: t, tokenSource: `auth.json:${alt}`, source: `auth.json:${alt}` };
    }
    const names = ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'];
    const t = firstEnv(env, names);
    if (t) return { token: t, tokenSource: names.find((n) => env[n]), source: 'env' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Initial model selection (opencode.json "model" > first active provider)
// ---------------------------------------------------------------------------

/**
 * Pick a sensible default inside one provider: its own model family, models
 * the live endpoint confirmed, general chat/coding names — and never
 * vision/audio/embedding/guardrail specialists as a coding default.
 */
function pickProviderModel(candidates, pid) {
  const SPECIALIST = /(vl|vision|omni|cosmos|audio|tts|whisper|embed|guard|rerank|image|safety|transcribe)/i;
  const CHAT = /(instruct|chat|coder|code|reasoning|nemotron|llama|qwen|glm|deepseek|mistral|gemma|gpt|claude)/i;
  const CODE_COMPLETION = CODE_COMPLETION_MODEL_RE;
  let best = null;
  let bestScore = -Infinity;
  let bestId = '';
  for (const m of candidates) {
    const id = String(m.modelId || m.id || '');
    let score = 0;
    if (id.startsWith(`${pid}/`)) score += 3; // provider's own family
    if (m.live) score += 2; // confirmed by the provider's /models
    if (CHAT.test(id)) score += 1;
    if (SPECIALIST.test(id)) score -= 5;
    if (CODE_COMPLETION.test(id)) score -= 8; // code-completion-only models are poor agent defaults
    const ctx = Number(m.context ?? m.limit?.context ?? m.context_window);
    if (Number.isFinite(ctx) && ctx > 0) score += ctx >= 32768 ? 1 : -1;
    if (m.free) score += 0;
    if (score > bestScore || (score === bestScore && id.localeCompare(bestId) < 0)) {
      bestScore = score;
      bestId = id;
      best = m;
    }
  }
  return best || candidates[0];
}

const contextLabelSlug = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** Real context window for a catalog route, or null when the source has no metadata. */
export function modelContextLimit(models, provider, modelId) {
  const targetProvider = String(provider || '').trim();
  const targetModel = String(modelId || '').trim().replace(/^claude-code\//, '').replace(/\[[^\]]*\]$/, '');
  if (!targetProvider || !targetModel) return null;
  const targetSlug = contextLabelSlug(targetModel);
  // Another provider's catalog can carry the same model id with real limits
  // (e.g. console-freepi/<model> when only opencode/<model> is in models.json).
  const crossProvider = [];
  for (const m of models || []) {
    if (!m) continue;
    const rawId = String(m.modelId || m.id || '');
    const normalized = rawId.replace(/^claude-code\//, '');
    const own = String(m.provider || '').trim();
    const collapsed = normalized.startsWith(`${targetProvider}/`) ? normalized.slice(targetProvider.length + 1) : normalized;
    const bare = own && normalized.startsWith(`${own}/`) ? normalized.slice(own.length + 1) : normalized;
    const idMatch = normalized === targetModel || collapsed === targetModel || bare === targetModel;
    // Display names are frequently turned into slugs by users/config (e.g.
    // "DeepSeek V4.1 Flash 1214 Free" -> deepseek-v4.1-flash-1214-free).
    const nameMatch = !idMatch && targetSlug && contextLabelSlug(m.name) === targetSlug;
    if (!idMatch && !nameMatch) continue;
    const raw = m.context ?? m.context_window ?? m.max_input_tokens ?? m.limit?.context;
    const n = Number(raw);
    const limit = Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
    if (m.provider === targetProvider) {
      if (limit) return limit;
      continue;
    }
    if (limit) crossProvider.push(limit);
  }
  return crossProvider.length ? crossProvider[0] : null;
}

function providerRank(pid) {
  if (pid === 'opencode' || pid === 'zen') return 1000; // free fallback last
  const i = PROVIDER_PRIORITY.indexOf(pid);
  return i === -1 ? 500 : i;
}

/** Strip served (`claude-code/`) and legacy (`claude-ob-`) id prefixes. */
function stripModelIdPrefix(ref) {
  let value = String(ref || '');
  while (value.startsWith('claude-code/')) value = value.slice('claude-code/'.length);
  if (value.startsWith('claude-ob-')) value = value.slice('claude-ob-'.length);
  return value;
}

function expandAlias(ref, aliases) {
  const name = String(ref).trim();
  const entries = aliases || {};
  const key = Object.hasOwn(entries, name) ? name : name.toLowerCase();
  if (!Object.hasOwn(entries, key)) return { key: name, target: name };
  const { provider, modelId } = entries[key];
  return { key, target: `${provider}/${modelId}` };
}

function modelSelectionHint(models, providerIds) {
  const providers = models.length ? [...new Set(models.map((m) => m.provider))] : [...(providerIds || [])];
  const examples = models.slice(0, 5).map((m) => `${m.provider}/${m.modelId || m.id}`);
  return [
    `Available providers: ${providers.join(', ') || '(none)'}. Models: ${examples.join(', ') || '(none)'}.`,
    'Check the spelling and --provider with `openbridge --list` or connect the provider with `opencode auth login`.',
  ].join('\n');
}

export function selectInitialModel({
  models = [], config = {}, providerIds = null, modelOverride = null, persistedModel = null,
  preferFavorites = false, favorites = null, aliases = null, overrideSource = '--model flag', preview = false,
} = {}) {
  const list = (models || []).filter((m) => m && m.tools !== false);
  const routable = providerIds ? new Set(providerIds) : null;
  const routableOf = (pid) => !routable || routable.has(pid);
  const idOf = (m) => m.modelId || m.id;
  const serves = (provider, modelId) => list.some((m) => m.provider === provider && idOf(m) === modelId);

  const resolve = (ref, source) => {
    let raw = stripModelIdPrefix(String(ref || '').trim());
    const bracket = raw.indexOf('[');
    if (bracket > 0) raw = raw.slice(0, bracket).trim();
    if (!raw) return null;
    const slash = raw.indexOf('/');
    const provider = slash > 0 ? raw.slice(0, slash) : null;
    const modelId = slash > 0 ? raw.slice(slash + 1) : raw;
    if (!modelId) return null;
    if (provider) {
      if (!routableOf(provider)) return null;
      if (serves(provider, modelId)) return { provider, modelId, source };
      // Served ids collapse a doubled provider segment (nvidia's raw
      // `nvidia/nemotron-...` becomes `claude-code/nvidia/nemotron-...`);
      // restore the exact raw upstream id when that model is in the catalog.
      const expanded = `${provider}/${modelId}`;
      if (serves(provider, expanded)) return { provider, modelId: expanded, source };
      return null;
    }
    const owners = [...new Set(list.filter((m) => idOf(m) === modelId).map((m) => m.provider))].filter(routableOf);
    if (!owners.length) return null;
    owners.sort((a, b) => providerRank(a) - providerRank(b));
    return { provider: owners[0], modelId, source };
  };

  if (modelOverride) {
    const { key, target } = expandAlias(modelOverride, aliases);
    const explicit = resolve(target, overrideSource);
    if (explicit) return { ...explicit, explicit: true, matchedRef: key };
    if (!preview) {
      throw new OpenBridgeError(`Cannot resolve ${overrideSource} ${JSON.stringify(modelOverride)}.`, {
        code: 'MODEL_NOT_AVAILABLE', hint: modelSelectionHint(list, providerIds),
      });
    }
  }
  if (!list.length) return null;

  // 2. the user's last /model pick (openbridge's own state file)
  const remembered = resolve(persistedModel, 'saved /model selection');
  if (remembered) return remembered;

  // 3. opencode.json[c] "model"
  const configured = typeof config?.model === 'string' ? resolve(config.model, 'opencode.json "model"') : null;
  if (configured) return configured;

  // 4. opt-in favorite model if routable
  if (preferFavorites && Array.isArray(favorites) && favorites.length) {
    for (const f of favorites) {
      const ref = typeof f === 'string' ? f : f && f.provider && f.modelId ? `${f.provider}/${f.modelId}` : null;
      const hit = ref ? resolve(ref, 'favorite model') : null;
      if (hit) return hit;
    }
  }

  // 5. best model of the highest-ranked active provider
  const byProvider = new Map();
  for (const m of list) {
    if (!routableOf(m.provider)) continue;
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  }
  const ranked = [...byProvider.keys()].sort((a, b) => providerRank(a) - providerRank(b) || a.localeCompare(b));
  if (!ranked.length) return null;
  // A completion-only model is never an agent default, even with one provider.
  // When none remains, return null so the CLI reports "(none resolved)".
  for (const pid of ranked) {
    const best = pickProviderModel(byProvider.get(pid), pid);
    if (CODE_COMPLETION_MODEL_RE.test(String(idOf(best) || ''))) continue;
    return { provider: pid, modelId: idOf(best), source: `first model from ${pid}` };
  }
  return null;
}

export function selectSmallModel({
  models = [], config = {}, providerIds = null, fallback = null, aliases = null,
  modelOverride = null, overrideSource = '--haiku-model flag', allProviderIds = null, preview = false,
} = {}) {
  if (modelOverride) {
    const qualified = splitModelRef(expandAlias(modelOverride, aliases).target, allProviderIds);
    const picked = selectInitialModel({
      models, providerIds: qualified ? allProviderIds : providerIds, modelOverride, overrideSource, aliases, preview,
    });
    if (picked?.explicit) return picked;
  }
  const bg = aliases?.background || aliases?.haiku;
  if (bg?.provider && bg?.modelId) return { provider: bg.provider, modelId: bg.modelId, source: 'aliases' };
  const ref = (typeof bg === 'string' && bg) || [config?.background_model, config?.backgroundModel, config?.small_model, config?.smallModel].find((v) => typeof v === 'string');
  const hit = ref ? selectInitialModel({ models, config: { model: ref }, providerIds }) : null;
  return hit ? { provider: hit.provider, modelId: hit.modelId, source: 'opencode.json "small_model"' } : fallback;
}

export function resolveModelAliases({ aliases = null, config = {}, env = process.env, models = [], providerIds = null, aliasMap = null } = {}) {
  for (const [k, v] of [['"aliases" config', config?.aliases], ['"aliases" option', aliases]]) {
    if (v != null && (typeof v !== 'object' || Array.isArray(v))) throw new OpenBridgeError(`Invalid ${k}: expected an object.`, { code: 'INVALID_ALIAS_CONFIG' });
  }
  let envAliases = {};
  const rawEnv = firstEnv(env, ['OPENBRIDGE_ALIASES']);
  if (rawEnv && rawEnv.startsWith('{')) {
    try { envAliases = JSON.parse(rawEnv); } catch { envAliases = null; }
    if (!envAliases || typeof envAliases !== 'object' || Array.isArray(envAliases)) throw new OpenBridgeError('Invalid OPENBRIDGE_ALIASES env.', { code: 'INVALID_ALIAS_CONFIG' });
  } else if (rawEnv) {
    for (const item of rawEnv.split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = item.indexOf('=');
      if (eq <= 0 || eq === item.length - 1) throw new OpenBridgeError(`Invalid OPENBRIDGE_ALIASES entry "${item}".`, { code: 'INVALID_ALIAS_CONFIG' });
      envAliases[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
    }
  }
  const resolved = {}, routable = providerIds ? new Set(providerIds) : null;
  const chat = models.length ? models.filter((m) => m && m.tools !== false && (!routable || routable.has(m.provider))) : null;
  for (const [rawKey, rawTarget] of Object.entries({ ...(config?.aliases || {}), ...envAliases, ...(aliases || {}) })) {
    const key = String(rawKey || '').trim(), ref = rawTarget?.provider && rawTarget?.modelId ? `${rawTarget.provider}/${rawTarget.modelId}` : typeof rawTarget === 'string' ? rawTarget.trim() : '';
    if (!key || !ref) throw new OpenBridgeError(`Invalid alias "${rawKey}": expected non-empty name and target.`, { code: 'INVALID_ALIAS_CONFIG' });
    const norm = stripModelIdPrefix(ref);
    let hit = aliasMap?.get(ref) || aliasMap?.get(norm) || aliasMap?.get(`claude-code/${norm}`) || null;
    if (hit && routable && !routable.has(hit.provider)) hit = null;
    if (!hit && chat) {
      const s = norm.indexOf('/'), p = s > 0 ? norm.slice(0, s) : null, id = s > 0 ? norm.slice(s + 1) : norm;
      const f = p ? chat.find((m) => m.provider === p && ((m.modelId || m.id) === id || (m.modelId || m.id) === `${p}/${id}`)) : chat.filter((m) => (m.modelId || m.id) === id).sort((a, b) => providerRank(a.provider) - providerRank(b.provider))[0];
      if (f) hit = { provider: f.provider, modelId: f.modelId || f.id };
    } else if (!hit) hit = splitModelRef(ref, routable);
    if (!hit) throw new OpenBridgeError(`Alias "${key}" target "${ref}" not found in connected catalog.`, {
      code: 'INVALID_ALIAS_TARGET', hint: modelSelectionHint(chat || [], providerIds),
    });
    resolved[key] = { provider: hit.provider, modelId: hit.modelId };
  }
  return resolved;
}

/** Split `provider/model-id` (or a served discovery id) into a route. */
export function splitModelRef(modelId, providerIds) {
  const ref = stripModelIdPrefix(String(modelId || '').trim());
  const slash = ref.indexOf('/');
  if (slash > 0 && providerIds) {
    const provider = ref.slice(0, slash);
    const rest = ref.slice(slash + 1);
    if (providerIds.has ? providerIds.has(provider) : providerIds.includes(provider)) {
      return { provider, modelId: rest };
    }
  }
  return null;
}

/** Installation guide for step 1 (OpenCode missing). */
export function installationGuide(discovery) {
  return [
    'OpenCode is not installed (no `opencode` binary on PATH and no OpenCode config found).',
    '',
    'Install it first:',
    '  npm  i -g opencode-ai          # or: brew install opencode',
    '  curl -fsSL https://opencode.ai/install | bash',
    '  https://opencode.ai/docs        # all installers',
    '',
    'Then sign in once (connects your providers):',
    '  opencode auth login',
    '',
    `Searched: ${(discovery?.dirs?.config || []).join(', ') || '(no candidates)'}`,
  ].join('\n');
}

/** Guidance when OpenCode is installed but no provider is connected. */
export function noProvidersGuide(discovery) {
  const dbStatus = discovery?.dbAuthStatus, dbPath = discovery?.dbPath;
  const lead = dbStatus === 'sqlite-unavailable'
    ? `No connected providers found (opencode.db exists at ${dbPath}, but Node ${process.versions.node} lacks node:sqlite).`
    : dbStatus === 'parse-error'
      ? `No connected providers found (failed to parse opencode.db at ${dbPath}${discovery?.dbAuthError ? `: ${discovery.dbAuthError}` : ''}).`
      : 'No connected providers found (auth.json has no usable credentials and no provider env keys are set).';
  const dbHint = dbStatus === 'sqlite-unavailable'
    ? ['To read opencode.db offline, upgrade to Node.js >=22.5.0 (or start the live OpenCode service, use auth.json, or export a provider key).', '']
    : dbStatus === 'parse-error'
      ? ['Repair or re-authenticate opencode.db (`opencode auth login`), or export a provider key.', '']
      : [];
  return [
    lead,
    '',
    ...dbHint,
    'Connect at least one provider:',
    '  opencode auth login            # sign in to OpenCode / Zen, or connect a provider',
    '',
    'Or export a provider key directly, e.g.:',
    '  OPENCODE_ZEN_API_KEY, OPENROUTER_API_KEY, NVIDIA_API_KEY, GOOGLE_API_KEY',
    '',
    `auth.json: ${discovery?.authPath || '(not found)'}`,
    ...(dbPath ? [`opencode.db: ${dbPath} (${dbStatus || 'found'}${discovery?.dbAuthError ? `: ${discovery.dbAuthError}` : ''})`] : []),
    `config: ${discovery?.configPath || '(not found)'}`,
  ].join('\n');
}


// ---------------------------------------------------------------------------
// Free-tier public lane + local `opencode serve` bridge
// ---------------------------------------------------------------------------

function toFinitePriceNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Normalize free-tier pricing from a model/catalog metadata object.
 *
 * Handles flat and nested `pricing`/`cost` shapes and string/numeric zeroes:
 * - flat:    { pricing: { input, output } } / { prompt, completion } / { input_price, output_price }
 * - nested:  { cost: { text: { input: { price }, output: { price } } } }
 * - direct:  { price: 0 } (legacy/simple shape)
 *
 * Returns `{ known, free }` where `known` means pricing metadata was present
 * and parseable. When `known` is true, `free` is the authoritative answer and
 * name-based heuristics must not override it.
 */
function pricingObjectInfo(pricing) {
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
    return { known: false, free: false };
  }
  const input = toFinitePriceNumber(
    pricing.input ?? pricing.prompt ?? pricing.input_price ?? pricing.text?.input?.price
  );
  const output = toFinitePriceNumber(
    pricing.output ?? pricing.completion ?? pricing.output_price ?? pricing.text?.output?.price
  );
  if (input === null && output === null) return { known: false, free: false };
  return { known: true, free: input === 0 && output === 0 };
}

export function normalizeFreePricing(meta = {}) {
  if (!meta || typeof meta !== 'object') return { known: false, free: false };

  // Direct legacy price field (e.g. { price: 0 }).
  if (Object.prototype.hasOwnProperty.call(meta, 'price')) {
    const direct = toFinitePriceNumber(meta.price);
    if (direct !== null) return { known: true, free: direct === 0 };
  }

  const pricing = meta.pricing ?? meta.cost;
  if (Array.isArray(pricing)) {
    // The OpenCode service exposes cost as an array of variant pricing records
    // (e.g. [{ input: 0, output: 0, cache: ... }]). All parseable entries must
    // be zero for the model to be free.
    const parsed = pricing.map(pricingObjectInfo).filter((entry) => entry.known);
    if (!parsed.length) return { known: false, free: false };
    return { known: true, free: parsed.every((entry) => entry.free) };
  }
  return pricingObjectInfo(pricing);
}

/**
 * True for OpenCode free-tier models.
 *
 * Pricing metadata is authoritative when present (flat/nested pricing or cost,
 * string or numeric zeroes). Name-based heuristics (`-free` / `big-pickle`)
 * are only a documented fallback for catalog entries that expose no pricing.
 */
export function isFreeOpencodeModel(modelId, meta = {}) {
  const id = String(modelId || '').toLowerCase();
  if (!id && !(meta && typeof meta === 'object')) return false;
  if (meta && meta.free === true) return true;

  const pricing = normalizeFreePricing(meta);
  if (pricing.known) return pricing.free;
  // An explicit non-free flag from a normalized catalog is authoritative when
  // no pricing metadata is available (so a paid `*-free` id is not misrouted).
  if (meta && meta.free === false) return false;

  if (!id) return false;
  // Documented fallback: some catalogs expose free-tier models only by name
  // (no pricing metadata). Do not use when pricing metadata is present.
  if (id === 'big-pickle') return true;
  if (/(^|[-_/])free([-_/]|$)/.test(id)) return true;
  return false;
}

let cachedCliVersion = null;

/** `opencode --version`, cached for the process; falls back to "latest". */
export function detectOpencodeCliVersion({ binary, env = process.env, platform = process.platform } = {}) {
  if (cachedCliVersion !== null) return cachedCliVersion;
  cachedCliVersion = 'latest';
  if (!binary) return cachedCliVersion;
  try {
    const exe = resolveExecutablePath(binary, platform);
    // spawnSyncSafe invokes .cmd/.bat shims via cmd.exe /d /s /c with
    // shell:false, avoiding Node's DEP0190 stdin/deprecation warning.
    const res = spawnSyncSafe(
      exe,
      ['--version'],
      { encoding: 'utf8', timeout: 15000, env, windowsHide: true },
      { platform, env },
    );
    const raw = `${res.stdout || ''}${res.stderr || ''}`.trim();
    const m = raw.match(/v?\d+\.\d+\.\d+[\w.+-]*/);
    if (m) cachedCliVersion = m[0].startsWith('v') ? m[0] : `v${m[0]}`;
  } catch {
    /* keep "latest" */
  }
  return cachedCliVersion;
}

/** Reset the version/... caches (tests). */
export function resetOpencodeCaches() {
  cachedCliVersion = null;
  liveCatalogCache = null;
  stateCache.clear();
}

const SERVER_STDERR_TAIL_MAX = 4096;

/**
 * Start a headless `opencode serve` (once per openbridge session) and resolve
 * with its base URL + password. `close()` kills the whole process tree.
 *
 * After startup the child's stdout/stderr stay attached and are drained: a
 * `--print-logs` child must never block on a full pipe. stdout is discarded
 * (the startup password never lingers in memory) and stderr keeps a bounded
 * tail for failure diagnostics. The returned object exposes `pid`, `exited`,
 * `exitCode`, `exitSignal`, `stderrTail`, `close()` and `onExit(fn)`.
 */
export function startOpencodeServer({ binary, env = process.env, platform = process.platform, spawnImpl = null, timeoutMs = 30000, signal = null, log = () => {}, bridgeUrl = '', bridgeExtraConfig = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OpenBridgeError('opencode serve startup aborted', { code: 'SERVER_ABORTED' }));
      return;
    }
    if (!binary) {
      reject(new OpenBridgeError('The opencode binary is required for the local server fallback.', { code: 'NO_OPENCODE_BINARY' }));
      return;
    }
    // Register the local MCP tool bridge (and its restricted agent) in the
    // serve child's config so OpenCode can expose Claude Code's tools to the
    // model natively. The user's own OPENCODE_CONFIG_CONTENT is merged, never
    // replaced; when it cannot be parsed the bridge is skipped and the
    // prompt-tag tool fallback still applies.
    let childEnv = env;
    if (bridgeUrl) {
      const merged = mergeServeBridgeConfigContent(env?.OPENCODE_CONFIG_CONTENT, bridgeUrl, bridgeExtraConfig);
      if (merged.ok) {
        childEnv = { ...env, OPENCODE_CONFIG_CONTENT: merged.content };
      } else {
        log(`[openbridge] serve tool bridge disabled: ${merged.reason}`);
      }
    }
    const exe = resolveExecutablePath(binary, platform);
    let child;
    try {
      child = spawnSafe(
        exe,
        ['serve', '--hostname', '127.0.0.1', '--port', '0', '--print-logs'],
        { env: childEnv, windowsHide: true, detached: platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] },
        { platform, env: childEnv, ...(spawnImpl ? { spawnImpl } : {}) },
      );
    } catch (err) {
      reject(new OpenBridgeError(`Could not start \`opencode serve\`: ${err.message}`, { code: 'SERVER_SPAWN_FAILED' }));
      return;
    }

    let buffer = '';
    let settled = false;
    let timer = null;
    let onAbort = null;
    let closeRequested = false;
    let stderrTail = '';
    const exitListeners = [];
    const server = {
      url: '',
      password: '',
      pid: child.pid,
      exited: false,
      exitCode: null,
      exitSignal: null,
      stderrTail: '',
      onExit(fn) {
        if (typeof fn !== 'function') return () => {};
        if (server.exited) {
          try {
            fn({ code: server.exitCode, signal: server.exitSignal, stderrTail: server.stderrTail });
          } catch {
            /* listener error ignored */
          }
          return () => {};
        }
        exitListeners.push(fn);
        return () => {
          const idx = exitListeners.indexOf(fn);
          if (idx >= 0) exitListeners.splice(idx, 1);
        };
      },
      close: () => {
        if (closeRequested || server.exited) return;
        closeRequested = true;
        killProcessTree(child, platform);
      },
    };
    const appendStderrTail = (text) => {
      if (!text) return;
      stderrTail = `${stderrTail}${text}`.slice(-SERVER_STDERR_TAIL_MAX);
      server.stderrTail = stderrTail;
    };
    const stopReading = () => {
      child.stdout?.removeListener('data', onStdout);
      child.stderr?.removeListener('data', onStderr);
      if (onAbort && signal?.removeEventListener) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stopReading();
      buffer = '';
      reject(err);
    };
    const markExited = (code, signal, detail) => {
      if (server.exited) return;
      server.exited = true;
      server.exitCode = typeof code === 'number' ? code : null;
      server.exitSignal = signal || null;
      if (detail) appendStderrTail(detail);
      const event = { code: server.exitCode, signal: server.exitSignal, stderrTail: server.stderrTail };
      for (const fn of exitListeners.splice(0)) {
        try {
          fn(event);
        } catch {
          /* listener error ignored */
        }
      }
    };
    const maybeReady = () => {
      if (settled) return;
      const urlMatch = buffer.match(/server listening on (http:\/\/\S+)/i);
      const pwMatch = buffer.match(/server password (\S+)/i);
      if (!urlMatch || !pwMatch) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort && signal?.removeEventListener) signal.removeEventListener('abort', onAbort);
      buffer = '';
      server.url = urlMatch[1].replace(/\/+$/, '');
      server.password = pwMatch[1];
      // Keep the data listeners attached so the child's logs are drained for
      // the rest of its life; stdout is discarded, stderr keeps a bounded tail.
      resolve(server);
    };
    const onStdout = (chunk) => {
      const text = chunk.toString();
      if (settled) return; // drained after readiness, intentionally not retained
      buffer += text;
      maybeReady();
    };
    const onStderr = (chunk) => {
      const text = chunk.toString();
      appendStderrTail(text);
      if (settled) return; // drained after readiness into the bounded tail
      buffer += text;
      maybeReady();
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.on('error', (err) => {
      if (!settled) {
        fail(new OpenBridgeError(`opencode serve failed: ${err.message}`, { code: 'SERVER_SPAWN_FAILED' }));
        return;
      }
      markExited(null, null, `opencode serve error: ${err.message}\n`);
    });
    child.on('exit', (code, signal) => {
      if (!settled) {
        fail(new OpenBridgeError(`opencode serve exited early (code ${code}${signal ? `, signal ${signal}` : ''})`, { code: 'SERVER_EXITED' }));
        return;
      }
      markExited(code, signal);
    });

    timer = setTimeout(() => {
      killProcessTree(child, platform);
      fail(new OpenBridgeError(`opencode serve did not report a URL within ${timeoutMs}ms`, { code: 'SERVER_TIMEOUT' }));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    if (signal) {
      onAbort = () => {
        killProcessTree(child, platform);
        fail(new OpenBridgeError('opencode serve startup aborted', { code: 'SERVER_ABORTED' }));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    log('[openbridge] started local opencode serve for the free-model fallback');
  });
}

export function killProcessTree(child, platform = process.platform, { graceMs = 1500, killImpl = process.kill, spawnImpl = null } = {}) {
  try {
    if (!child || child.exitCode != null || child.signalCode != null) return;
    const fallbackKill = (sig = 'SIGKILL') => {
      try {
        if (child.exitCode == null && child.signalCode == null) child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    if (platform === 'win32') {
      if (!child.pid) {
        fallbackKill('SIGKILL');
        return;
      }
      let killer;
      try {
        killer = spawnSafe(
          'taskkill',
          ['/pid', String(child.pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true },
          { platform, ...(spawnImpl ? { spawnImpl } : {}) },
        );
      } catch {
        fallbackKill('SIGKILL');
        return;
      }
      killer?.on?.('error', () => fallbackKill('SIGKILL'));
      killer?.on?.('exit', (code) => {
        if (code && code !== 0) fallbackKill('SIGKILL');
      });
      return;
    }

    const sendGroupOrChild = (sig) => {
      if (child.pid) {
        try {
          killImpl(-child.pid, sig);
          return;
        } catch {
          /* not a process group leader or already gone */
        }
      }
      fallbackKill(sig);
    };
    sendGroupOrChild('SIGTERM');
    const escalate = setTimeout(() => {
      if (child.exitCode != null || child.signalCode != null) return;
      sendGroupOrChild('SIGKILL');
    }, graceMs);
    if (typeof escalate.unref === 'function') escalate.unref();
    const cancel = () => clearTimeout(escalate);
    child.once?.('exit', cancel);
    child.once?.('close', cancel);
  } catch {
    /* best effort */
  }
}

/** Basic auth ("opencode:<password>") used by the local serve API. */
function serveHeaders(password) {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
    'content-type': 'application/json',
    accept: 'application/json',
  };
}

const CLAUDE_CONTROL_TAGS = [
  'local-command-caveat',
  'command-name',
  'command-message',
  'local-command-stdout',
];
const CLAUDE_COMMAND_ARGS_BLOCK_RE = /<command-args\b[^>]*>[\s\S]*?<\/command-args>/gi;
const CLAUDE_COMMAND_ARGS_RE = /<command-args\b[^>]*>([\s\S]*?)<\/command-args>/gi;
const CLAUDE_CONTROL_BLOCK_RE = new RegExp(
  `<(${CLAUDE_CONTROL_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?<\\/\\1>`,
  'gi',
);
const CLAUDE_CONTROL_TAG_ONLY_RE = new RegExp(`</?(?:${[...CLAUDE_CONTROL_TAGS, 'command-args'].join('|')})\\b[^>]*>`, 'gi');
const SERVE_BRIDGE_PROMPT =
  'You are a helpful coding assistant answering through OpenBridge, the gateway between Claude Code and OpenCode. Follow the conversation history and the latest user request.';
const SERVE_TEXT_ONLY_PROMPT =
  'No client tools are available for this request. Reply directly in plain text and do not call any OpenCode built-in tools.';
const DEFAULT_SERVE_PROMPT_MAX_CHARS = 64000;
const SERVE_REMINDER_MAX_CHARS = 4000;
const SERVE_TOOL_CALL_OPEN = '<openbridge_tool_call>';
const SERVE_TOOL_CALL_CLOSE = '</openbridge_tool_call>';

/** Resolve the serve prompt character budget (env override, bounded). */
function servePromptMaxChars(options = {}) {
  const raw =
    options && Number.isFinite(options.maxChars)
      ? options.maxChars
      : process.env.OPENBRIDGE_SERVE_PROMPT_MAX_CHARS;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 512) return Math.min(240000, Math.floor(n));
  return DEFAULT_SERVE_PROMPT_MAX_CHARS;
}

/** Keep the beginning and end of an oversized block with an explicit marker. */
function truncateMiddle(text, maxChars) {
  const value = String(text || '');
  if (!maxChars || value.length <= maxChars) return value;
  const marker = '\n[...truncated...]\n';
  if (maxChars <= marker.length + 2) return value.slice(0, Math.max(0, maxChars));
  const remaining = maxChars - marker.length;
  const head = Math.ceil(remaining * 0.65);
  const tail = remaining - head;
  return value.slice(0, head) + marker + (tail > 0 ? value.slice(-tail) : '');
}

/** Remove Claude Code local-command wrappers while preserving prompt-bearing /command args. */
function stripClaudeControlBlocks(text) {
  if (typeof text !== 'string' || !text) return '';
  let value = text;
  const localCommandEcho = /<local-command-stdout\b/i.test(value);
  if (localCommandEcho) {
    value = value.replace(CLAUDE_COMMAND_ARGS_BLOCK_RE, '');
  } else if (value.includes('<command-args')) {
    value = value.replace(CLAUDE_COMMAND_ARGS_RE, (_, inner) => {
      const args = String(inner || '').trim();
      return args ? `\n${args}\n` : '';
    });
  }
  return value
    .replace(CLAUDE_CONTROL_BLOCK_RE, '')
    .replace(CLAUDE_CONTROL_TAG_ONLY_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/** Extract visible system text from an Anthropic system field. */
function anthropicSystemText(system) {
  if (typeof system === 'string') return system.trim();
  if (!Array.isArray(system)) return '';
  return system
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((part) => part && part.trim())
    .join('\n\n')
    .trim();
}

/** Client tools that can be advertised to the serve-lane model for this request. */
function serveEnabledTools(body) {
  const tools = Array.isArray(body?.tools)
    ? body.tools.filter((t) => t && typeof t.name === 'string' && t.name.trim())
    : [];
  if (!tools.length) return [];
  const choice = body?.tool_choice;
  if (choice === 'none' || (choice && typeof choice === 'object' && choice.type === 'none')) return [];
  return tools.map((t) => ({
    name: t.name.trim(),
    description: typeof t.description === 'string' ? t.description : '',
    input_schema:
      t.input_schema && typeof t.input_schema === 'object' && !Array.isArray(t.input_schema)
        ? t.input_schema
        : { type: 'object', properties: {} },
  }));
}

/** JSON description of available tools, shrinking descriptions/schemas to fit the budget. */
function serializeServeToolsForPrompt(tools, maxChars) {
  const fits = (value) => value.length <= maxChars;
  for (const descriptionLimit of [600, 240, 100, 0]) {
    const listed = tools.map((t) => {
      const entry = { name: t.name };
      if (descriptionLimit > 0 && t.description) {
        entry.description =
          t.description.length > descriptionLimit
            ? `${t.description.slice(0, descriptionLimit)}…`
            : t.description;
      }
      entry.input_schema = t.input_schema;
      return entry;
    });
    const text = JSON.stringify(listed);
    if (fits(text)) return text;
  }
  const minimalSchemas = JSON.stringify(tools.map((t) => ({ name: t.name, input_schema: t.input_schema })));
  if (fits(minimalSchemas)) return minimalSchemas;
  const objectSchemas = JSON.stringify(
    tools.map((t) => ({ name: t.name, input_schema: { type: 'object', properties: {} } })),
  );
  if (fits(objectSchemas)) return objectSchemas;
  const namesOnly = JSON.stringify(tools.map((t) => t.name));
  if (fits(namesOnly)) return namesOnly;
  const kept = [];
  for (const t of tools) {
    const next = JSON.stringify([...kept, t.name]);
    if (!fits(next)) break;
    kept.push(t.name);
  }
  return JSON.stringify(kept);
}

/** Instructions that let the model call Claude Code's tools via tagged JSON. */
function serveToolSection(tools, toolChoice, maxChars) {
  let choiceNote = '';
  if (toolChoice === 'any' || toolChoice === 'required' || (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'any')) {
    choiceNote = 'You must call at least one tool before finishing.';
  } else if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'tool' && toolChoice.name) {
    choiceNote = `You must call the tool named "${toolChoice.name}".`;
  } else if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'auto') {
    choiceNote = 'Use a tool when it helps answer the request; otherwise answer directly.';
  }
  const intro = [
    '## Client tools (Claude Code)',
    'You can call the Claude Code tools listed below. To call a tool, end your reply with one tag per call using exactly this format:',
    `${SERVE_TOOL_CALL_OPEN}{"name":"TOOL_NAME","input":{...}}${SERVE_TOOL_CALL_CLOSE}`,
    'The client executes the tool and sends the result back in the next user turn. Do not invent tool results, do not execute shell commands yourself, and do not call OpenCode built-in tools.',
    'When a tool is needed, emit the tag(s) immediately — at most one short line of narration before them — and end your reply there; do not write the final answer or a long plan before calling the tool.',
    choiceNote,
    'Available tools (JSON):',
  ]
    .filter(Boolean)
    .join('\n');
  const remaining = Math.max(256, maxChars - intro.length - 2);
  return `${intro}\n${serializeServeToolsForPrompt(tools, remaining)}`;
}

/** Text content of a tool_result block (text blocks and image placeholders). */
function serveToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && part.type === 'text' && typeof part.text === 'string') return part.text;
        if (part && part.type === 'image') return '[image attachment omitted]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }
  return '';
}

const INLINE_SYSTEM_MESSAGE_ROLES = new Set(['system', 'developer', 'context']);

function inlineMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/**
 * Claude Code sends mid-conversation reminders as `role: "system"` entries in
 * `messages[]` (today's date, invoked skills, auto-mode notes). The serve-lane
 * prompt is plain text, so a trailing system notice would otherwise become the
 * last `User:` block and models would answer the notice instead of the user's
 * message (observed: the user's "2" was ignored because the trailing skills
 * notice came last). Keep each inline system reminder as a separate,
 * independently capped `<system-reminder>` block placed before its user turn,
 * so the user's own text stays last and a huge reminder can never displace the
 * user instruction during prompt fitting.
 */
function foldInlineSystemMessagesForServe(messages) {
  const list = Array.isArray(messages) ? messages.map((m) => (m && typeof m === 'object' ? m : null)) : [];
  const notes = new Map();
  const consumed = new Set();
  const roleOf = (m) => String(m?.role || '').toLowerCase();
  const isUserAt = (i) => Boolean(list[i]) && roleOf(list[i]) === 'user';
  let seenConversationTurn = false; // any user/assistant entry seen so far
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m) continue;
    const role = roleOf(m);
    if (role === 'user' || role === 'assistant') seenConversationTurn = true;
    if (!INLINE_SYSTEM_MESSAGE_ROLES.has(role)) continue;
    // Leading system entries stay as their own System block.
    if (!seenConversationTurn) continue;
    const text = inlineMessageText(m.content).trim();
    consumed.add(i);
    if (!text) continue;
    let target = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = list[j];
      if (!prev) continue;
      if (roleOf(prev) === 'assistant') break;
      if (isUserAt(j)) { target = j; break; }
    }
    if (target === -1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (isUserAt(j)) { target = j; break; }
      }
    }
    if (target === -1) {
      for (let j = i - 1; j >= 0; j -= 1) {
        if (isUserAt(j)) { target = j; break; }
      }
    }
    if (target === -1) {
      consumed.delete(i);
      continue;
    }
    const arr = notes.get(target) || [];
    arr.push(text);
    notes.set(target, arr);
  }
  const out = [];
  list.forEach((m, i) => {
    if (!m || consumed.has(i)) return;
    const extra = notes.get(i);
    if (extra && extra.length) {
      const combined = truncateMiddle(extra.join('\n\n'), SERVE_REMINDER_MAX_CHARS).trim();
      if (combined) {
        out.push({
          role: 'system',
          content: [{ type: 'text', text: `<system-reminder>\n${combined}\n</system-reminder>` }],
        });
      }
    }
    out.push(m);
  });
  return out;
}

/** Serialize one Anthropic message into one transcript entry. */
function serveTranscriptEntry(msg) {
  const rawRole = String(msg?.role || 'user').toLowerCase();
  const role = rawRole === 'assistant' ? 'assistant' : rawRole === 'user' ? 'user' : 'system';
  const parts = [];
  const addText = (raw) => {
    const text = role === 'user' ? stripClaudeControlBlocks(raw) : String(raw || '').trim();
    if (text) parts.push(text);
  };
  if (typeof msg?.content === 'string') {
    addText(msg.content);
  } else if (Array.isArray(msg?.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        if (typeof block.text === 'string') addText(block.text);
      } else if (block.type === 'image') {
        parts.push('[image attachment omitted]');
      } else if (block.type === 'tool_use') {
        const name = typeof block.name === 'string' && block.name ? block.name : 'unknown_tool';
        let input = '{}';
        try {
          input = JSON.stringify(block.input ?? {});
        } catch {
          /* keep empty object */
        }
        const id = typeof block.id === 'string' && block.id ? ` (${block.id})` : '';
        parts.push(`[Assistant called tool ${name}${id}]\n${input}`);
      } else if (block.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' && block.tool_use_id ? ` (${block.tool_use_id})` : '';
        const error = block.is_error ? ' error' : '';
        const result = serveToolResultText(block.content).trim();
        parts.push(`[Tool result${id}${error}]\n${result || '(empty)'}`);
      }
    }
  }
  if (!parts.length) return '';
  const label = role === 'assistant' ? 'Assistant' : role === 'system' ? 'System' : 'User';
  return `${label}:\n${parts.join('\n')}`;
}

/** Keep the newest transcript entries and fit inside maxChars. */
function fitServePromptDetailed(header, entries, maxChars) {
  const sep = '\n\n';
  const cleanHeader = header ? String(header).trim() : '';
  const cleanEntries = entries.filter(Boolean);
  if (!cleanHeader && cleanEntries.length === 1) {
    const single = cleanEntries[0];
    const clipped = single.length > maxChars;
    return {
      prompt: clipped ? single.slice(0, maxChars) : single,
      newestUserTrimmed: clipped,
      omitted: false,
      headerClipped: false,
    };
  }
  const headerBlock = cleanHeader;
  const headerCost = headerBlock ? headerBlock.length + sep.length : 0;
  if (headerCost >= maxChars) {
    return {
      prompt: headerBlock.slice(0, maxChars),
      newestUserTrimmed: cleanEntries.length > 0,
      omitted: cleanEntries.length > 0,
      headerClipped: true,
    };
  }
  const available = maxChars - headerCost;
  const kept = [];
  let used = 0;
  let newestUserTrimmed = false;
  for (let i = cleanEntries.length - 1; i >= 0; i -= 1) {
    const entry = cleanEntries[i];
    const cost = entry.length + (kept.length ? sep.length : 0);
    if (used + cost <= available) {
      kept.unshift(entry);
      used += cost;
      continue;
    }
    if (!kept.length) {
      const room = Math.max(0, available);
      if (room > 1) {
        newestUserTrimmed = entry.length > room;
        kept.unshift(newestUserTrimmed ? `${entry.slice(0, room - 1)}…` : entry);
      } else {
        newestUserTrimmed = entry.length > 0;
      }
      used = room;
    }
    break;
  }
  const omitted = kept.length < cleanEntries.length ? '[...earlier conversation omitted to fit the context budget...]' : '';
  const body = [omitted, ...kept].filter(Boolean).join(sep);
  let prompt = [headerBlock, body].filter(Boolean).join(sep).trim();
  let headerClipped = false;
  if (prompt.length > maxChars) {
    prompt = prompt.slice(0, maxChars);
    headerClipped = true;
  }
  if (!prompt) prompt = 'Please continue.';
  return { prompt, newestUserTrimmed, omitted: Boolean(omitted), headerClipped };
}

/**
 * Flatten an Anthropic messages payload into the bounded plain-text prompt the
 * local `opencode serve` session API accepts. Full multi-turn history
 * (user/assistant text plus tool calls and tool results) is preserved in order,
 * Claude Code local-command/control blocks are stripped, the system prompt is
 * included in a bounded form, and client tools are advertised with a tagged
 * JSON tool-call protocol. When the budget is exceeded, older turns, reminders,
 * and oversized tool/system headers are trimmed first; the newest user turn is
 * always retained before them.
 */
function buildServePrompt(body, options = {}) {
  const maxChars = servePromptMaxChars(options);
  const messages = foldInlineSystemMessagesForServe(Array.isArray(body?.messages) ? body.messages : []);
  const systemText = anthropicSystemText(body?.system);
  const tools = serveEnabledTools(body);
  const entries = messages.map(serveTranscriptEntry).filter(Boolean);

  // Simple one-turn, no-system, no-tools request: keep the plain prompt.
  if (!systemText && !tools.length && entries.length <= 1) {
    const single = entries[0] ? entries[0].replace(/^User:\n/, '') : '';
    const fitted = fitServePromptDetailed('', single ? [single] : [], maxChars);
    const prompt = fitted.prompt.trim() || 'Please continue.';
    return {
      text: prompt,
      truncated: fitted.omitted || fitted.newestUserTrimmed || fitted.headerClipped,
      newestUserTrimmed: fitted.newestUserTrimmed,
    };
  }

  const systemCap = Math.min(12000, Math.max(256, Math.floor(maxChars * 0.2)));
  const toolsCap = Math.min(36000, Math.max(512, Math.floor(maxChars * 0.55)));
  const buildHeader = (sysCap, toolCap) => {
    const headerParts = [SERVE_BRIDGE_PROMPT];
    if (systemText) {
      headerParts.push(`## System instructions (from Claude Code)\n${truncateMiddle(systemText, sysCap)}`);
    }
    if (tools.length) {
      headerParts.push(serveToolSection(tools, body?.tool_choice, toolCap));
    } else {
      headerParts.push(SERVE_TEXT_ONLY_PROMPT);
    }
    const historyLabel = '## Conversation history';
    return `${headerParts.join('\n\n')}\n\n${historyLabel}`;
  };
  let fitted = fitServePromptDetailed(buildHeader(systemCap, toolsCap), entries, maxChars);
  if (fitted.newestUserTrimmed) {
    // The newest user turn alone exceeds the remaining budget: compress
    // low-priority tool/system headers before slicing the user instruction.
    const reducedCaps = [
      [systemCap, Math.min(toolsCap, 4000)],
      [Math.min(systemCap, 4000), 2000],
      [1024, 512],
    ];
    for (const [sysCap, toolCap] of reducedCaps) {
      const candidate = fitServePromptDetailed(buildHeader(sysCap, toolCap), entries, maxChars);
      if (!candidate.newestUserTrimmed) {
        fitted = candidate;
        break;
      }
      if (candidate.prompt.length > fitted.prompt.length) fitted = candidate;
    }
  }
  const prompt = fitted.prompt.trim() || 'Please continue.';
  return {
    text: prompt,
    truncated: fitted.omitted || fitted.newestUserTrimmed || fitted.headerClipped,
    newestUserTrimmed: fitted.newestUserTrimmed,
  };
}

export function anthropicPromptText(body, options = {}) {
  return buildServePrompt(body, options).text;
}

/**
 * Parse `<openbridge_tool_call>{"name":...,"input":...}</openbridge_tool_call>`
 * tags emitted by a serve-lane model into Anthropic-shaped tool calls. Unknown
 * or malformed calls are ignored; tags are stripped from the visible text when
 * at least one valid call was extracted.
 */
export function parseServeToolCalls(text, tools = []) {
  const raw = typeof text === 'string' ? text : '';
  const list = Array.isArray(tools) ? tools : [];
  const allowed = new Set(
    list
      .map((t) => (typeof t === 'string' ? t : t && typeof t.name === 'string' ? t.name.trim() : ''))
      .filter(Boolean),
  );
  if (!allowed.size || !raw.includes(SERVE_TOOL_CALL_OPEN)) {
    return { text: raw.trim(), toolCalls: [] };
  }
  // Exact match first, then a case/prefix-only match ("bash" or
  // "openbridge_Bash" for the declared "Bash") so a near-miss name from a
  // weaker model still maps to a declared tool and never to an undeclared one.
  const allowedByLower = new Map();
  for (const name of allowed) allowedByLower.set(name.toLowerCase(), name);
  const resolveAllowed = (name) => {
    if (!name) return null;
    if (allowed.has(name)) return name;
    const lower = name.toLowerCase();
    if (allowedByLower.has(lower)) return allowedByLower.get(lower);
    const stripped = lower.replace(/^openbridge[_:-]/, '');
    return allowedByLower.get(stripped) || null;
  };
  const parsePayload = (text) => {
    const attempts = [text];
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      const slice = text.slice(first, last + 1);
      attempts.push(slice, slice.replace(/,\s*([}\]])/g, '$1'));
    }
    for (const attempt of attempts) {
      try {
        const parsed = JSON.parse(attempt);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        /* try the next salvage */
      }
    }
    return null;
  };
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escapeRe(SERVE_TOOL_CALL_OPEN)}([\\s\\S]*?)${escapeRe(SERVE_TOOL_CALL_CLOSE)}`, 'g');
  const matches = [...raw.matchAll(re)];
  if (!matches.length) return { text: raw.trim(), toolCalls: [] };
  const toolCalls = [];
  for (const match of matches) {
    let payload = String(match[1] || '').trim();
    payload = payload.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
    const parsed = parsePayload(payload);
    if (!parsed) continue;
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const resolvedName = resolveAllowed(name);
    if (!resolvedName) continue;
    let input = parsed.input ?? parsed.arguments ?? parsed.parameters ?? {};
    if (typeof input === 'string') {
      const parsedInput = parsePayload(input);
      input = parsedInput || {};
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
    toolCalls.push({ id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`, name: resolvedName, input });
  }
  if (!toolCalls.length) return { text: raw.trim(), toolCalls: [] };
  const visible = raw.replace(re, '').trim();
  return { text: visible, toolCalls };
}

/** Flatten an opencode serve message item into its text parts. */
function serveMessageParts(item) {
  if (Array.isArray(item?.content)) return item.content;
  if (Array.isArray(item?.parts)) return item.parts;
  const inner = item?.info || item?.message;
  if (Array.isArray(inner?.content)) return inner.content;
  if (Array.isArray(inner?.parts)) return inner.parts;
  return [];
}

/** Joined visible text of one serve message item (never null). */
export function serveMessageText(item) {
  return serveMessageParts(item)
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
    .trim();
}

const SERVE_TOOL_FINISH_RE = /^tool(?:$|[-_])/i;
const SERVE_TERMINAL_FINISH_REASONS = new Set([
  'stop',
  'end_turn',
  'end-turn',
  'length',
  'error',
  'content-filter',
  'content_filter',
  'refusal',
]);

/** Lower-case finish reason of a serve message item (may be empty). */
function serveFinishReason(item) {
  const info = item?.info || item || {};
  const raw =
    info.finish ?? info.finishReason ?? info.finish_reason ?? item?.finish ?? item?.finishReason ?? item?.finish_reason;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Does one assistant content/parts entry represent a tool call/result? */
function servePartIsTool(part) {
  if (!part || typeof part !== 'object') return false;
  const type = typeof part.type === 'string' ? part.type.trim().toLowerCase() : '';
  if (
    type === 'tool' ||
    type.startsWith('tool-') ||
    type.startsWith('tool_') ||
    type.startsWith('toolcall') ||
    type === 'function_call' ||
    type === 'function-call'
  ) {
    return true;
  }
  return Boolean(part.tool && (part.state || part.input || part.args || part.toolName));
}

/** Does this assistant message contain tool content parts? */
function serveMessageHasToolParts(item) {
  return serveMessageParts(item).some(servePartIsTool);
}

/**
 * Has this assistant message actually finished streaming? `opencode serve`
 * appends the message as soon as the first token lands and keeps growing it,
 * so reading it too early yields a mid-word truncation. Only an explicit
 * completion marker (time.completed / terminal finish reason / completed
 * state) counts; a generic `status: "idle"` is not a message-level completion
 * marker (the session-level idle check lives in serveChat).
 *
 * A tool-call step is never terminal: its `finish` is `tool-calls` (or a
 * tool variant) and/or its content contains tool parts. Even when
 * `time.completed` is set, the run may start another step after the tool
 * executes, so the bridge must keep polling until the session-level `idle`
 * item (or a genuinely terminal, non-tool assistant message in legacy
 * deployments that do not emit `idle`).
 */
export function serveMessageComplete(item) {
  if (!item) return false;
  const info = item.info || item;
  const finish = serveFinishReason(item);
  if (finish && SERVE_TOOL_FINISH_RE.test(finish)) return false;
  const hasToolParts = serveMessageHasToolParts(item);
  const terminalFinish = finish && SERVE_TERMINAL_FINISH_REASONS.has(finish);
  if (hasToolParts && !terminalFinish) return false;
  if (terminalFinish) return true;
  // Unknown/non-tool finish values are not proof of completion on their own;
  // fall through to explicit time/state completion markers. (A tool finish
  // already returned false above, even when time.completed is present.)
  const time = info.time || item.time;
  if (time && (time.completed || time.completedAt || time.ended || time.end)) return true;
  for (const key of ['completedAt', 'endedAt', 'completed']) {
    if (info[key]) return true;
  }
  const status = info.state?.status || info.status;
  return status === 'completed' || status === 'complete';
}

/** Creation timestamp (ms) of a serve message item, or null when absent. */
function serveMessageCreated(item) {
  const info = item?.info || item;
  const raw = info?.time?.created ?? item?.time?.created ?? info?.createdAt ?? item?.createdAt;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Message kind of a serve item (`assistant`, `user`, `idle`, ...). */
export function serveMessageKind(item) {
  const raw = item?.type || item?.info?.type || item?.role || item?.info?.role;
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

/**
 * Normalize a `GET /api/session/{id}/message` list into chronological order.
 *
 * `opencode serve` v2.6.0 answers newest-first while older deployments and
 * test fixtures answer oldest-first, so array order alone can never be
 * trusted. Items with a creation timestamp are sorted by it; when no item
 * carries one, the oldest-first layout is assumed (it is the natural reading
 * order and keeps legacy mocks working).
 */
export function orderServeMessages(items) {
  if (!Array.isArray(items) || items.length < 2) return Array.isArray(items) ? [...items] : [];
  const created = items.map(serveMessageCreated);
  if (created.every((t) => t === null)) return [...items];
  // Equal timestamps keep their relative order (stable sort).
  return items
    .map((item, index) => ({ item, index, at: created[index] }))
    .sort((a, b) => {
      if (a.at === null || b.at === null) return a.index - b.index;
      return a.at - b.at || a.index - b.index;
    })
    .map((entry) => entry.item);
}

/** The run-terminal `idle` item of a serve message list, or null. */
export function serveIdleItem(items) {
  const ordered = orderServeMessages(items);
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (serveMessageKind(ordered[i]) === 'idle') return ordered[i];
  }
  return null;
}

/**
 * The answer text of one finished run: the newest assistant message that has
 * non-empty text. Falls back to the newest completed assistant message so a
 * run that legitimately answered nothing is reported as an empty answer
 * instead of being mistaken for a still-running one.
 */
export function latestAssistantText(items) {
  const ordered = orderServeMessages(items);
  let completedEmpty = '';
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const item = ordered[i];
    if (serveMessageKind(item) !== 'assistant') continue;
    const text = serveMessageText(item);
    if (text) return text;
    if (serveMessageComplete(item)) completedEmpty = completedEmpty || ' ';
  }
  return completedEmpty ? '' : null;
}

/** Strip Go upsell/links from upstream quota text before showing it. */
export function sanitizeQuotaDetail(text) {
  return String(text || '')
    .replace(/https?:\/\/opencode\.ai\/go\S*/gi, '')
    .replace(/[^.!?]*\bOpenCode Go\b[^.!?]*[.!?]?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Human-readable quota reset time (UTC timestamp + rough duration). */
export function formatQuotaResetText(retryAfterMs, now = Date.now()) {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return '';
  const reset = new Date(now + retryAfterMs).toISOString();
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const rough =
    seconds >= 3600
      ? `${Math.floor(seconds / 3600)}h ${Math.ceil((seconds % 3600) / 60)}m`
      : seconds >= 60
        ? `${Math.ceil(seconds / 60)}m`
        : `${seconds}s`;
  return `resets at ${reset} in ~${rough}`;
}

/** Structured error for a failed/interrupted serve run. v2.6.0 puts it on
 * `idle.error`, but an assistant-level `error` is the fallback when idle has
 * no error attached. */
function serveRunErrorDetail(idle, ordered) {
  const idleError = idle && idle.error && typeof idle.error === 'object' ? idle.error : null;
  if (idleError && Object.keys(idleError).length) return idleError;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const item = ordered[i];
    if (serveMessageKind(item) !== 'assistant') continue;
    const info = item.info || item;
    const error = info.error || item.error;
    if (error && typeof error === 'object' && Object.keys(error).length) return error;
  }
  return {};
}

function serveErrorStatus(detail) {
  if (!detail || typeof detail !== 'object') return undefined;
  const raw = detail.status;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return undefined;
}

function serveErrorRetryAfterMs(detail) {
  if (!detail || typeof detail !== 'object') return undefined;
  if (typeof detail.retryAfterMs === 'number' && Number.isFinite(detail.retryAfterMs)) {
    return detail.retryAfterMs;
  }
  const raw = detail.retryAfter;
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return 0;
    return raw >= 1000 ? raw : raw * 1000;
  }
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  const delta = at - Date.now();
  return delta > 0 ? delta : 0;
}

export const DEFAULT_SERVE_TIMEOUT_MS = 900000;
export const DEFAULT_SERVE_FIRST_PROGRESS_TIMEOUT_MS = 300000;
export const DEFAULT_SERVE_STALL_TIMEOUT_MS = 180000;
const MIN_SERVE_TIMEOUT_MS = 100;
const MAX_SERVE_TIMEOUT_MS = 3600000;
const MAX_CONSECUTIVE_SERVE_POLL_FAILURES = 3;
const HEADLESS_SESSION_PERMISSIONS = [
  { action: 'question', resource: '*', effect: 'deny' },
];
const DEFAULT_INTERACTIVE_TOOL_GRACE_MS = 5000;
const MAX_QUESTION_FORM_CANCELS = 6;
const ACTIVE_INTERACTIVE_TOOL_STATES = new Set(['pending', 'streaming', 'running']);

/** Resolve the outer serve-run timeout from OPENBRIDGE_SERVE_TIMEOUT_MS. */
export function resolveServeTimeoutMs(env = process.env) {
  const raw = env && env.OPENBRIDGE_SERVE_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SERVE_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SERVE_TIMEOUT_MS;
  return Math.min(MAX_SERVE_TIMEOUT_MS, Math.max(MIN_SERVE_TIMEOUT_MS, Math.floor(n)));
}

function resolveServeInactivityTimeout(env, name, fallback, outerTimeoutMs) {
  const outerRaw = Number(outerTimeoutMs);
  const outer = Number.isFinite(outerRaw) && outerRaw > 0 ? Math.floor(outerRaw) : DEFAULT_SERVE_TIMEOUT_MS;
  const raw = env && env[name];
  let value = fallback;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) value = Math.min(MAX_SERVE_TIMEOUT_MS, Math.max(MIN_SERVE_TIMEOUT_MS, Math.floor(n)));
  }
  return Math.min(value, outer);
}

/** Resolve the zero-progress inactivity cap from OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS. */
export function resolveServeFirstProgressTimeoutMs(env = process.env, outerTimeoutMs = DEFAULT_SERVE_TIMEOUT_MS) {
  return resolveServeInactivityTimeout(env, 'OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS', DEFAULT_SERVE_FIRST_PROGRESS_TIMEOUT_MS, outerTimeoutMs);
}

/** Resolve the post-progress inactivity cap from OPENBRIDGE_SERVE_STALL_TIMEOUT_MS. */
export function resolveServeStallTimeoutMs(env = process.env, outerTimeoutMs = DEFAULT_SERVE_TIMEOUT_MS) {
  return resolveServeInactivityTimeout(env, 'OPENBRIDGE_SERVE_STALL_TIMEOUT_MS', DEFAULT_SERVE_STALL_TIMEOUT_MS, outerTimeoutMs);
}

/**
 * Layer 2: drive the request through the local `opencode serve` session API.
 * Creates a plain temporary session (no deny-all permissions: those cause a
 * false 429 FreeUsageLimit), pins the model, asks with an idempotency id, then polls until the run
 * reaches its terminal `idle` item (or genuinely terminal legacy completion
 * markers). The newest assistant message with text becomes the answer. A
 * timeout throws: a partial fragment is never returned as if it were the
 * answer, and an intermediate tool-call step is never mistaken for an empty
 * final answer.
 */
export async function serveChat({
  server,
  providerID = 'opencode',
  modelId,
  body,
  fetchImpl = fetch,
  timeoutMs = resolveServeTimeoutMs(),
  pollMs = 750,
  firstProgressTimeoutMs = null,
  stallTimeoutMs = null,
  interactiveToolGraceMs = DEFAULT_INTERACTIVE_TOOL_GRACE_MS,
  requestTimeoutMs = 15000,
  enqueueTimeoutMs = requestTimeoutMs,
  deleteTimeoutMs = 5000,
  signal = null,
  log = () => {},
  onText = null,
  onProgress = null,
  toolBridge = null,
} = {}) {
  if (!server || !server.url) throw new OpenBridgeError('opencode serve is not running', { code: 'SERVER_UNAVAILABLE' });
  const headers = serveHeaders(server.password);
  const base = server.url;
  const allowedTools = serveEnabledTools(body);
  const outerTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : DEFAULT_SERVE_TIMEOUT_MS;
  const clampInactivity = (raw, fallback) => {
    const n = Number(raw);
    const value = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
    return Math.min(outerTimeoutMs, Math.max(MIN_SERVE_TIMEOUT_MS, value));
  };
  const firstProgressCap = clampInactivity(
    firstProgressTimeoutMs === null || firstProgressTimeoutMs === undefined
      ? resolveServeFirstProgressTimeoutMs(process.env, outerTimeoutMs)
      : firstProgressTimeoutMs,
    DEFAULT_SERVE_FIRST_PROGRESS_TIMEOUT_MS,
  );
  const stallCap = clampInactivity(
    stallTimeoutMs === null || stallTimeoutMs === undefined
      ? resolveServeStallTimeoutMs(process.env, outerTimeoutMs)
      : stallTimeoutMs,
    DEFAULT_SERVE_STALL_TIMEOUT_MS,
  );
  let sessionTitle = '';
  let pollStartedAt = null;
  let lastProgressAt = 0;
  let progressStarted = false;
  let progressSignature = '';
  let lastMsgId = null;
  let partialChars = 0;
  let lastToolName = null;
  let lastToolState = null;
  let promptInfo = { chars: 0, truncated: false, newestUserTrimmed: false };
  const interactiveGraceMs =
    Number.isFinite(Number(interactiveToolGraceMs)) && Number(interactiveToolGraceMs) > 0
      ? Math.floor(Number(interactiveToolGraceMs))
      : DEFAULT_INTERACTIVE_TOOL_GRACE_MS;
  let questionFormEndpointUnavailable = false;
  let lastQuestionFormIssue = null;
  let questionFormCancels = 0;
  const questionActiveSince = new Map();
  const logServeDiagnostic = (reason, phase, idleMs = 0) => {
    const payload = {
      model: modelId,
      promptChars: promptInfo.chars,
      truncated: promptInfo.truncated,
      newestUserTrimmed: promptInfo.newestUserTrimmed,
      elapsedMs: pollStartedAt === null ? 0 : Math.max(0, Date.now() - pollStartedAt),
      idleMs: Math.max(0, Math.floor(idleMs)),
      phase,
      lastMsgId: lastMsgId || null,
      partialChars,
      lastToolName,
      lastToolState,
      sessionTitle,
    };
    log(`[openbridge] opencode serve ${reason} ${JSON.stringify(payload)}`);
  };

  const describeCause = (err) => {
    const cause = err && err.cause;
    if (!cause) return '';
    const code = cause.code || '';
    const message = cause.message || '';
    return [code, message && message !== code ? message : ''].filter(Boolean).join(': ');
  };

  const cancelledError = () =>
    new OpenBridgeError('opencode serve bridge was cancelled by the caller', { code: 'SERVE_CANCELLED' });
  const checkCancelled = () => {
    if (signal && signal.aborted) throw cancelledError();
  };
  checkCancelled();

  const call = async (method, path, payload, callTimeoutMs = requestTimeoutMs, ignoreCallerSignal = false) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), callTimeoutMs);
    const callerSignal = !ignoreCallerSignal && signal && typeof signal.addEventListener === 'function' ? signal : null;
    const onCallerAbort = () => {
      if (!ctrl.signal.aborted) ctrl.abort();
    };
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      const res = await fetchImpl(base + path, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* non-JSON error body */
      }
      return { ok: res.ok, status: res.status, json, text };
    } catch (err) {
      if (callerSignal && callerSignal.aborted) throw cancelledError();
      const timedOut = ctrl.signal.aborted || err?.name === 'AbortError';
      const cause = describeCause(err);
      const detail = timedOut
        ? `timed out after ${callTimeoutMs}ms`
        : `${err?.message || err}${cause ? ` (${cause})` : ''}`;
      const wrapped = new OpenBridgeError(
        timedOut
          ? `opencode serve ${method} ${path} timed out after ${callTimeoutMs}ms`
          : `opencode serve ${method} ${path} failed: ${detail}`,
        {
          code: timedOut ? 'SERVE_REQUEST_TIMEOUT' : 'SERVE_UNREACHABLE',
          hint: cause || undefined,
        },
      );
      wrapped.cause = err && err.cause ? err.cause : err;
      wrapped.causeCode = err?.cause?.code || (timedOut ? 'ABORT_ERR' : null);
      throw wrapped;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };

  const waitPoll = (ms) =>
    new Promise((resolve) => {
      if (!signal || typeof signal.addEventListener !== 'function') {
        setTimeout(resolve, ms);
        return;
      }
      if (signal.aborted) {
        resolve();
        return;
      }
      let timer = null;
      const onAbort = () => finish();
      const finish = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      timer = setTimeout(finish, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const expectedModelId = modelId;
  const normalizeServeModelId = (value) => {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return '';
    const prefix = providerID ? `${providerID}/` : '';
    const stripped = prefix && raw.toLowerCase().startsWith(prefix.toLowerCase()) ? raw.slice(prefix.length) : raw;
    return stripped.toLowerCase();
  };
  let modelMismatch = null;
  let loggedModelMismatch = false;
  /** The model actually used by the run, as reported by the serve messages. */
  const modelIdFrom = (ordered, fallback) => {
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      if (serveMessageKind(ordered[i]) !== 'assistant') continue;
      const id = ordered[i]?.model?.id || ordered[i]?.info?.model?.id;
      if (typeof id === 'string' && id) {
        const expectedNorm = normalizeServeModelId(expectedModelId);
        const reportedNorm = normalizeServeModelId(id);
        if (expectedNorm && reportedNorm && expectedNorm !== reportedNorm) {
          modelMismatch = { requested: expectedModelId, served: id };
          if (!loggedModelMismatch) {
            loggedModelMismatch = true;
            log(`[openbridge] opencode serve model mismatch: requested "${expectedModelId}" but server reported "${id}"`);
          }
        }
        return id;
      }
    }
    return fallback;
  };

  let bridgeAgentUnavailable = false;
  const MAX_BRIDGE_PERMISSION_REJECTS = 6;
  let bridgePermissionRejects = 0;
  let lastPermissionIssue = null;

  /**
   * A pending tool-permission request would block the run until the deadline:
   * text-only sessions deny tools, so if one appears the bridge rejects it and
   * reports the exact action/resource. Permission-check transport errors are
   * logged, never swallowed silently.
   */
  const pendingPermission = async (sessionId) => {
    let listed;
    try {
      listed = await call('GET', `/api/session/${sessionId}/permission`);
    } catch (err) {
      if (err && err.code === 'SERVE_CANCELLED') throw err;
      const issue = err && err.message ? err.message : String(err);
      if (issue !== lastPermissionIssue) {
        lastPermissionIssue = issue;
        log(`[openbridge] opencode serve permission check failed: ${issue}`);
      }
      return null;
    }
    if (!listed.ok) {
      const issue = `HTTP ${listed.status}${listed.text ? `: ${listed.text.slice(0, 160)}` : ''}`;
      if (issue !== lastPermissionIssue) {
        lastPermissionIssue = issue;
        log(`[openbridge] opencode serve permission check failed (${issue})`);
      }
      return null;
    }
    lastPermissionIssue = null;
    const list = Array.isArray(listed.json?.data) ? listed.json.data : Array.isArray(listed.json) ? listed.json : [];
    const first = list.find((entry) => entry && (entry.id || entry.requestID));
    if (!first) return null;
    const id = first.id || first.requestID;
    const rawAction = first.action || first.permission || first.type || first.title;
    const action = typeof rawAction === 'string' && rawAction.trim() ? rawAction.trim() : '';
    const rawResource = first.resource ?? first.resources;
    let resource = '';
    if (typeof rawResource === 'string') resource = rawResource.trim();
    else if (Array.isArray(rawResource)) {
      resource = rawResource
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .join(', ')
        .slice(0, 300)
        .trim();
    }
    const label = action || 'tool call';
    const detailedLabel = resource ? `${label} (${resource})` : label;
    return { id, label: detailedLabel, action: action || null, resource: resource || null };
  };

  /** Reject a pending permission so the run reaches a terminal `idle` item. */
  const replyPermission = async (sessionId, pending) => {
    try {
      const replied = await call('POST', `/api/session/${sessionId}/permission/${pending.id}/reply`, {
        decision: 'reject',
      });
      if (!replied.ok) {
        log(
          `[openbridge] opencode serve permission reply failed (HTTP ${replied.status}): ${String(replied.text || '').slice(0, 160)}`,
        );
        return false;
      }
      log(`[openbridge] opencode serve auto-rejected a tool permission request (${pending.label})`);
      return true;
    } catch (err) {
      if (err && err.code === 'SERVE_CANCELLED') throw err;
      log(`[openbridge] opencode serve permission reply failed: ${err.message}`);
      return false;
    }
  };

  /** List pending OpenCode question forms so the bridge can cancel them headlessly. */
  const listQuestionForms = async (sessionId) => {
    if (questionFormEndpointUnavailable) return [];
    try {
      const listed = await call('GET', `/api/session/${sessionId}/form`);
      if (!listed.ok) {
        if (listed.status === 404) {
          questionFormEndpointUnavailable = true;
          return [];
        }
        const issue = `HTTP ${listed.status}`;
        if (issue !== lastQuestionFormIssue) {
          lastQuestionFormIssue = issue;
          log(`[openbridge] opencode serve question form check failed (${issue})`);
        }
        return [];
      }
      lastQuestionFormIssue = null;
      const forms = Array.isArray(listed.json?.data)
        ? listed.json.data
        : Array.isArray(listed.json) ? listed.json : [];
      return forms.filter((form) =>
        form && typeof form.id === 'string' && form.id
        && (form.metadata?.kind === 'question' || form.title === 'Questions'));
    } catch (err) {
      if (err && err.code === 'SERVE_CANCELLED') throw err;
      const issue = err && err.message ? err.message : String(err);
      if (issue !== lastQuestionFormIssue) {
        lastQuestionFormIssue = issue;
        log(`[openbridge] opencode serve question form check failed: ${issue}`);
      }
      return [];
    }
  };

  const cancelQuestionForm = async (sessionId, formId) => {
    const reason =
      'OpenBridge headless session: interactive questions are unavailable. Continue without asking the user; reply in text or use the provided client tools.';
    try {
      const replied = await call(
        'DELETE',
        `/api/session/${sessionId}/form/${encodeURIComponent(formId)}?message=${encodeURIComponent(reason)}`,
      );
      if (!replied.ok) {
        log(`[openbridge] opencode serve question form cancel failed (HTTP ${replied.status})`);
        return false;
      }
      return true;
    } catch (err) {
      if (err && err.code === 'SERVE_CANCELLED') throw err;
      log(`[openbridge] opencode serve question form cancel failed: ${err.message}`);
      return false;
    }
  };

  const preConnectCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
  const reconcileTimeoutMs =
    Number.isFinite(deleteTimeoutMs) && deleteTimeoutMs > 0
      ? Math.min(deleteTimeoutMs, Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : deleteTimeoutMs)
      : 0;
  const findCreatedSession = async (title) => {
    if (reconcileTimeoutMs <= 0) return null;
    try {
      const listed = await call('GET', `/api/session?search=${encodeURIComponent(title)}&order=desc&limit=20`, undefined, reconcileTimeoutMs, true);
      if (!listed.ok) {
        log(`[openbridge] opencode serve session reconcile failed (HTTP ${listed.status})`);
        return null;
      }
      const list = Array.isArray(listed.json?.data) ? listed.json.data : Array.isArray(listed.json) ? listed.json : [];
      return list.find((entry) => entry && typeof entry.id === 'string' && entry.id && entry.title === title)?.id || null;
    } catch (err) {
      log(`[openbridge] opencode serve session reconcile failed: ${err.message}`);
      return null;
    }
  };
  const reconcileCreatedSession = async (title) => {
    const id = await findCreatedSession(title);
    if (id) cleanupTimeoutMs = reconcileTimeoutMs;
    return id;
  };

  let sessionId = null;
  let cleanupTimeoutMs = deleteTimeoutMs;
  // Structured tool bridge: when the serve child was started with the bridge
  // MCP server configured, use the restricted bridge agent (only the bridge
  // tools are permitted; built-in OpenCode tools are denied). If the server
  // does not know that agent (older/different serve instance), fall back to a
  // plain session and keep the prompt-tag tool fallback.
  const clientTools = Array.isArray(body?.tools) ? body.tools : [];
  const useBridge = Boolean(toolBridge && clientTools.length);
  let detachBridge = null;
  const bridgeCalls = [];
  let bridgeSettleResolve = null;
  let bridgeSettleTimer = null;
  const BRIDGE_CALL_SETTLE_MS = 120;
  const settleBridgeCalls = () => {
    if (bridgeSettleTimer) {
      clearTimeout(bridgeSettleTimer);
      bridgeSettleTimer = null;
    }
    if (bridgeSettleResolve) {
      const resolve = bridgeSettleResolve;
      bridgeSettleResolve = null;
      resolve();
    }
  };
  const bridgeSettled = new Promise((resolve) => {
    bridgeSettleResolve = resolve;
  });
  const onBridgeToolCall = (call) => {
    if (!call) return;
    if (signal?.aborted) return;
    bridgeCalls.push(call);
    // Give a parallel tool burst a short window to arrive before ending the
    // OpenCode run for this turn.
    if (bridgeSettleTimer) clearTimeout(bridgeSettleTimer);
    bridgeSettleTimer = setTimeout(() => {
      bridgeSettleTimer = null;
      settleBridgeCalls();
    }, BRIDGE_CALL_SETTLE_MS);
    if (typeof bridgeSettleTimer.unref === 'function') bridgeSettleTimer.unref();
  };
  try {
    checkCancelled();
    // Plain session creation only: deny-all permission rules make the
    // OpenCode gateway refuse free-tier runs with a false 429 FreeUsageLimit.
    sessionTitle = `openbridge:${randomUUID()}`;
    let created;
    const createSession = (extra = {}) =>
      call('POST', '/api/session', {
        title: sessionTitle,
        permissions: HEADLESS_SESSION_PERMISSIONS,
        ...extra,
      });
    try {
      created = await createSession(useBridge ? { agent: SERVE_BRIDGE_AGENT } : {});
      if (useBridge && !created.ok) {
        const rejectedAgent = /agent/i.test(String(created.text || '')) || [400, 404, 422].includes(created.status);
        if (rejectedAgent) {
          log(
            `[openbridge] opencode serve rejected the ${SERVE_BRIDGE_AGENT} bridge agent (HTTP ${created.status}); using prompt tool fallback`,
          );
          created = await createSession();
          bridgeAgentUnavailable = true;
        }
      }
    } catch (err) {
      if (!preConnectCodes.has(err?.causeCode || err?.cause?.code)) sessionId = await reconcileCreatedSession(sessionTitle);
      throw err;
    }
    sessionId = created.json?.data?.id || created.json?.id || null;
    if (!created.ok || !sessionId) {
      if (created.ok && !sessionId) sessionId = await reconcileCreatedSession(sessionTitle);
      const detailText = String(created.text || '');
      throw new OpenBridgeError(`opencode serve could not create a session (HTTP ${created.status})`, {
        code: 'SESSION_CREATE_FAILED',
        hint: detailText.slice(0, 200),
      });
    }
    if (useBridge && !bridgeAgentUnavailable) {
      detachBridge = toolBridge.registerSession(sessionId, { tools: clientTools, onToolCall: onBridgeToolCall });
    }

    checkCancelled();
    // Model.Ref is { id, providerID }.
    const pinned = await call('POST', `/api/session/${sessionId}/model`, { model: { id: modelId, providerID } });
    if (!pinned.ok) {
      throw new OpenBridgeError(`opencode serve could not pin ${providerID}/${modelId} (HTTP ${pinned.status})`, {
        code: 'MODEL_PIN_FAILED',
        hint: pinned.text ? String(pinned.text).slice(0, 200) : undefined,
      });
    }

    checkCancelled();
    const builtPrompt = buildServePrompt(body);
    const text = builtPrompt.text;
    promptInfo = { chars: text.length, truncated: builtPrompt.truncated, newestUserTrimmed: builtPrompt.newestUserTrimmed };
    const promptId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const promptTimeoutMs =
      Number.isFinite(enqueueTimeoutMs) && enqueueTimeoutMs > 0 ? enqueueTimeoutMs : requestTimeoutMs;
    // Per-request idempotency id (Session.Message.ID must match ^msg_): a
    // retried prompt with the same id returns the original inbox item.
    const prompted = await call(
      'POST',
      `/api/session/${sessionId}/prompt`,
      { id: promptId, text },
      promptTimeoutMs,
    );
    if (!prompted.ok) {
      throw new OpenBridgeError(`opencode serve rejected the prompt (HTTP ${prompted.status})`, {
        code: 'PROMPT_FAILED',
        hint: prompted.text.slice(0, 200),
      });
    }

    pollStartedAt = Date.now();
    const deadline = pollStartedAt + outerTimeoutMs;
    lastProgressAt = pollStartedAt;
    progressStarted = false;
    progressSignature = '';
    lastMsgId = null;
    partialChars = 0;
    lastToolName = null;
    lastToolState = null;
    questionActiveSince.clear();
    let lastText = '';
    let stableCompleteKey = null;
    let consecutivePollFailures = 0;

    // Live progress: `opencode serve` appends text to the assistant message
    // while the run streams, and each poll exposes it. Track the newest
    // assistant message's raw text and forward only the newly written suffix
    // through onText, so a caller can emit live SSE deltas (and a running
    // token estimate) before the terminal `idle` item exists.
    const rawAssistantText = (item) =>
      serveMessageParts(item)
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
    // Reasoning/thinking parts are progress too: a model can spend minutes
    // inside `opencode serve` without appending visible text.
    const rawAssistantReasoning = (item) =>
      serveMessageParts(item)
        .filter((part) => part && (part.type === 'reasoning' || part.type === 'thinking'))
        .map((part) => (typeof part.text === 'string' ? part.text : typeof part.reasoning === 'string' ? part.reasoning : ''))
        .join('');
    const serveToolPartInfo = (part, index) => {
      if (!servePartIsTool(part)) return null;
      const stateObj = part.state && typeof part.state === 'object' ? part.state : null;
      const state =
        typeof part.state === 'string'
          ? part.state
          : (stateObj && (stateObj.status || stateObj.state)) || part.status || '';
      const rawName = part.tool || part.toolName || part.name || 'tool';
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'tool';
      const id =
        part.id || part.callID || part.toolCallId || part.callId || `part:${index}:${name}`;
      const input = (stateObj && (stateObj.input ?? stateObj.args)) ?? part.input ?? part.args ?? null;
      const timeObj = part.time && typeof part.time === 'object' ? part.time : null;
      const timeToken = timeObj
        ? [timeObj.created, timeObj.ran, timeObj.completed, timeObj.updated]
          .filter((value) => Number.isFinite(Number(value)))
          .join('/')
        : '';
      return { id: String(id), name, state: String(state || ''), input, timeToken };
    };
    let streamKey = null;
    let textEmitted = 0;
    let textForwarded = 0;
    let reasoningEmitted = 0;
    const emittedToolParts = new Set();
    // Returns true only when the callback accepted the event. Callers advance
    // their emitted counters on success only, so a throwing callback leaves the
    // delta pending and the next poll re-sends it (at-least-once delivery).
    const notify = (event) => {
      if (typeof onProgress !== 'function') return true;
      try {
        onProgress(event);
        return true;
      } catch (err) {
        log(`[openbridge] opencode serve progress callback failed: ${err.message}`);
        return false;
      }
    };
    const emitProgress = (ordered) => {
      if (typeof onText !== 'function' && typeof onProgress !== 'function') return;
      const assistants = ordered.filter((item) => serveMessageKind(item) === 'assistant');
      if (!assistants.length) return;
      const newest = assistants[assistants.length - 1];
      const key = newest.id || newest.info?.id || `assistant:${assistants.length}`;
      if (key !== streamKey) {
        streamKey = key;
        textEmitted = 0;
        textForwarded = 0;
        reasoningEmitted = 0;
        emittedToolParts.clear();
      }
      // 1) reasoning/thinking first, so a thinking turn never looks silent.
      const reasoning = rawAssistantReasoning(newest);
      if (reasoning.length > reasoningEmitted) {
        const delta = reasoning.slice(reasoningEmitted);
        if (notify({ type: 'thinking', delta })) reasoningEmitted = reasoning.length;
      }
      // 2) internal tool steps (opencode built-in tools), deduplicated per state.
      // Bridge MCP calls (`openbridge_*`) are delivered as real tool_use
      // blocks through the tool bridge, not as thinking lines.
      serveMessageParts(newest).forEach((part, index) => {
        const info = serveToolPartInfo(part, index);
        if (!info) return;
        if (info.name.startsWith(`${SERVE_BRIDGE_SERVER_NAME}_`)) return;
        const partKey = `${info.id}:${info.state}`;
        if (emittedToolParts.has(partKey)) return;
        if (notify({ type: 'tool', name: info.name, state: info.state, input: info.input })) {
          emittedToolParts.add(partKey);
        }
      });
      // 3) visible text.
      // onText has its own cursor: a failed onProgress retry must not replay
      // the same text to onText, which already received it.
      const text = rawAssistantText(newest);
      if (text.length > textEmitted) {
        const delta = text.slice(textEmitted);
        if (notify({ type: 'text', delta })) textEmitted = text.length;
      }
      if (typeof onText === 'function' && text.length > textForwarded) {
        const delta = text.slice(textForwarded);
        try {
          onText(delta);
          textForwarded = text.length;
        } catch (err) {
          log(`[openbridge] opencode serve progress callback failed: ${err.message}`);
        }
      }
    };
    const updateProgress = (ordered) => {
      const assistants = ordered.filter((item) => serveMessageKind(item) === 'assistant');
      let textChars = 0;
      let reasoningChars = 0;
      let toolSteps = 0;
      let assistantId = null;
      const toolSignatures = [];
      for (const item of assistants) {
        const id = item.id || item.info?.id || null;
        if (id) assistantId = id;
        textChars += rawAssistantText(item).length;
        reasoningChars += rawAssistantReasoning(item).length;
        serveMessageParts(item).forEach((part, index) => {
          const info = serveToolPartInfo(part, index);
          if (!info) return;
          toolSteps += 1;
          lastToolName = info.name;
          lastToolState = info.state;
          toolSignatures.push(`${info.id}:${info.state}${info.timeToken ? `:${info.timeToken}` : ''}`);
        });
      }
      const idle = serveIdleItem(ordered);
      const errorState = ordered.some(
        (item) => Boolean(item?.error || item?.info?.error || item?.state?.error),
      );
      const statusKey = ordered
        .map((item) => `${serveMessageKind(item)}:${item?.outcome || ''}:${item?.error || item?.info?.error ? 1 : 0}`)
        .join(',');
      const hasProgress = textChars > 0 || reasoningChars > 0 || toolSteps > 0;
      const signature = `${assistantId || ''}|${assistants.length}|${textChars}|${reasoningChars}|${toolSteps}|${toolSignatures.join(',')}|${idle ? `idle:${idle.outcome || ''}` : ''}|${errorState ? 'error' : ''}|${statusKey}`;
      if (signature !== progressSignature) {
        progressSignature = signature;
        lastProgressAt = Date.now();
        if (hasProgress) progressStarted = true;
      }
      lastMsgId = assistantId;
      partialChars = textChars + reasoningChars;
      return hasProgress;
    };

    const activeQuestionParts = (ordered) => {
      const assistants = ordered.filter((item) => serveMessageKind(item) === 'assistant');
      if (!assistants.length) return [];
      const newest = assistants[assistants.length - 1];
      const messageId = newest.id || newest.info?.id || null;
      const active = [];
      serveMessageParts(newest).forEach((part, index) => {
        const info = serveToolPartInfo(part, index);
        if (!info || String(info.name).toLowerCase() !== 'question') return;
        const status = String(info.state || '').toLowerCase();
        if (!ACTIVE_INTERACTIVE_TOOL_STATES.has(status)) return;
        active.push({ ...info, status, messageId });
      });
      return active;
    };
    const questionBlockedError = (entry) => new OpenBridgeError(
      `opencode serve built-in "${entry.name}" tool is waiting for interactive input (status: ${entry.status})`,
      {
        code: 'SERVE_TOOL_BLOCKED',
        tool: entry.name,
        toolStatus: entry.status,
        lastMessageId: entry.messageId || lastMsgId,
        partialChars,
        phase: progressStarted ? 'mid_stream' : 'first_progress',
        elapsedMs: pollStartedAt === null ? 0 : Math.max(0, Date.now() - pollStartedAt),
      },
    );
    const assertNotStalled = () => {
      const now = Date.now();
      if (pollStartedAt === null || now >= deadline) return;
      const phase = progressStarted ? 'mid_stream' : 'first_progress';
      const timeoutMsForPhase = progressStarted ? stallCap : firstProgressCap;
      const idleMs = Math.max(0, now - lastProgressAt);
      if (idleMs < timeoutMsForPhase) return;
      logServeDiagnostic('stalled', phase, idleMs);
      const safeTool = lastToolName
        ? `${String(lastToolName).replace(/[^\w.:/-]/g, '?').slice(0, 64)}${lastToolState ? `/${String(lastToolState).replace(/[^\w.:-]/g, '?').slice(0, 32)}` : ''}`
        : '';
      const toolSuffix = safeTool ? ` (last tool: ${safeTool})` : '';
      const error = new OpenBridgeError(
        phase === 'first_progress'
          ? `opencode serve stalled before first output after ${timeoutMsForPhase}ms${toolSuffix}`
          : `opencode serve stopped progressing after ${timeoutMsForPhase}ms${toolSuffix}`,
        {
          code: 'SERVE_STALLED',
          phase,
          elapsedMs: now - pollStartedAt,
          idleMs,
          timeoutMs: timeoutMsForPhase,
          lastMessageId: lastMsgId,
          partialChars,
          lastToolName,
          lastToolState,
        },
      );
      throw error;
    };
    // A long run that ends with a plain text answer and no
    // <openbridge_tool_call> blocks is worth a log line: it explains a long
    // quiet turn that never reached Claude Code's tool loop.
    const SERVE_LONG_TEXT_ONLY_MS = 30000;
    const finalAnswer = (payload) => {
      const elapsed = Date.now() - pollStartedAt;
      if (!payload?.toolCalls?.length && elapsed >= SERVE_LONG_TEXT_ONLY_MS) {
        log(
          `[openbridge] opencode serve ${modelId} finished after ${Math.round(elapsed / 1000)}s with a text-only reply and no <openbridge_tool_call> tool calls`,
        );
      }
      return modelMismatch ? { ...payload, modelMismatch } : payload;
    };
    while (Date.now() < deadline) {
      checkCancelled();
      await Promise.race([waitPoll(pollMs), bridgeSettled]);
      checkCancelled();
      if (Date.now() >= deadline) break;
      // A tool call arrived over the MCP bridge: end this OpenCode run now and
      // hand the call(s) to Claude Code for approval and execution.
      if (bridgeCalls.length) {
        // A regular poll can win the race while the burst is still settling.
        if (bridgeSettleTimer) continue;
        let narration = lastText;
        try {
          const listedNow = await call(
            'GET',
            `/api/session/${sessionId}/message?order=asc&limit=100`,
            undefined,
            Math.min(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : 5000, 5000),
          );
          if (!listedNow.ok) {
            const message = `opencode serve could not list messages after bridge tool call (HTTP ${listedNow.status})`;
            log(`[openbridge] ${message}`);
            throw new OpenBridgeError(message, {
              code: 'SERVE_POLL_FAILED',
              errorStatus: listedNow.status,
              hint: listedNow.text ? String(listedNow.text).slice(0, 200) : undefined,
            });
          }
          if (!listedNow.json || typeof listedNow.json !== 'object') {
            const message = 'opencode serve returned non-JSON message list after bridge tool call';
            log(`[openbridge] ${message}`);
            throw new OpenBridgeError(message, {
              code: 'SERVE_POLL_FAILED',
              errorStatus: listedNow.status,
              hint: listedNow.text ? String(listedNow.text).slice(0, 200) : undefined,
            });
          }
          const itemsNow = Array.isArray(listedNow.json?.data)
            ? listedNow.json.data
            : Array.isArray(listedNow.json)
              ? listedNow.json
              : [];
          if (itemsNow.length) {
            const orderedNow = orderServeMessages(itemsNow);
            narration = latestAssistantText(orderedNow) ?? narration;
            const reportedModel = modelIdFrom(orderedNow, modelId);
            if (reportedModel) modelId = reportedModel;
          }
        } catch (err) {
          if (err && (err.code === 'SERVE_CANCELLED' || err.code === 'SERVE_POLL_FAILED')) throw err;
          log(`[openbridge] opencode serve message poll after bridge tool call failed: ${err?.message || err}`);
        }
        const served = parseServeToolCalls(narration || '', allowedTools);
        // Calls can also arrive while the final narration request is in flight.
        const seenIds = new Set(bridgeCalls.map((c) => c.id));
        const mergedCalls = [...bridgeCalls, ...served.toolCalls.filter((c) => !seenIds.has(c.id))];
        return finalAnswer({ text: served.text, modelId, sessionId, toolCalls: mergedCalls });
      }

      // v2.6.0 supports explicit ordering/limit pagination on /message.
      let listed;
      try {
        listed = await call('GET', `/api/session/${sessionId}/message?order=asc&limit=100`);
      } catch (err) {
        if (err && err.code === 'SERVE_CANCELLED') throw err;
        consecutivePollFailures += 1;
        log(
          `[openbridge] opencode serve message poll failed (${consecutivePollFailures}/${MAX_CONSECUTIVE_SERVE_POLL_FAILURES}): ${err.message}`,
        );
        if (consecutivePollFailures >= MAX_CONSECUTIVE_SERVE_POLL_FAILURES) throw err;
        assertNotStalled();
        continue;
      }
      if (!listed.ok) {
        consecutivePollFailures += 1;
        const message = `opencode serve could not list messages (HTTP ${listed.status})`;
        const pollError = new OpenBridgeError(message, {
          code: 'SERVE_POLL_FAILED',
          errorStatus: listed.status,
          hint: listed.text ? String(listed.text).slice(0, 200) : undefined,
        });
        log(
          `[openbridge] ${message} (${consecutivePollFailures}/${MAX_CONSECUTIVE_SERVE_POLL_FAILURES})`,
        );
        if (consecutivePollFailures >= MAX_CONSECUTIVE_SERVE_POLL_FAILURES || [401, 403, 404].includes(listed.status)) {
          throw pollError;
        }
        assertNotStalled();
        continue;
      }
      consecutivePollFailures = 0;
      const items = Array.isArray(listed.json?.data)
        ? listed.json.data
        : Array.isArray(listed.json)
          ? listed.json
          : [];
      if (!items.length) {
        assertNotStalled();
        continue;
      }
      // The list order is deployment-dependent (v2.6.0 is newest-first by
      // default), so chronological order is rebuilt from timestamps and every
      // decision below reads the normalized list.
      const ordered = orderServeMessages(items);
      emitProgress(ordered);
      updateProgress(ordered);
      const textOut = latestAssistantText(ordered);
      if (textOut) lastText = textOut;

      // OpenCode's built-in question tool creates a session form and waits for
      // an interactive answer. Headless sessions cannot answer it: cancel the
      // form so the model can continue, and fail fast with a typed error if a
      // question part still stays active after a short grace window.
      const activeQuestions = activeQuestionParts(ordered);
      if (activeQuestions.length) {
        const forms = await listQuestionForms(sessionId);
        let cancelledAny = false;
        for (const form of forms) {
          if (questionFormCancels >= MAX_QUESTION_FORM_CANCELS) break;
          if (await cancelQuestionForm(sessionId, form.id)) {
            questionFormCancels += 1;
            cancelledAny = true;
            log(`[openbridge] opencode serve auto-cancelled OpenCode question form ${form.id}`);
          }
        }
        if (cancelledAny) {
          questionActiveSince.clear();
          assertNotStalled();
          continue;
        }
        if (questionFormCancels >= MAX_QUESTION_FORM_CANCELS) {
          throw questionBlockedError(activeQuestions[0]);
        }
        const now = Date.now();
        const activeIds = new Set(activeQuestions.map((entry) => entry.id));
        for (const key of [...questionActiveSince.keys()]) {
          if (!activeIds.has(key)) questionActiveSince.delete(key);
        }
        for (const entry of activeQuestions) {
          const since = questionActiveSince.get(entry.id);
          if (since === undefined) {
            questionActiveSince.set(entry.id, now);
            continue;
          }
          if (now - since >= interactiveGraceMs) {
            throw questionBlockedError(entry);
          }
        }
        assertNotStalled();
        continue;
      }
      if (questionActiveSince.size) questionActiveSince.clear();

      // Surface a pending permission before terminal/empty evaluation so it
      // becomes a clear rejection error rather than SERVE_EMPTY_ANSWER.
      const pending = await pendingPermission(sessionId);
      if (pending) {
        await replyPermission(sessionId, pending);
        // With the structured tool bridge active, a built-in OpenCode tool
        // (or another MCP server's tool) only reaches a permission prompt;
        // rejecting it is not fatal — the model gets a denied result and can
        // continue with the OpenBridge bridge tools that Claude Code runs.
        if (useBridge && !bridgeAgentUnavailable && bridgePermissionRejects < MAX_BRIDGE_PERMISSION_REJECTS) {
          bridgePermissionRejects += 1;
          log(
            `[openbridge] rejected internal OpenCode tool request (${pending.label}); only Claude Code client tools run in this session`,
          );
          assertNotStalled();
          continue;
        }
        throw new OpenBridgeError(
          `opencode serve requested tool permission (${pending.label}) and the bridge auto-rejected it`,
          {
            code: 'SERVE_PERMISSION_REJECTED',
            hint: `a tool permission request was auto-rejected (${pending.label}); action=${pending.action || 'unknown'}; resource=${pending.resource || '*'}; the free-lane bridge only runs text-only sessions`,
            permissionLabel: pending.label,
            permissionAction: pending.action,
            permissionResource: pending.resource,
          },
        );
      }

      const idle = serveIdleItem(ordered);
      if (idle) {
        const outcome = String(idle.outcome || '').toLowerCase();
        if (outcome === 'failed' || outcome === 'interrupted') {
          const detail = serveRunErrorDetail(idle, ordered);
          const type = typeof detail.type === 'string' && detail.type ? detail.type : undefined;
          const message =
            typeof detail.message === 'string' && detail.message
              ? detail.message
              : type || `the run was ${outcome}`;
          const status = serveErrorStatus(detail);
          const retryAfterMs = serveErrorRetryAfterMs(detail);
          const quotaFailure =
            status === 429 || /free-limit|freeusagelimit|free usage limit|rate.?limit/i.test(`${type || ''} ${message}`);
          let errorMessage = `opencode serve run ${outcome}: ${message}`;
          if (quotaFailure) {
            const reset = formatQuotaResetText(retryAfterMs);
            const scope = isFreeOpencodeModel(modelId) ? 'OpenCode free tier' : 'OpenCode';
            const detail = sanitizeQuotaDetail(message);
            const detailText = detail ? ` ${detail}` : '';
            errorMessage = `OpenBridge: ${scope} temporarily rate-limited${reset ? `, ${reset}` : ''}.${detailText} Try another live free model or a connected provider with /model.`;
          }
          throw new OpenBridgeError(errorMessage, {
            code: outcome === 'interrupted' ? 'SERVE_RUN_INTERRUPTED' : 'SERVE_RUN_FAILED',
            outcome,
            errorType: type,
            errorStatus: status,
            retryAfterMs,
            hint: quotaFailure ? message : undefined,
            ...(detail.retryAfter !== undefined ? { retryAfter: detail.retryAfter } : {}),
          });
        }
        // Run finished: answer with the newest assistant text (or the tool
        // calls encoded in it), or fail fast instead of burning the whole
        // deadline on a genuinely empty answer.
        const served = parseServeToolCalls(textOut || '', allowedTools);
        if (served.toolCalls.length) {
          return finalAnswer({ text: served.text, modelId: modelIdFrom(ordered, modelId), sessionId, toolCalls: served.toolCalls });
        }
        if (textOut === null || textOut === '') {
          throw new OpenBridgeError('opencode serve finished the run without any assistant text', {
            code: 'SERVE_EMPTY_ANSWER',
            hint: 'the model returned no visible text (it may have attempted a tool call the bridge cannot complete)',
          });
        }
        return finalAnswer({ text: textOut, modelId: modelIdFrom(ordered, modelId), sessionId });
      }

      // Legacy/compat path: no `idle` item, so the newest assistant message's
      // own completion marker is authoritative. A completed tool step is not
      // proof the run is over, so only a genuinely terminal non-tool message
      // with stable text is accepted (observed twice).
      const newest = [...ordered].reverse().find((item) => serveMessageKind(item) === 'assistant');
      if (newest && serveMessageComplete(newest)) {
        const finalText = serveMessageText(newest);
        if (finalText) {
          const messageKey = newest.id || newest.info?.id || '';
          const key = `${serveMessageCreated(newest) ?? ''}|${messageKey}|${finalText}`;
          if (key !== stableCompleteKey) {
            stableCompleteKey = key;
            assertNotStalled();
            continue;
          }
          const served = parseServeToolCalls(finalText, allowedTools);
          if (served.toolCalls.length) {
            return finalAnswer({ text: served.text, modelId: modelIdFrom(ordered, modelId), sessionId, toolCalls: served.toolCalls });
          }
          return finalAnswer({ text: finalText, modelId: modelIdFrom(ordered, modelId), sessionId });
        }
        // Empty completion without a terminal idle is ambiguous; deliberately
        // do not throw SERVE_EMPTY_ANSWER here (only a terminal idle proves
        // the run finished with no answer).
        stableCompleteKey = null;
      } else {
        stableCompleteKey = null;
      }
      assertNotStalled();
    }
    const timeoutPhase = progressStarted ? 'mid_stream' : 'first_progress';
    const timeoutIdleMs = Math.max(0, Date.now() - lastProgressAt);
    logServeDiagnostic('timeout', timeoutPhase, timeoutIdleMs);
    throw new OpenBridgeError('opencode serve did not answer before the timeout', {
      code: 'SERVE_TIMEOUT',
      timeoutMs: outerTimeoutMs,
      elapsedMs: Date.now() - pollStartedAt,
      idleMs: timeoutIdleMs,
      phase: timeoutPhase,
      lastMessageId: lastMsgId,
      partialChars,
      hint: lastText ? `last partial message: ${lastText.slice(0, 120)}` : undefined,
    });
  } catch (err) {
    if (pollStartedAt !== null && err && err.code !== 'SERVE_TIMEOUT' && err.code !== 'SERVE_STALLED') {
      const phase = progressStarted ? 'mid_stream' : 'first_progress';
      logServeDiagnostic(err.code === 'SERVE_CANCELLED' ? 'cancelled' : 'aborted', phase, Date.now() - lastProgressAt);
    }
    throw err;
  } finally {
    if (bridgeSettleTimer) clearTimeout(bridgeSettleTimer);
    settleBridgeCalls?.();
    // Bounded, awaited cleanup only once the run has ended: terminal idle
    // (answers/empty/run-failure), an explicit error, timeout, or caller
    // cancellation. An intermediate tool step never throws a false empty
    // answer, so DELETE can never abort a live step for that reason.
    if (sessionId) {
      try {
        await call('DELETE', `/api/session/${sessionId}`, undefined, cleanupTimeoutMs, true);
      } catch (err) {
        log(`[openbridge] opencode serve session cleanup failed: ${err.message}`);
      }
    }
    try {
      detachBridge?.();
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// openbridge state (~/.cache/openbridge/state.json)
// ---------------------------------------------------------------------------
//
// Claude Code cannot reliably persist a gateway model choice across sessions,
// so openbridge remembers /model picks per Claude Code session id. A fresh
// session always starts on the configured default; resuming a session restores
// that session's own pick. This never touches ~/.claude/settings.json.

/** Most recent sessions kept in state.json. */
export const MAX_REMEMBERED_SESSIONS = 100;

const STATE_SERVED_PREFIX = 'claude-code/';

/** Path of openbridge's own state file (respects XDG_CACHE_HOME). */
export function openbridgeStatePath({ env = process.env, homedir = resolveHomedir(env) } = {}) {
  // Exactly ~/.cache/openbridge/state.json, overridable with XDG_CACHE_HOME.
  const base = absoluteEnv(env, ['XDG_CACHE_HOME'], homedir) || join(homedir, '.cache');
  return join(base, 'openbridge', 'state.json');
}

/**
 * Create the state directory owner-only. mkdir's mode only applies to new
 * directories, so chmod too: directories from earlier versions keep their
 * group/other-accessible mode otherwise. POSIX-only; Windows ignores modes and
 * uses the profile ACL. A chmod failure must not break a session.
 */
function ensureStateDirSync(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') { try { chmodSync(dir, 0o700); } catch { /* keep existing mode */ } }
}

async function ensureStateDirAsync(dir) {
  await mkdirAsync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') { try { await chmodAsync(dir, 0o700); } catch { /* keep existing mode */ } }
}

const stateCache = new Map();
const cacheHit = (f, st) => { const c = stateCache.get(f); return c && Date.now() - c.at < 5000 && c.mtimeMs === st.mtimeMs && c.ctimeMs === st.ctimeMs && c.size === st.size ? c.data : null; };
const cacheSet = (f, st, data) => st && data ? stateCache.set(f, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data, at: Date.now() }) : stateCache.delete(f);

export function readOpenbridgeState({ homedir, env = process.env, platform = process.platform } = {}) {
  const file = openbridgeStatePath({ homedir, env, platform });
  try { const hit = cacheHit(file, statSync(file)); if (hit) return hit; } catch { stateCache.delete(file); return null; }
  const raw = readJsonFile(file);
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  try { cacheSet(file, data ? statSync(file) : null, data); } catch { stateCache.delete(file); }
  return data;
}

const STATE_LOCK = { timeoutMs: 15000, staleMs: 60000 };

function withStateLock(file, fn) {
  try { ensureStateDirSync(dirname(file)); } catch { return false; }
  return withFileLockSync(`${file}.lock`, STATE_LOCK, fn);
}

async function withStateLockAsync(file, fn) {
  try { await ensureStateDirAsync(dirname(file)); } catch { return false; }
  return withFileLockAsync(`${file}.lock`, STATE_LOCK, fn);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readOpenbridgeStateForWrite(file) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const raw = JSON.parse(stripUtf8Bom(await readFileAsync(file, 'utf8')));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (attempt < 4) await delay(5 + attempt * 5);
    }
  }
  return null;
}

async function writeOpenbridgeStateForWrite(state, file, owns) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFileAsync(tmp, JSON.stringify(state, null, 2) + String.fromCharCode(10), { mode: 0o600 });
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        if (!await owns()) return false;
        await renameAsync(tmp, file);
        try { cacheSet(file, await statAsync(file), state); } catch { stateCache.delete(file); }
        return true;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 24) {
          await delay(5 + Math.min(40, attempt * 3));
          continue;
        }
        return false;
      }
    }
    return false;
  } finally {
    try { await unlinkAsync(tmp); } catch { /* best effort */ }
  }
}

export function writeOpenbridgeState(state, { homedir, env = process.env, platform = process.platform } = {}) {
  const file = openbridgeStatePath({ homedir, env, platform });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    // Owner-only: state holds session ids and model picks. POSIX modes are
    // ignored on Windows, where the ACL inherited from the profile applies.
    ensureStateDirSync(dirname(file));
    writeFileSync(tmp, JSON.stringify(state, null, 2) + String.fromCharCode(10), { mode: 0o600 });
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        renameSync(tmp, file);
        try { cacheSet(file, statSync(file), state); } catch { stateCache.delete(file); }
        return true;
      } catch (err) {
        // Windows: a concurrent reader/writer briefly locks the target, so the
        // atomic replace can fail with EPERM/EBUSY/EACCES. Back off and retry.
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 24) {
          sleepSync(5 + Math.min(40, attempt * 3));
          continue;
        }
        throw err;
      }
    }
    return false;
  } catch {
    return false; // a read-only cache dir must never break a session
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Read-modify-write helper for state.json. The mutator receives the current
 * state object and returns a shallow patch (or false to abort). Top-level keys
 * the mutator does not mention are preserved, and the whole cycle runs under
 * the state lock so legacy and session writers cannot clobber each other.
 */
export function updateOpenbridgeState(mutator, { homedir, env = process.env, platform = process.platform } = {}) {
  if (typeof mutator !== 'function') return false;
  const file = openbridgeStatePath({ homedir, env, platform });
  const opts = { homedir, env, platform };
  return withStateLock(file, (owns) => {
    const raw = readJsonFile(file);
    const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const patch = mutator(state);
    if (patch === false || patch === null) return false;
    if (patch !== undefined && (typeof patch !== 'object' || Array.isArray(patch))) return false;
    if (!owns()) return false;
    return writeOpenbridgeState(patch ? { ...state, ...patch } : state, opts);
  });
}

/** Async variant of updateOpenbridgeState for request handlers. */
export async function updateOpenbridgeStateAsync(mutator, { homedir, env = process.env, platform = process.platform } = {}) {
  if (typeof mutator !== 'function') return false;
  const file = openbridgeStatePath({ homedir, env, platform });
  return withStateLockAsync(file, async (owns) => {
    const state = (await readOpenbridgeStateForWrite(file)) || {};
    const patch = await mutator(state);
    if (patch === false || patch === null) return false;
    if (patch !== undefined && (typeof patch !== 'object' || Array.isArray(patch))) return false;
    return writeOpenbridgeStateForWrite(patch ? { ...state, ...patch } : state, file, owns);
  });
}

/**
 * Canonical served gateway id for state storage:
 * `claude-code/<provider>/<model-id>`, collapsing a doubled provider segment
 * (nvidia + `nvidia/nemotron-...` -> `claude-code/nvidia/nemotron-...`).
 */
export function servedModelForState(provider, modelId) {
  let raw = String(modelId || '').trim();
  while (raw.startsWith(STATE_SERVED_PREFIX)) raw = raw.slice(STATE_SERVED_PREFIX.length);
  const pid = String(provider || '').trim();
  if (!pid) return raw ? `${STATE_SERVED_PREFIX}${raw}` : null;
  const pp = `${pid}/`;
  while (raw.startsWith(pp)) raw = raw.slice(pp.length);
  return raw ? `${STATE_SERVED_PREFIX}${pid}/${raw}` : null;
}

/**
 * Normalize any model reference into the stored served form:
 * `claude-code/<provider>/<model-id>` (accepts raw `provider/model-id`,
 * already-prefixed ids, and explicit provider/modelId pairs).
 */
export function normalizeServedModel(ref, provider = null, modelId = null) {
  if (provider && modelId) return servedModelForState(provider, modelId);
  let raw = String(ref || '').trim();
  if (!raw) return null;
  while (raw.startsWith(STATE_SERVED_PREFIX)) raw = raw.slice(STATE_SERVED_PREFIX.length);
  const slash = raw.indexOf('/');
  if (slash <= 0) return raw ? `${STATE_SERVED_PREFIX}${raw}` : null;
  const pid = raw.slice(0, slash);
  let id = raw.slice(slash + 1);
  const pp = `${pid}/`;
  while (id.startsWith(pp)) id = id.slice(pp.length);
  return id ? `${STATE_SERVED_PREFIX}${pid}/${id}` : null;
}

function prunedSessions(sessions) {
  const entries = Object.entries(sessions).map(([id, entry], index) => ({ id, entry, index }));
  entries.sort((a, b) => {
    const ta = Date.parse(a.entry && a.entry.updatedAt) || 0;
    const tb = Date.parse(b.entry && b.entry.updatedAt) || 0;
    return tb - ta || b.index - a.index;
  });
  const out = {};
  for (const { id, entry } of entries.slice(0, MAX_REMEMBERED_SESSIONS)) out[id] = entry;
  return out;
}

/** Read all per-session model entries (never throws). */
export function readSessionModels({ homedir, env = process.env, platform = process.platform } = {}) {
  const state = readOpenbridgeState({ homedir, env, platform });
  const sessions = state && state.sessions && typeof state.sessions === 'object' && !Array.isArray(state.sessions)
    ? state.sessions
    : {};
  return sessions;
}

/**
 * Remember the /model pick for one Claude Code session without touching the
 * default used by future fresh sessions. Stores
 * `sessions[sessionId] = { model: "claude-code/<provider>/<model-id>", updatedAt }`
 * and prunes to the 100 most recently updated sessions.
 */
export function rememberSessionModel({ sessionId, provider = null, modelId = null, model = null, now = Date.now(), expectedRevision, expectedModel, ...opts } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  const served = model ? normalizeServedModel(model) : normalizeServedModel(null, provider, modelId);
  if (!served) return false;
  return updateOpenbridgeState((state) => {
    const previous = state.sessions && typeof state.sessions === 'object' && !Array.isArray(state.sessions) ? state.sessions : {};
    const current = previous[sid];
    const currentRev = current && Number.isInteger(current.revision) ? current.revision : 0;
    const currentModel = current ? normalizeServedModel(typeof current === 'string' ? current : current.model) : null;
    if (expectedRevision !== undefined && currentRev !== expectedRevision) return false;
    if (expectedModel !== undefined && currentModel !== (expectedModel ? normalizeServedModel(expectedModel) : null)) return false;
    const existing = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const sessions = { ...previous, [sid]: { ...existing, model: served, updatedAt: new Date(now).toISOString(), revision: currentRev + 1 } };
    return { revision: (Number.isInteger(state.revision) ? state.revision : 0) + 1, sessions: prunedSessions(sessions) };
  }, opts);
}

/** Async state write used by request handlers so lock contention never blocks the event loop. */
export async function rememberSessionModelAsync({ sessionId, provider = null, modelId = null, model = null, now = Date.now(), expectedRevision, expectedModel, ...opts } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  const served = model ? normalizeServedModel(model) : normalizeServedModel(null, provider, modelId);
  if (!served) return false;
  return updateOpenbridgeStateAsync(async (state) => {
    const previous = state.sessions && typeof state.sessions === 'object' && !Array.isArray(state.sessions) ? state.sessions : {};
    const current = previous[sid];
    const currentRev = current && Number.isInteger(current.revision) ? current.revision : 0;
    const currentModel = current ? normalizeServedModel(typeof current === 'string' ? current : current.model) : null;
    if (expectedRevision !== undefined && currentRev !== expectedRevision) return false;
    if (expectedModel !== undefined && currentModel !== (expectedModel ? normalizeServedModel(expectedModel) : null)) return false;
    const existing = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const sessions = { ...previous, [sid]: {
      ...existing,
      model: served,
      updatedAt: new Date(now).toISOString(),
      revision: currentRev + 1,
    } };
    return {
      revision: (Number.isInteger(state.revision) ? state.revision : 0) + 1,
      sessions: prunedSessions(sessions),
    };
  }, opts);
}

/** Alias kept for callers that prefer the explicit "selection" name. */
export const rememberSessionModelSelection = rememberSessionModel;
export const rememberSessionModelSelectionAsync = rememberSessionModelAsync;

/** The saved model for one Claude Code session, or null. */
export function readSessionModel(sessionId, { homedir, env = process.env, platform = process.platform } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const sessions = readSessionModels({ homedir, env, platform });
  const entry = sessions[sid];
  if (!entry) return null;
  const raw = typeof entry === 'string' ? entry : entry.model;
  const model = normalizeServedModel(raw);
  if (!model) return null;
  return { sessionId: sid, model, updatedAt: (entry && entry.updatedAt) || null, revision: Number.isInteger(entry?.revision) ? entry.revision : 0 };
}

export async function readSessionModelAsync(sessionId, opts = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const file = openbridgeStatePath(opts);
  let state;
  try { state = cacheHit(file, await statAsync(file)); } catch { stateCache.delete(file); return null; }
  if (!state) {
    for (let i = 0; i < 4 && !state; i++) {
      try { const raw = JSON.parse(stripUtf8Bom(await readFileAsync(file, 'utf8'))); state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null; }
      catch (err) { if (err?.code === 'ENOENT' || i === 3) break; await new Promise((r) => setTimeout(r, 10)); }
    }
    try { cacheSet(file, state ? await statAsync(file) : null, state); } catch { stateCache.delete(file); }
  }
  const entry = state?.sessions?.[sid];
  const model = entry ? normalizeServedModel(typeof entry === 'string' ? entry : entry.model) : null;
  return model ? { sessionId: sid, model, updatedAt: entry.updatedAt || null, revision: Number.isInteger(entry?.revision) ? entry.revision : 0 } : null;
}

export const readSessionModelSelection = readSessionModel;

export const MAX_FAVORITES = 50;

function parseFavoriteRef(ref, provider = null, modelId = null) {
  const served = ref ? normalizeServedModel(ref) : normalizeServedModel(null, provider, modelId);
  const raw = served?.startsWith(STATE_SERVED_PREFIX) ? served.slice(STATE_SERVED_PREFIX.length) : '';
  const slash = raw.indexOf('/');
  return slash > 0 && slash < raw.length - 1 ? { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1), key: served.toLowerCase() } : null;
}

function normalizeFavoritesList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const item of list) {
    const p = typeof item === 'string' ? parseFavoriteRef(item) : item && typeof item === 'object' ? parseFavoriteRef(null, item.provider, item.modelId) : null;
    if (!p || seen.has(p.key)) continue;
    seen.add(p.key);
    out.push({ provider: p.provider, modelId: p.modelId, ...(typeof item?.addedAt === 'string' && item.addedAt ? { addedAt: item.addedAt } : {}), ...(typeof item?.note === 'string' && item.note.trim() ? { note: item.note.trim() } : {}) });
    if (out.length >= MAX_FAVORITES) break;
  }
  return out;
}

export const readFavorites = (opts = {}) => normalizeFavoritesList(readOpenbridgeState(opts)?.favorites);

function updateFavorites({ provider = null, modelId = null, model = null, ...opts }, fn) {
  const parsed = parseFavoriteRef(model, provider, modelId);
  if (!parsed) return false;
  return updateOpenbridgeState((state) => {
    const next = fn(normalizeFavoritesList(state.favorites), parsed);
    if (!next) return false;
    return { revision: (Number.isInteger(state.revision) ? state.revision : 0) + 1, favorites: next.slice(-MAX_FAVORITES) };
  }, opts);
}

export const addFavorite = ({ note = null, now = Date.now(), ...opts } = {}) => updateFavorites(opts, (cur, p) => [
  ...cur.filter((f) => `${STATE_SERVED_PREFIX}${f.provider}/${f.modelId}`.toLowerCase() !== p.key),
  { provider: p.provider, modelId: p.modelId, addedAt: new Date(now).toISOString(), ...(typeof note === 'string' && note.trim() ? { note: note.trim() } : {}) },
]);

export const removeFavorite = (opts = {}) => updateFavorites(opts, (cur, p) => {
  const next = cur.filter((f) => `${STATE_SERVED_PREFIX}${f.provider}/${f.modelId}`.toLowerCase() !== p.key);
  return next.length === cur.length ? null : next;
});

/**
 * Legacy single-pick helper kept for older callers. New code uses
 * rememberSessionModel()/readSessionModel(); the CLI never consults the global
 * pick for fresh sessions.
 */
export function rememberModelSelection({ provider, modelId, now = Date.now(), ...opts } = {}) {
  if (!provider || !modelId) return false;
  return updateOpenbridgeState(() => ({
    lastModel: provider + '/' + modelId,
    updatedAt: new Date(now).toISOString(),
  }), opts);
}

/** Async variant used by the request path so a saved `/model` default never blocks. */
export async function rememberModelSelectionAsync({ provider, modelId, now = Date.now(), ...opts } = {}) {
  if (!provider || !modelId) return false;
  return updateOpenbridgeStateAsync(() => ({
    lastModel: provider + '/' + modelId,
    updatedAt: new Date(now).toISOString(),
  }), opts);
}

/** Legacy global remembered pick, if any (normalized without `claude-code/`). */
export function readRememberedModel(opts = {}) {
  const state = readOpenbridgeState(opts);
  const raw = state && typeof state.lastModel === 'string' ? state.lastModel.trim() : '';
  const lastModel = raw ? stripModelIdPrefix(raw) : null;
  return lastModel ? { lastModel, updatedAt: state.updatedAt || null } : null;
}

const MAX_STATS_DAYS = 30, MAX_STATS_SAMPLES = 128;
const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
const pct = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))] : null);
const blankCounters = () => ({ requests: 0, ok: 0, errors: 0, authFailures: 0, inputTokens: 0, outputTokens: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, latencySum: 0, latencyCount: 0, latencyMin: null, latencyMax: null });
const addLat = (t, minV, maxV, sum, cnt) => { t.latencySum += sum; t.latencyCount += cnt; if (Number.isFinite(minV)) t.latencyMin = t.latencyMin === null ? minV : Math.min(t.latencyMin, minV); if (Number.isFinite(maxV)) t.latencyMax = t.latencyMax === null ? maxV : Math.max(t.latencyMax, maxV); };
const bumpEntry = (cur, ev, inp, out, cr, cw, estIn, estOut, ms) => {
  const e = { ...blankCounters(), ...cur };
  e.requests += 1; e[ev.ok ? 'ok' : 'errors'] += 1; if (ev.authFailure) e.authFailures += 1;
  e.inputTokens += inp; e.outputTokens += out; e.cacheReadTokens += cr; e.cacheWriteTokens += cw;
  if (estIn) e.estimatedInputTokens += inp; if (estOut) e.estimatedOutputTokens += out;
  if (ms !== null) addLat(e, ms, ms, ms, 1);
  return e;
};

function applyStatsEvents(state, events) {
  const prev = state.stats && typeof state.stats === 'object' && !Array.isArray(state.stats) ? state.stats : {};
  const buckets = prev.buckets && typeof prev.buckets === 'object' && !Array.isArray(prev.buckets) ? { ...prev.buckets } : {};
  for (const ev of Array.isArray(events) ? events : [events]) {
    if (!ev || typeof ev !== 'object') continue;
    const day = new Date(ev.ts || Date.now()).toISOString().slice(0, 10), cur = buckets[day] && typeof buckets[day] === 'object' ? buckets[day] : {};
    const inp = num(ev.inputTokens), out = num(ev.outputTokens), cr = num(ev.cacheReadTokens), cw = num(ev.cacheWriteTokens), estIn = ev.estimatedInput ?? ev.estimated, estOut = ev.estimatedOutput ?? ev.estimated;
    const ms = Number.isFinite(ev.latencyMs) && ev.latencyMs >= 0 ? Math.round(ev.latencyMs) : null;
    const b = { free: 0, paid: 0, failovers: 0, ...bumpEntry(cur, ev, inp, out, cr, cw, estIn, estOut, ms), failoverReasons: { ...(cur.failoverReasons || {}) }, latencySamples: Array.isArray(cur.latencySamples) ? [...cur.latencySamples] : [], byModel: { ...(cur.byModel || {}) } };
    b[ev.free ? 'free' : 'paid'] += 1;
    if (ev.failover) { b.failovers += 1; const r = String(ev.failoverReason || ev.status || 'auth'); b.failoverReasons[r] = num(b.failoverReasons[r]) + 1; }
    if (ms !== null) b.latencySamples = [...b.latencySamples, ms].slice(-MAX_STATS_SAMPLES);
    const provider = String(ev.provider || 'unknown'), modelId = String(ev.modelId || 'unknown');
    b.byModel[`${provider}/${modelId}`] = { provider, modelId, free: Boolean(ev.free), ...bumpEntry(b.byModel[`${provider}/${modelId}`], ev, inp, out, cr, cw, estIn, estOut, ms) };
    buckets[day] = b;
  }
  const pruned = {}; for (const d of Object.keys(buckets).sort().slice(-MAX_STATS_DAYS)) pruned[d] = buckets[d];
  return { stats: { version: 1, updatedAt: new Date().toISOString(), buckets: pruned } };
}

export const recordStats = (events, opts = {}) => updateOpenbridgeState((state) => applyStatsEvents(state, events), opts);
export const recordStatsAsync = (events, opts = {}) => updateOpenbridgeStateAsync((state) => applyStatsEvents(state, events), opts);
export const resetStats = (opts = {}) => updateOpenbridgeState(() => ({ stats: { version: 1, updatedAt: new Date().toISOString(), buckets: {} } }), opts);

export function parseSinceWindow(since, now = Date.now()) {
  if (!since || since === 'all') return null;
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
  if (dateMatch) {
    const year = Number(dateMatch[1]), month = Number(dateMatch[2]) - 1, day = Number(dateMatch[3]);
    const date = new Date(Date.UTC(year, month, day));
    const valid = !Number.isNaN(date.getTime())
      && date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day;
    if (!valid) {
      throw Object.assign(new Error(`Invalid --since date "${since}" (expected a real YYYY-MM-DD date)`), { usageError: true });
    }
    return since;
  }
  const m = String(since).trim().match(/^(\d+)([hdw])$/i);
  if (!m) throw Object.assign(new Error(`Invalid --since window "${since}" (expected e.g. 24h, 7d, 2w, YYYY-MM-DD, or all)`), { usageError: true });
  const spanMs = Number(m[1]) * { h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2].toLowerCase()];
  const cutoff = new Date(now - spanMs);
  if (Number.isNaN(cutoff.getTime())) {
    throw Object.assign(new Error(`Invalid --since window "${since}" (window is too large)`), { usageError: true });
  }
  return cutoff.toISOString().slice(0, 10);
}

export function readStats({ since = null, now = Date.now(), ...opts } = {}) {
  const cutoff = parseSinceWindow(since, now), raw = readOpenbridgeState(opts)?.stats, samples = [], modelMap = new Map();
  const agg = { ...blankCounters(), free: 0, paid: 0, failovers: 0 }, reasons = {};
  const mergeSum = (dst, src) => { for (const f of Object.keys(blankCounters())) if (!f.startsWith('latency')) dst[f] += num(src[f]); addLat(dst, src.latencyMin, src.latencyMax, num(src.latencySum), num(src.latencyCount)); };
  for (const [day, b] of Object.entries(raw && typeof raw.buckets === 'object' ? raw.buckets : {})) {
    if (!b || (cutoff && day < cutoff)) continue;
    mergeSum(agg, b); agg.free += num(b.free); agg.paid += num(b.paid); agg.failovers += num(b.failovers);
    for (const [r, c] of Object.entries(b.failoverReasons || {})) reasons[r] = num(reasons[r]) + num(c);
    if (Array.isArray(b.latencySamples)) samples.push(...b.latencySamples.filter(Number.isFinite));
    for (const [k, m] of Object.entries(b.byModel || {})) { const cur = modelMap.get(k) || { provider: m.provider, modelId: m.modelId, free: Boolean(m.free), ...blankCounters() }; mergeSum(cur, m); modelMap.set(k, cur); }
  }
  samples.sort((a, b) => a - b);
  // Version 1 buckets call each completed routing attempt a request. Keep the disk format intact.
  const models = [...modelMap.values()].map(({ requests, ...m }) => ({ ...m, attempts: requests, estimatedTokens: m.estimatedInputTokens + m.estimatedOutputTokens, avgLatencyMs: m.latencyCount ? Math.round(m.latencySum / m.latencyCount) : null })).sort((a, b) => b.attempts - a.attempts || a.provider.localeCompare(b.provider));
  return { statePath: openbridgeStatePath(opts), since: since || 'all', updatedAt: raw?.updatedAt || null, retentionDays: MAX_STATS_DAYS, totals: { attempts: agg.requests, ok: agg.ok, errors: agg.errors, free: agg.free, paid: agg.paid }, tokens: { input: agg.inputTokens, output: agg.outputTokens, estimatedInput: agg.estimatedInputTokens, estimatedOutput: agg.estimatedOutputTokens }, cache: { read: agg.cacheReadTokens, write: agg.cacheWriteTokens, hitRate: agg.inputTokens + agg.cacheReadTokens > 0 ? Number((agg.cacheReadTokens / (agg.inputTokens + agg.cacheReadTokens)).toFixed(4)) : 0 }, latency: { avgMs: agg.latencyCount ? Math.round(agg.latencySum / agg.latencyCount) : null, p50Ms: pct(samples, 0.5), p95Ms: pct(samples, 0.95), minMs: agg.latencyMin, maxMs: agg.latencyMax }, failover: { attempts: agg.failovers, authFailures: agg.authFailures, reasons }, models };
}

export function formatStats(s) {
  const ms = (v) => (v == null ? '-' : `${v}ms`), reasons = Object.entries(s.failover.reasons).map(([k, v]) => `${k}:${v}`).join(', ');
  return [`OpenBridge stats (since: ${s.since}, file: ${s.statePath})`, `Attempts: ${s.totals.attempts} (${s.totals.ok} ok, ${s.totals.errors} err) | free: ${s.totals.free}, paid: ${s.totals.paid}`, `Tokens:   in=${s.tokens.input} (est ${s.tokens.estimatedInput}), out=${s.tokens.output} (est ${s.tokens.estimatedOutput})`, `Cache:    read=${s.cache.read}, write=${s.cache.write} (hit rate ${(s.cache.hitRate * 100).toFixed(1)}%)`, `Latency:  avg=${ms(s.latency.avgMs)}, p50=${ms(s.latency.p50Ms)}, p95=${ms(s.latency.p95Ms)}, min=${ms(s.latency.minMs)}, max=${ms(s.latency.maxMs)}`, `Failover: attempts=${s.failover.attempts}, auth_failures=${s.failover.authFailures}${reasons ? ` (${reasons})` : ''}`, ...(s.models.length ? ['By provider/model:', ...s.models.map((m) => `  ${m.provider}/${m.modelId}${m.free ? ' [free]' : ''}: attempts=${m.attempts} ok=${m.ok} err=${m.errors} in=${m.inputTokens} out=${m.outputTokens} avg=${ms(m.avgLatencyMs)}`)] : [])].join('\n') + '\n';
}

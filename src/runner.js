// src/runner.js — scoped child-process launcher for the `claude` CLI.
//
// Finds claude on PATH (or CLAUDE_PATH), spawns it with stdio inherited and a
// tightly scoped environment pointing at the ephemeral local proxy, forwards
// signals, and guarantees proxy shutdown when claude exits.

import { withFileLockSync } from './file-lock.js';
import { spawnSafe, spawnSyncSafe } from './spawn.js';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { constants as osConstants } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Locate the claude executable. Returns null when not installed. */
export function findClaudeExecutable({ env = process.env, platform = process.platform } = {}) {
  if (env.CLAUDE_PATH) {
    try {
      if (statSync(env.CLAUDE_PATH).isFile()) return env.CLAUDE_PATH;
    } catch {
      /* fall through to PATH scan */
    }
  }
  const pathStr = env.PATH || '';
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT || '').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  const seen = new Set();
  for (const dir of pathStr.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `claude${ext}`);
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

export function claudeNotFoundHint() {
  return [
    'Claude Code CLI not found on PATH.',
    '',
    'Install it with one of:',
    '  npm install -g @anthropic-ai/claude-code',
    '  brew install claude-code        (macOS)',
    '  see https://docs.claude.com/en/docs/claude-code/setup',
    '',
    'If claude is installed somewhere not on PATH, set CLAUDE_PATH to the executable.',
  ].join('\n');
}

/** True when the forwarded claude args already choose a model. */
export function hasModelFlag(args = []) {
  return (args || []).some((a) => a === '--model' || a === '-m' || a.startsWith('--model='));
}

/** True when the forwarded claude args already provide `--settings`. */
export function hasSettingsFlag(args = []) {
  return (args || []).some(
    (a) => a === '--settings' || a === '-settings' || a.startsWith('--settings=') || a.startsWith('-settings='),
  );
}

/** Value supplied after --settings, or null when no settings flag exists. */
export function getSettingsFlagValue(args = []) {
  const list = args || [];
  for (let i = 0; i < list.length; i += 1) {
    const a = String(list[i] || '');
    if (a === '--settings' || a === '-settings') return String(list[i + 1] || '');
    if (a.startsWith('--settings=')) return a.slice('--settings='.length);
    if (a.startsWith('-settings=')) return a.slice('-settings='.length);
  }
  return null;
}

/** Remove all --settings flags/values from forwarded args. */
export function stripSettingsFlag(args = []) {
  const list = args || [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const a = String(list[i] || '');
    if (a === '--settings' || a === '-settings') {
      i += 1;
      continue;
    }
    if (a.startsWith('--settings=') || a.startsWith('-settings=')) continue;
    out.push(list[i]);
  }
  return out;
}

/** Read a custom --settings path or inline JSON object without mutating it. */
export function readCustomSettingsValue(value, cwd = process.cwd()) {
  try {
    const rawValue = String(value || '').trim();
    const raw = rawValue.startsWith('{') ? rawValue : readFileSync(resolve(cwd, rawValue), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'settings must be a JSON object' };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/** Merge a permission overlay into custom settings, preserving user keys/hooks/rules. */
export function mergePermissionOverlay(baseSettings = {}, overlay = {}) {
  const clone = JSON.parse(JSON.stringify(baseSettings || {}));
  const baseHooks = clone.hooks && typeof clone.hooks === 'object' && !Array.isArray(clone.hooks) ? clone.hooks : {};
  const basePermissions = clone.permissions && typeof clone.permissions === 'object' && !Array.isArray(clone.permissions)
    ? clone.permissions
    : {};

  for (const [key, value] of Object.entries(overlay || {})) {
    if (key === 'permissions' || key === 'hooks') continue;
    clone[key] = value;
  }
  if (overlay?.permissions && typeof overlay.permissions === 'object') {
    const merged = { ...basePermissions, ...overlay.permissions };
    const allow = [...new Set([
      ...(Array.isArray(basePermissions.allow) ? basePermissions.allow : []),
      ...(Array.isArray(overlay.permissions.allow) ? overlay.permissions.allow : []),
    ])];
    delete merged.allow;
    if (allow.length) merged.allow = allow;
    if (Object.hasOwn(basePermissions, 'disableAutoMode')) merged.disableAutoMode = basePermissions.disableAutoMode;
    clone.permissions = merged;
  }
  if (overlay?.hooks && typeof overlay.hooks === 'object') {
    const mergedHooks = { ...baseHooks };
    for (const [event, additions] of Object.entries(overlay.hooks)) {
      if (!Array.isArray(additions)) continue;
      const existing = Array.isArray(mergedHooks[event]) ? mergedHooks[event] : [];
      const seen = new Set(existing.map((entry) => JSON.stringify(entry)));
      const next = [...existing];
      for (const entry of additions) {
        const key = JSON.stringify(entry);
        if (!seen.has(key)) {
          seen.add(key);
          next.push(entry);
        }
      }
      mergedHooks[event] = next;
    }
    clone.hooks = mergedHooks;
  }
  return clone;
}

/**
 * True when claude is resuming an existing conversation. In that case the
 * transcript's own model (the user's last /model pick) must win, so neither
 * ANTHROPIC_MODEL nor `--model` may be injected.
 */
export function hasResumeFlag(args = []) {
  return (args || []).some(
    (a) =>
      a === '--resume' ||
      a === '-r' ||
      a === '-c' ||
      a === '--continue' ||
      a.startsWith('--resume=') ||
      a.startsWith('-r=') ||
      a.startsWith('--continue='),
  );
}

/**
 * Explicit session id from `--resume <id>` / `-r <id>` / `--resume=<id>`.
 * Returns null for `--continue`, `-c`, or a bare `--resume` picker.
 */
export function extractResumeSessionId(args = []) {
  const list = args || [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] || '');
    if (a.startsWith('--resume=')) {
      const v = a.slice('--resume='.length).trim();
      return v || null;
    }
    if (a.startsWith('-r=')) {
      const v = a.slice('-r='.length).trim();
      return v || null;
    }
    if (a === '--resume' || a === '-r') {
      const next = list[i + 1];
      if (typeof next === 'string' && next && !next.startsWith('-') && !/\s/.test(next)) return next;
      return null;
    }
  }
  return null;
}

/**
 * Only pass `--model` to claude when the user explicitly passed openbridge
 * `-m/--model`. Normal fresh sessions must not receive CLI `--model` because it
 * overrides `/model` mid-session; they get their initial model from the
 * ANTHROPIC_DEFAULT_*_MODEL env vars and the isolated settings file instead.
 */
export function withInitialModel(args = [], model, { force = false } = {}) {
  if (!force || !model || hasModelFlag(args)) return args || [];
  return ['--model', model, ...(args || [])];
}

/** Prepend `--settings <path>` unless claude's own args already select one. */
export function withSettingsFile(args = [], settingsPath) {
  if (!settingsPath || hasSettingsFlag(args)) return args || [];
  return ['--settings', settingsPath, ...(args || [])];
}

const LEGACY_LAUNCH_SETTINGS_RE = /^launch-settings-\d+-\d+\.json$/;
const LAUNCH_SETTINGS_DIR_RE = /^launch-settings-\d+-\d+$/;

export function sweepStaleLaunchSettings({ env = process.env, homedir = osHomedir(), now = Date.now(), maxAgeMs = 86400000 } = {}) {
  const dir = join(String(env?.XDG_CACHE_HOME || '').trim() || join(homedir, '.cache'), 'openbridge');
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      const legacyFile = LEGACY_LAUNCH_SETTINGS_RE.test(name);
      const launchDir = !legacyFile && LAUNCH_SETTINGS_DIR_RE.test(name);
      if (!legacyFile && !launchDir) continue;
      const target = join(dir, name);
      try {
        const st = lstatSync(target);
        if (st.isSymbolicLink()) continue;
        if (legacyFile && !st.isFile()) continue;
        if (launchDir && !st.isDirectory()) continue;
        let newest = st.mtimeMs;
        if (launchDir) {
          try {
            for (const child of readdirSync(target)) {
              const cs = lstatSync(join(target, child));
              if (cs.mtimeMs > newest) newest = cs.mtimeMs;
            }
          } catch {
            /* unreadable directory: fall back to its own mtime */
          }
        }
        if (now - newest < maxAgeMs) continue;
        if (launchDir) rmSync(target, { recursive: true, force: true });
        else unlinkSync(target);
        removed += 1;
      } catch {
        /* best effort: another process may have cleaned or locked it */
      }
    }
  } catch {
    /* cache directory missing/unreadable */
  }
  return removed;
}

/**
 * Create a session-scoped `--settings` JSON file seeded with the initial model.
 * It lives in a dedicated per-launch directory:
 * `<cache>/openbridge/launch-settings-<pid>-<timestamp>/settings.json`.
 * The directory is mode 0700 and the file 0600 where supported. It respects
 * XDG_CACHE_HOME and must be cleaned up when openbridge exits.
 */
export function createLaunchSettings({
  model,
  allowEmpty = false,
  extraSettings = null,
  env = process.env,
  homedir = osHomedir(),
  pid = process.pid,
  now = Date.now(),
} = {}) {
  if (!model && !allowEmpty && !(extraSettings && Object.keys(extraSettings).length)) return null;
  const base = String(env?.XDG_CACHE_HOME || '').trim() || join(homedir, '.cache');
  const dir = join(base, 'openbridge');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepStaleLaunchSettings({ env, homedir });
  let stamp = Number(now) || Date.now();
  let launchDir = join(dir, `launch-settings-${pid}-${stamp}`);
  while (existsSync(launchDir)) {
    stamp += 1;
    launchDir = join(dir, `launch-settings-${pid}-${stamp}`);
  }
  mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(launchDir, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  const file = join(launchDir, 'settings.json');
  const payload = {
    ...(extraSettings && typeof extraSettings === 'object' ? extraSettings : {}),
    ...(model ? { model } : {}),
  };
  writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  let cleaned = false;
  return {
    path: file,
    directory: launchDir,
    model,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        /* best effort */
      }
      try {
        if (existsSync(launchDir)) rmSync(launchDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

/** Path to Claude Code's user settings.json (respects CLAUDE_CONFIG_DIR). */
export function claudeUserSettingsPath({ env = process.env, homedir = osHomedir() } = {}) {
  const custom = String(env?.CLAUDE_CONFIG_DIR || '').trim();
  const dir = custom || join(homedir || osHomedir(), '.claude');
  return join(dir, 'settings.json');
}

/** Read the user's Claude settings without modifying them (for statusLine safety). */
export function readClaudeUserSettings({ env = process.env, homedir = osHomedir() } = {}) {
  try {
    const file = claudeUserSettingsPath({ env, homedir });
    if (!existsSync(file)) return {};
    return safeParseObject(readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

/** Read project Claude settings (settings.json then settings.local.json). */
export function readClaudeProjectSettings({ cwd = process.cwd() } = {}) {
  const merged = {};
  for (const name of ['settings.json', 'settings.local.json']) {
    try {
      const file = join(cwd, '.claude', name);
      if (!existsSync(file)) continue;
      const parsed = safeParseObject(readFileSync(file, 'utf8'));
      if (parsed) Object.assign(merged, parsed);
    } catch {
      /* unreadable project settings do not block launch */
    }
  }
  return merged;
}

/** Report which scope owns an existing custom Claude statusLine, if any. */
export function detectClaudeStatusLine({ env = process.env, homedir = osHomedir(), cwd = process.cwd() } = {}) {
  const project = readClaudeProjectSettings({ cwd });
  if (project && project.statusLine) return { present: true, source: 'project', statusLine: project.statusLine };
  const user = readClaudeUserSettings({ env, homedir });
  if (user && user.statusLine) return { present: true, source: 'user', statusLine: user.statusLine };
  return { present: false, source: null, statusLine: null };
}

/** Build Claude Code's per-launch statusLine settings block. */
export function buildStatusLineSettings({ url, tabId = '', timeoutMs = 300 } = {}) {
  if (!url) return null;
  const script = fileURLToPath(new URL('../bin/statusline.js', import.meta.url));
  const quote = (value) => {
    const clean = String(value ?? '').replace(/[\r\n\u0000]/g, ' ');
    if (process.platform === 'win32') return `"${clean.replace(/"/g, '""')}"`;
    return `'${clean.replace(/'/g, `'\\''`)}'`;
  };
  const command = `${quote(process.execPath)} ${quote(script)} --url ${quote(url)} --tab ${quote(tabId)} --timeout ${quote(timeoutMs)}`;
  return { type: 'command', command };
}

function isGatewayModelValue(value) {
  return typeof value === 'string' && (value.trim().startsWith('claude-code/') || value.trim().startsWith('claude-ob-'));
}

function safeParseObject(text) {
  try {
    // Windows editors may save JSON with a leading UTF-8 BOM; strip it before parsing.
    const source = typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const parsed = JSON.parse(source);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Read Claude Code's saved `/model` default (raw value, before sanitizing). */
export function readClaudeUserModel({ env = process.env, homedir = osHomedir() } = {}) {
  const file = claudeUserSettingsPath({ env, homedir });
  try {
    if (!existsSync(file)) return null;
    const parsed = safeParseObject(readFileSync(file, 'utf8'));
    const model = parsed && typeof parsed.model === 'string' ? parsed.model.trim() : '';
    return model || null;
  } catch {
    return null;
  }
}

/** Detect the installed Claude Code version for backward-compatible env flags. */
export function detectClaudeVersion({ execPath, env = process.env, platform = process.platform } = {}) {
  if (!execPath) return null;
  try {
    const childEnv = scrubInheritedEnv(env);
    const res = spawnSyncSafe(execPath, ['--version'], { encoding: 'utf8', timeout: 5000, env: childEnv, windowsHide: true }, { platform, env: childEnv });
    const text = `${res.stdout || ''}${res.stderr || ''}`;
    const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
    return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
  } catch {
    return null;
  }
}

/** `ANTHROPIC_DEFAULT_MODEL` exists in Claude Code v2.1.236+. */
export function claudeSupportsDefaultModel(version) {
  if (!version) return true; // unknown/new builds: use the modern, non-locking default
  const [major, minor, patch] = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 236)));
}

const SETTINGS_LOCK = { timeoutMs: 2000, staleMs: 5000, protectLive: true };

/**
 * Snapshot `~/.claude/settings.json` before launching claude and make sure a
 * gateway model id (`claude-code/...`) is never left behind in it. Claude Code
 * writes /model picks into its global settings; our per-launch `--settings`
 * isolates that, and this guard captures/repairs any leak on launch and exit.
 */
export function createClaudeSettingsGuard({
  env = process.env,
  homedir = osHomedir(),
  onSelectedGatewayModel = null,
} = {}) {
  const file = claudeUserSettingsPath({ env, homedir });
  let snapshot = { exists: false, raw: null, json: null };
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      snapshot = { exists: true, raw, json: safeParseObject(raw) };
    }
  } catch {
    /* unreadable settings: guard becomes a no-op */
  }
  const originalModel =
    snapshot.json && typeof snapshot.json.model === 'string' && snapshot.json.model.trim() && !isGatewayModelValue(snapshot.json.model)
      ? snapshot.json.model
      : null;

  const sanitize = ({ capture = false } = {}) => {
    try {
      if (!existsSync(file)) return;
      withFileLockSync(`${file}.openbridge.lock`, SETTINGS_LOCK, (owns) => {
        if (!existsSync(file)) return;
        const raw = readFileSync(file, 'utf8');
        const current = safeParseObject(raw);
        if (!current || !isGatewayModelValue(current.model)) return;
        if (capture && typeof onSelectedGatewayModel === 'function') {
          try { onSelectedGatewayModel(current.model); } catch { /* best effort */ }
        }
        // Capturing the selection can block while another writer takes over.
        if (!owns()) return;
        if (originalModel) current.model = originalModel;
        else delete current.model;
        const keys = Object.keys(current);
        if (!snapshot.exists && keys.length === 0) {
          unlinkSync(file);
          return;
        }
        writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
      });
    } catch {
      /* never let settings cleanup break the session */
    }
  };

  // Also repair a leak left by an earlier session before launching claude.
  sanitize();

  let cleaned = false;
  return {
    path: file,
    snapshot,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      sanitize({ capture: true });
    },
  };
}

/**
 * Scoped environment for the claude child process.
 *
 * ANTHROPIC_MODEL is deliberately NOT set for normal runs: Claude Code prints
 * "ANTHROPIC_MODEL is set to ... — new sessions use that while it is set" and
 * would override the user's /model choice every time a session is resumed.
 * It is only pinned when the user passed openbridge -m/--model explicitly.
 */
/**
 * Diagnostic note when the launch model has no context-window metadata in the
 * OpenCode catalog. The Claude Code child then has no
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, so Claude Code falls back to its own
 * default window for an unrecognized model id. Returning the note (instead of
 * staying silent) makes that fallback visible at launch.
 */
export function missingContextWindowNote(model, contextTokens) {
  const ctx = Number(contextTokens);
  if (Number.isFinite(ctx) && ctx > 0) return null;
  const label = String(model || 'the selected model').trim() || 'the selected model';
  return `no context-window metadata for ${label} in the OpenCode catalog; Claude Code keeps its default context window for this model id (set CLAUDE_CODE_MAX_CONTEXT_TOKENS to override)`;
}

export const CLAUDE_PERMISSION_MODES = ['auto-safe', 'default', 'manual', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions', 'auto'];

/** Absolute path to OpenBridge's bundled PreToolUse policy hook. */
export function permissionHookPath() {
  return fileURLToPath(new URL('./permission-hook.js', import.meta.url));
}

function quoteHookArg(value) {
  const text = String(value);
  return process.platform === 'win32'
    ? `"${text.replace(/"/g, '\\"')}"`
    : `'${text.replace(/'/g, "'\\''")}'`;
}

/** Command line Claude Code invokes for the bundled policy hook. */
export function permissionHookCommand({ nodePath = process.execPath, hookPath = permissionHookPath() } = {}) {
  return `${quoteHookArg(nodePath)} ${quoteHookArg(hookPath)}`;
}

/** Build the isolated settings fragment that wires the PreToolUse hook. */
export function buildPermissionHookSettings(command = permissionHookCommand()) {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash|Edit|Write|MultiEdit|Read|Glob|Grep|WebFetch',
          hooks: [{ type: 'command', command, timeout: 5 }],
        },
      ],
    },
  };
}

/** Normalize a Claude Code permission mode; returns null for unknown values. */
export function normalizeClaudePermissionMode(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  return CLAUDE_PERMISSION_MODES.find((mode) => mode.toLowerCase() === lower) || null;
}

/** Parse an allow-rule list from JSON, an array, or comma/newline-separated text. */
export function parseClaudeAllowedTools(value) {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => parseClaudeAllowedTools(entry));
  }
  const raw = String(value ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parseClaudeAllowedTools(parsed);
    } catch {
      /* fall through to plain parsing */
    }
  }
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** True when the forwarded claude args already choose a permission mode. */
export function hasPermissionModeFlag(args = []) {
  return (args || []).some(
    (a) => a === '--permission-mode' || a.startsWith('--permission-mode='),
  );
}

/** True when the forwarded claude args explicitly disable permission prompts. */
export function hasBypassPermissionsFlag(args = []) {
  return (args || []).some(
    (a) => a === '--dangerously-skip-permissions' || a === '--allow-dangerously-skip-permissions',
  );
}

function permissionModeFromArgs(args = []) {
  const list = args || [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] || '');
    if (a.startsWith('--permission-mode=')) return normalizeClaudePermissionMode(a.slice('--permission-mode='.length));
    if (a === '--permission-mode') return normalizeClaudePermissionMode(list[i + 1]);
  }
  return null;
}

/** True when the route can pass through Claude Code's Auto Mode safety check. */
export function claudeRouteSupportsAutoMode({ model = '', anthropicNative = false, viaServe = false, protocol = '' } = {}) {
  const label = String(model || 'the selected model').trim() || 'the selected model';
  const isClaudeModel = /(?:^|\/)claude(?:[-_/]|$)|anthropic/i.test(label.replace(/^claude-code\//, ''));
  return Boolean(anthropicNative) && !viaServe && (!protocol || protocol === 'anthropic-messages') && isClaudeModel;
}

/**
 * Advisory note when the launch route cannot pass through Claude Code's
 * Auto Mode server-side safety check (`safeguards` + `anthropic-beta`).
 */
export function autoModeCompatibilityWarning({ model = '', anthropicNative = false, viaServe = false, protocol = '' } = {}) {
  const label = String(model || 'the selected model').trim() || 'the selected model';
  if (claudeRouteSupportsAutoMode({ model, anthropicNative, viaServe, protocol })) return null;
  return `Auto Mode safety checks are unavailable on ${label} (requires a Claude model on a native Anthropic provider); use shift+tab (accept edits) or --permission-mode acceptEdits for unattended tool runs. Switching /model mid-session to a non-Claude/non-native route cannot enable Auto Mode`;
}

export const OPENBRIDGE_PROJECT_CONFIG_NAMES = ['openbridge.json', '.openbridge.json'];

/**
 * Discover and read an optional project-level OpenBridge config file
 * (`openbridge.json` or `.openbridge.json`).
 *
 * Inside a git repo, walks upward from `cwd` and stops at the nearest `.git`
 * root so an unrelated parent config outside the repo is never picked up.
 * Outside a git repo, checks only `cwd`.
 */
export function readOpenBridgeProjectConfig({ cwd = process.cwd() } = {}) {
  const empty = { path: null, exists: false, error: null, permissionMode: null, allowedTools: [] };
  let start;
  try {
    start = resolve(cwd || process.cwd());
  } catch {
    return empty;
  }
  const hasGitAt = (dir) => {
    try {
      return existsSync(join(dir, '.git'));
    } catch {
      return false;
    }
  };
  let repoRoot = null;
  let cursor = start;
  for (;;) {
    if (hasGitAt(cursor)) {
      repoRoot = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  const dirs = [];
  cursor = start;
  for (;;) {
    dirs.push(cursor);
    if (!repoRoot || cursor === repoRoot) break;
    const parent = dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  let foundPath = null;
  for (const dir of dirs) {
    for (const name of OPENBRIDGE_PROJECT_CONFIG_NAMES) {
      const candidate = join(dir, name);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          foundPath = candidate;
          break;
        }
      } catch {
        /* ignore unreadable candidate */
      }
    }
    if (foundPath) break;
  }
  if (!foundPath) return empty;
  let parsed;
  try {
    parsed = safeParseObject(readFileSync(foundPath, 'utf8'));
  } catch (err) {
    return { ...empty, path: foundPath, exists: true, error: err?.message || String(err) };
  }
  if (!parsed) {
    return { ...empty, path: foundPath, exists: true, error: 'must be a valid JSON object' };
  }
  let permissionMode = null;
  if (parsed.permissionMode !== undefined && parsed.permissionMode !== null) {
    if (typeof parsed.permissionMode !== 'string') {
      return { ...empty, path: foundPath, exists: true, error: 'permissionMode must be a string' };
    }
    permissionMode = parsed.permissionMode.trim() || null;
  }
  let allowedTools = [];
  if (parsed.allowedTools !== undefined && parsed.allowedTools !== null) {
    if (!Array.isArray(parsed.allowedTools) && typeof parsed.allowedTools !== 'string') {
      return { ...empty, path: foundPath, exists: true, error: 'allowedTools must be an array of strings or a string' };
    }
    allowedTools = parseClaudeAllowedTools(parsed.allowedTools);
  }
  return { path: foundPath, exists: true, error: null, permissionMode, allowedTools };
}

/**
 * Resolve the per-launch permission profile for a Claude child process.
 *
 * Non-native/non-Claude routes cannot satisfy Claude Code's Auto Mode safety
 * check, so they default to `acceptEdits` in OpenBridge's isolated `--settings`
 * file. That avoids Auto Mode approval prompts without ever silently enabling
 * `bypassPermissions` or mutating the user's own Claude settings. Native
 * Claude launches are left untouched unless the user explicitly opts in via
 * CLI flags, env vars, or a project-level `openbridge.json` / `.openbridge.json`.
 */
export function resolveClaudePermissionProfile({
  model = '',
  anthropicNative = false,
  viaServe = false,
  protocol = '',
  claudeArgs = [],
  env = {},
  permissionMode = null,
  allowedTools = [],
  projectConfig = null,
} = {}) {
  const supportsAutoMode = claudeRouteSupportsAutoMode({ model, anthropicNative, viaServe, protocol });
  const envModeRaw = typeof env?.OPENBRIDGE_PERMISSION_MODE === 'string' ? env.OPENBRIDGE_PERMISSION_MODE.trim() || null : null;
  const projectModeRaw = typeof projectConfig?.permissionMode === 'string' ? projectConfig.permissionMode.trim() || null : null;
  const explicitRaw = permissionMode ?? envModeRaw ?? projectModeRaw ?? null;
  const explicitMode = normalizeClaudePermissionMode(explicitRaw);
  const invalidMode = explicitRaw && !explicitMode ? String(explicitRaw).trim() : null;
  const flagAllow = parseClaudeAllowedTools(allowedTools);
  const envAllow = parseClaudeAllowedTools(env?.OPENBRIDGE_ALLOWED_TOOLS);
  const projectAllow = parseClaudeAllowedTools(projectConfig?.allowedTools);
  const allow = [...new Set([...projectAllow, ...envAllow, ...flagAllow])];
  const claudeArgsSetMode = hasPermissionModeFlag(claudeArgs) || hasBypassPermissionsFlag(claudeArgs);
  const explicitRequested = Boolean(explicitMode || allow.length);
  const explicitManual = explicitMode === 'default' || explicitMode === 'manual';
  const explicitAutoSafe = explicitMode === 'auto-safe';
  const claudeArgsMode = permissionModeFromArgs(claudeArgs);
  const bypassPermissions = claudeArgsSetMode
    ? (hasBypassPermissionsFlag(claudeArgs) || claudeArgsMode === 'bypassPermissions')
    : explicitMode === 'bypassPermissions';
  const hasFlag = Boolean(permissionMode || flagAllow.length);
  const hasEnv = Boolean(envModeRaw || envAllow.length);
  const hasProject = Boolean(projectModeRaw || projectAllow.length);
  const source = hasFlag ? 'flag' : hasEnv ? 'env' : hasProject ? 'project-config' : 'safe-default';

  if (supportsAutoMode && !explicitRequested && !claudeArgsSetMode) {
    return {
      supportsAutoMode: true,
      active: false,
      defaultMode: null,
      allow: [],
      settings: null,
      bypassPermissions: false,
      hookAttached: false,
      modeLabel: 'native',
      source: 'native',
      invalidMode: null,
    };
  }
  if (claudeArgsSetMode) {
    return {
      supportsAutoMode,
      active: false,
      defaultMode: null,
      allow: [],
      settings: null,
      bypassPermissions,
      hookAttached: false,
      modeLabel: bypassPermissions ? 'bypassPermissions' : 'manual',
      source: 'claude-args',
      invalidMode,
    };
  }

  // Non-Claude/native-unavailable launches default to the safe hands-free profile:
  // acceptEdits plus the bundled PreToolUse policy hook, with native Auto Mode
  // explicitly disabled. Explicit `auto` on non-Claude lanes maps to `auto-safe`
  // because the proxy drops `safeguards` and `anthropic-beta` on those lanes.
  // Explicit manual/default or bypass modes stay distinct.
  const explicitAuto = explicitMode === 'auto';
  const autoSafe = !supportsAutoMode && !explicitManual && !bypassPermissions &&
    (!explicitMode || explicitMode === 'acceptEdits' || explicitAutoSafe || explicitAuto);
  const defaultMode = (explicitAutoSafe || explicitAuto) && !supportsAutoMode
    ? 'acceptEdits'
    : (explicitMode || (autoSafe ? 'acceptEdits' : null));
  const permissions = {};
  if (defaultMode) permissions.defaultMode = defaultMode;
  if (autoSafe) permissions.disableAutoMode = 'disable';
  if (allow.length) permissions.allow = allow;
  const settings = {
    ...(Object.keys(permissions).length ? { permissions } : {}),
    ...(autoSafe ? buildPermissionHookSettings() : {}),
  };
  const hasSettings = Object.keys(settings).length > 0;

  return {
    supportsAutoMode,
    active: hasSettings,
    defaultMode,
    allow,
    settings: hasSettings ? settings : null,
    bypassPermissions,
    hookAttached: autoSafe,
    modeLabel: autoSafe ? 'auto-safe' : bypassPermissions ? 'bypassPermissions' : explicitManual ? 'manual' : defaultMode || 'normal',
    source,
    invalidMode,
  };
}

/** Prepend `--permission-mode <mode>` when claude args do not already set one. */
export function withPermissionModeArg(args = [], mode) {
  const normalized = normalizeClaudePermissionMode(mode);
  if (!normalized || hasPermissionModeFlag(args) || hasBypassPermissionsFlag(args)) return args || [];
  const cliMode = normalized === 'default' ? 'manual' : normalized === 'auto-safe' ? 'acceptEdits' : normalized;
  return ['--permission-mode', cliMode, ...(args || [])];
}

/**
 * Claude Code v2.1.347 reserves ~33k tokens as its auto-compaction buffer. A
 * context window at or below that size leaves no usable input budget even
 * though the model may advertise it, so it cannot be a safe unpinned floor.
 */
export const CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS = 33000;

/**
 * Pick the context window Claude Code should assume at launch. When the user
 * did not pin a model with -m, `/model` can switch to any chat model in the
 * same provider. A launch-pinned wide window would let a smaller switched-to
 * model overrun its limit instead of compacting cleanly, so unpinned launches
 * use the narrowest usable chat-model window in the launch provider's catalog
 * as a safe floor. Windows at or below Claude Code's auto-compaction reserve
 * are skipped; if the launch model itself is that small, its exact (truthful)
 * window is kept and a compatibility warning is emitted. Explicitly locked
 * launches keep the exact launch model window.
 */
const COMPLETION_ONLY_MODEL_RE = /(starcoder|bigcode|codegen|code-completion|code_completion|bladecoder)/i;
export function resolveLaunchContextTokens({
  contextTokens = null,
  models = [],
  provider = '',
  lockModel = false,
  minUsableContextTokens = CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS,
} = {}) {
  const ownRaw = Number(contextTokens);
  const own = Number.isFinite(ownRaw) && ownRaw > 0 ? Math.floor(ownRaw) : null;
  if (lockModel || own === null) return own;
  const pid = String(provider || '').trim();
  const minUsableRaw = Number(minUsableContextTokens);
  const minUsable = Number.isFinite(minUsableRaw) && minUsableRaw > 0
    ? Math.floor(minUsableRaw)
    : CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS;
  const contexts = (Array.isArray(models) ? models : [])
    .filter((m) => {
      if (!m || m.tools === false || (pid && String(m.provider || '').trim() !== pid)) return false;
      const mid = String(m.modelId || m.id || '');
      return !COMPLETION_ONLY_MODEL_RE.test(mid);
    })
    .map((m) => Number(m.context ?? m.context_window ?? m.max_input_tokens ?? m.limit?.context))
    .filter((n) => Number.isFinite(n) && n > minUsable)
    .map((n) => Math.floor(n));
  if (!contexts.length) return own;
  return Math.min(own, ...contexts);
}

/** Warning shown at startup when in-session /model switches can hit a different context window. */
export function contextSwitchWarning({ model = '', contextTokens = null, models = [] } = {}) {
  const contexts = [...new Set((Array.isArray(models) ? models : [])
    .filter((m) => m && m.tools !== false)
    .map((m) => Number(m.context ?? m.context_window ?? m.max_input_tokens ?? m.limit?.context))
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => Math.floor(n)))].sort((a, b) => a - b);
  if (contexts.length < 2) return null;
  const ctx = Number(contextTokens);
  const label = String(model || 'the launch model').trim() || 'the launch model';
  const current = Number.isFinite(ctx) && ctx > 0 ? `${Math.floor(ctx)} tokens` : 'Claude Code\'s fallback window';
  return `mid-session /model switches keep the launch context window (${label}: ${current}); available models span ${contexts[0]}-${contexts[contexts.length - 1]} tokens, so a switch can hit a lower/stale window. Verify with /context; /clear and /model do not change the running process's context configuration. Restart openbridge or pass -m <model> if the window is wrong.`;
}

/** Startup tip when the safe unpinned floor is narrower than the model's own window. */
export function contextWindowTip({ model = '', contextTokens = null, ownContextTokens = null, explicitModel = false, ownWindowMode = false } = {}) {
  if (explicitModel || ownWindowMode) return null;
  const effective = Number(contextTokens);
  const own = Number(ownContextTokens);
  if (!Number.isFinite(effective) || !Number.isFinite(own) || effective <= 0 || own <= 0 || effective >= own) return null;
  const label = String(model || 'the launch model').trim() || 'the launch model';
  return `the default launch window (${Math.floor(effective)}) is narrower than ${label}'s own context window (${Math.floor(own)}). For a single-model session with the full window, run: openbridge -m ${label} claude   or set OPENBRIDGE_CONTEXT_OWN_WINDOW=1. Mid-session /model switches keep the launch window.`;
}

/** Actionable warning when the chosen launch window cannot leave usable space past Claude Code's reservation. */
export function contextWindowCompatibilityWarning({
  model = '',
  contextTokens = null,
  reserveTokens = CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS,
} = {}) {
  const ctx = Number(contextTokens);
  if (!Number.isFinite(ctx) || ctx <= 0) return null;
  const reserve = Number(reserveTokens);
  if (Number.isFinite(reserve) && reserve > 0 && ctx > reserve) return null;
  const label = String(model || 'the launch model').trim() || 'the launch model';
  const reserveLabel = Number.isFinite(reserve) && reserve > 0 ? `${Math.round(reserve / 1000)}k` : 'large';
  return `context window for ${label} is ${Math.floor(ctx)} tokens, not larger than Claude Code's ~${reserveLabel}-token auto-compaction reserve; Claude Code may reject prompts locally as "Context limit reached" before OpenBridge receives them. Start a new session on a model with a larger context window (or pass -m <provider>/<model>).`;
}

const UPSTREAM_CREDENTIAL_ENV = new Set([
  // Precedence guard: ANTHROPIC_API_KEY would outrank AUTH_TOKEN in some
  // Claude Code versions and send the wrong credential to our proxy.
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'OPENBRIDGE_ZEN_API_KEY',
  'OPENCODE_ZEN_API_KEY',
  'OPENCODE_API_KEY',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_AUTH_CONTENT',
  'OPENCODE_CONFIG_CONTENT',
  'OPENROUTER_API_KEY',
  'NVIDIA_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'PERPLEXITY_API_KEY',
  'TOGETHER_API_KEY',
  'DEEPSEEK_API_KEY',
  'AIAPI_NETWORK_API_KEY',
  'MARTLLM_API_KEY',
]);

const CODE_LOADING_NODE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--snapshot-blob']);

const unquoteNodeOption = (token) =>
  token.replace(/"((?:\\[\s\S]|[^"\\])*)"?/g, (_, quoted) => quoted.replace(/\\([\s\S])/g, '$1'));

function filterNodeOptions(value) {
  const kept = [];
  let dropValue = false;
  for (const token of String(value || '').match(/(?:"(?:\\[\s\S]|[^"\\])*"?|[^\s"])+/g) || []) {
    const text = unquoteNodeOption(token);
    if (!text) continue;
    const isValue = dropValue && !text.startsWith('-');
    dropValue = false;
    if (isValue) continue;
    const flag = text.split('=')[0].replaceAll('_', '-');
    if (CODE_LOADING_NODE_FLAGS.has(flag)) dropValue = !text.includes('=');
    else if (!/^--(throw|trace)-deprecation$/.test(flag)) kept.push(token);
  }
  return kept.join(' ');
}

function scrubInheritedEnv(env) {
  const scrubbed = {};
  for (const [name, value] of Object.entries({ ...env })) {
    const key = name.toUpperCase();
    if (UPSTREAM_CREDENTIAL_ENV.has(key)) continue;
    scrubbed[name] = key === 'NODE_OPTIONS' ? filterNodeOptions(value) : value;
  }
  return scrubbed;
}

export function buildClaudeEnv({
  env = process.env,
  port,
  token = 'openbridge-local',
  model,
  haikuModel,
  contextTokens = null,
  lockModel = false,
  interactive = false,
  tabToken = null,
} = {}) {
  const e = scrubInheritedEnv(env);
  e.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}${tabToken ? `/s/${tabToken}` : ''}`;
  e.ANTHROPIC_AUTH_TOKEN = token;
  if (lockModel && model) e.ANTHROPIC_MODEL = model;
  else delete e.ANTHROPIC_MODEL; // never inherit/pin a stale model for /model to fight
  if (model) e.ANTHROPIC_DEFAULT_MODEL = model;
  else delete e.ANTHROPIC_DEFAULT_MODEL;
  e.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
  e.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
  e.ANTHROPIC_DEFAULT_HAIKU_MODEL = haikuModel || model;
  e.ANTHROPIC_SMALL_FAST_MODEL = haikuModel || model;
  const ctx = Number(contextTokens);
  if (Number.isFinite(ctx) && ctx > 0) {
    e.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(ctx);
    if (ctx < 1_000_000) e.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
    else delete e.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  } else {
    delete e.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    delete e.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  }
  e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  // Populate Claude Code's /model picker from our /v1/models endpoint.
  e.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  // Don't append Anthropic attribution headers to gateway (non-Anthropic) traffic.
  e.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
  // Keep the child's stderr clean: a DEP0190/DEP0040 warning printed by claude
  // or one of its dependencies corrupts the TUI. Preserve the user NODE_OPTIONS
  // that scrubInheritedEnv kept, and make sure --no-deprecation is present.
  const nodeOptions = e.NODE_OPTIONS || '';
  if (!/(^|\s)--no-deprecation(\s|$)/.test(nodeOptions)) {
    e.NODE_OPTIONS = nodeOptions ? `--no-deprecation ${nodeOptions}` : '--no-deprecation';
  } else {
    e.NODE_OPTIONS = nodeOptions;
  }
  // An interactive TUI must never receive *any* warning line on stderr.
  if (interactive) e.NODE_NO_WARNINGS = '1';
  return e;
}

// ---------------------------------------------------------------------------
// Windows-safe spawn (no DEP0190: never mix args arrays with shell:true)
// ---------------------------------------------------------------------------

function launchClaude({ execPath, args, env, platform = process.platform, spawnImpl = null }) {
  return spawnSafe(
    execPath,
    args || [],
    { stdio: 'inherit', env, windowsHide: true },
    { platform, env, ...(spawnImpl ? { spawnImpl } : {}) },
  );
}

/**
 * Spawn claude, forward SIGINT/SIGTERM/SIGHUP, and shut the proxy down when
 * claude exits. Resolves with claude's exit code (127 on spawn failure).
 */
export function runClaude({ execPath, args, env, proxyClose, logger = () => {}, platform = process.platform, spawnImpl = null } = {}) {
  return new Promise((resolve) => {
    let child;
    let escalation = null;
    let settled = false;
    const forwardSigint = () => forward('SIGINT');
    const forwardTerm = () => forward('SIGTERM');
    const forwardHup = () => forward('SIGHUP');
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (escalation) clearTimeout(escalation);
      process.removeListener('SIGINT', forwardSigint);
      process.removeListener('SIGTERM', forwardTerm);
      process.removeListener('SIGHUP', forwardHup);
      const done = () => resolve(typeof code === 'number' ? code : 1);
      try {
        if (proxyClose) Promise.resolve(proxyClose()).then(done, done);
        else done();
      } catch { done(); }
    };
    try {
      child = launchClaude({ execPath, args, env, platform, spawnImpl });
    } catch (err) {
      logger(`failed to spawn claude: ${err.message}`);
      finish(127);
      return;
    }

    const forward = (sig) => {
      if (!child || child.exitCode != null || child.signalCode != null) return;
      if (platform === 'win32') {
        // The cmd shim can otherwise survive the child it launched.
        const fallback = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
        try {
          const killer = spawnSafe('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }, { platform, env });
          killer?.on?.('error', fallback);
          killer?.on?.('exit', (code) => { if (code) fallback(); });
        } catch { fallback(); }
      } else {
        try { child.kill(sig); } catch { /* try the escalation below */ }
        if (!escalation) {
          escalation = setTimeout(() => {
            if (child.exitCode == null && child.signalCode == null) {
              try { child.kill('SIGKILL'); } catch { /* already gone */ }
            }
          }, 1500);
          if (escalation.unref) escalation.unref();
        }
      }
    };
    process.on('SIGINT', forwardSigint);
    process.on('SIGTERM', forwardTerm);
    process.on('SIGHUP', forwardHup);

    child.on('error', (err) => {
      logger(`failed to run claude: ${err.message}`);
      finish(127);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        const sigNum = osConstants.signals?.[signal] ?? 0;
        finish(sigNum ? 128 + sigNum : 1);
      } else {
        finish(code);
      }
    });
  });
}

export { spawnSafe, spawnSyncSafe } from './spawn.js';

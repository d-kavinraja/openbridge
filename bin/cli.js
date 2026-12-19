#!/usr/bin/env node
// bin/cli.js — openbridge CLI entrypoint.
//
//   openbridge [flags] claude [claude-flags...]
//
// OpenBridge-specific flags must come before the `claude` subcommand; every
// argument after `claude` is forwarded to the claude binary untouched (so
// claude's own -p/--print flag never collides with openbridge's).

import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir as osHomedir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows prints DEP0190 when a child is spawned with args + shell:true. We never
// do that (src/spawn.js), but third-party deps can, and the warning corrupts the
// live Claude Code TUI. Silence the deprecation channel for this process tree.
process.noDeprecation = true;
import {
  OpenBridgeError,
  addFavorite,
  detectInstallation,
  detectOpencodeCliVersion,
  fetchOpencodeServiceCatalog,
  formatStats,
  installationGuide,
  listConnectedProviders,
  mergeDiscoveryAuth,
  modelContextLimit,
  modelFamily,
  noProvidersGuide,
  normalizeServedModel,
  openbridgeStatePath,
  readFavorites,
  readRememberedModel,
  readSessionModel,
  readStats,
  rememberModelSelection,
  removeFavorite,
  resetStats,
  resolveModelAliases,
  resolveUpstream,
  runOpencodeModels,
  selectInitialModel,
  selectSmallModel,
  splitModelRef,
  syncAllCatalogs,
} from '../src/opencode.js';
import { servedModelId, startProxy } from '../src/proxy.js';
import {
  buildClaudeEnv,
  claudeNotFoundHint,
  claudeSupportsDefaultModel,
  createClaudeSettingsGuard,
  createLaunchSettings,
  detectClaudeVersion,
  extractResumeSessionId,
  findClaudeExecutable,
  hasResumeFlag,
  readClaudeUserModel,
  runClaude,
  withInitialModel,
  withSettingsFile,
} from '../src/runner.js';
import { createPreflight, isPrintMode, supportsAnsi } from '../src/ui.js';
import { VERSION } from '../src/version.js';

let activeUiCleanup = null;

const HELP = `openbridge — run Claude Code on your local OpenCode models (incl. free Zen models)

USAGE
  openbridge [flags] claude [claude-flags...]
  openbridge [flags] --claude [claude-flags...]   # --claude is an exact alias
  openbridge [flags] -- [claude-flags...]        # -- ends OpenBridge flag parsing

Running openbridge without a command prints this usage to stderr and exits 1.

FLAGS (must come before the "claude" subcommand)
  -m, --model <id>        OpenCode model id to use (e.g. big-pickle, claude-sonnet-5,
                          opencode-go/glm-5.3): wins over opencode.json "model"
  -p, --provider <name>   Use a specific provider from auth.json/opencode.json
                          (e.g. openrouter, google, nvidia, anthropic). Everything
                          after "claude" belongs to claude, so claude's own -p is safe.
  --haiku-model <id>      Model for Claude Code's lightweight background/sub-agent calls
                          (default: same as --model, or opencode.json "small_model")
  --list                  List the active provider's chat-capable models, then exit
  --favorites             With --list, show only favorite/pinned models
  --refresh               Refresh the catalog via "opencode models --refresh"
                          (falls back cleanly when OpenCode lacks the flag)
  --verbose               Log proxy translation + model routing to stderr
  --                      Stop OpenBridge option parsing; forward the rest to claude
  -h, --help              Show this help
  -v, --version           Show version

Every launch runs a preflight: OpenCode install check, connected-provider
discovery, then "opencode models" itself — OpenCode's own catalog, run in your
working directory so it applies your opencode.json[c], auth.json, project .env
and models.dev state. OpenCode decides which models exist; provider /models endpoints
only enrich names and context limits. Inside Claude Code /model lists those
models as claude-code/<provider>/<model-id> and switching mid-session re-routes
to that provider automatically. Your
opencode.json "model" (or the best model of your highest-priority connected
provider) becomes the default, never a hardcoded free id.

ALIASES
  claude, --claude, claude-code   Launch Claude Code; arguments after it are forwarded
  favorites <add|remove|list>     Manage favorite/pinned models (also pin/unpin)
  stats [--json] [--reset] [--since <window>]  Show or reset local usage/latency/failover stats
  doctor [--json] [--probe]       Diagnose Node, OpenCode, Claude, credentials, state, and proxy
  help                            Same as --help
  version                         Same as --version

EXAMPLES
  openbridge claude                       # zero-config session (auto default model)
  openbridge claude --resume              # resume a bridged session with its saved /model pick
  openbridge claude -r <session-id>       # resume a specific session and restore its model
  openbridge claude --continue            # flags after "claude" are forwarded untouched
  openbridge -- --help                    # forward --help to Claude without OpenBridge parsing
  openbridge -m big-pickle claude -p "explain this repo"
  openbridge --provider openrouter claude # use your openrouter credentials instead
  openbridge --provider openrouter --list # inspect that provider's models
  openbridge --provider openrouter --claude -p "hello"   # --claude alias + forwarded -p
  openbridge --list                       # inspect the default (Zen) setup

RESUMING A BRIDGED SESSION
  Run "openbridge claude --resume" (or "openbridge claude -r <session-id>") from
  the terminal so OpenBridge sets the local gateway environment and restores the
  session's saved model. Using /resume inside a running Claude Code session goes
  through Claude Code's background daemon, which does not inherit the shell's
  gateway env vars. Each OpenBridge launch uses an isolated Claude Code settings
  file; fresh sessions always start on the configured default model.

ENVIRONMENT
  OPENBRIDGE_MODEL / OPENBRIDGE_HAIKU_MODEL   model overrides (flags win)
  OPENBRIDGE_ALIASES                          custom alias map (JSON or comma-separated name=provider/model)
  OPENBRIDGE_UPSTREAM_URL                     override upstream base URL fallback (not opencode-go)
  OPENBRIDGE_USER_AGENT                       override upstream User-Agent header (default openbridge/<version>)
  OPENBRIDGE_TRANSLATION=always-openai        force OpenAI translation even for Claude ids
  OPENBRIDGE_SYNC_TIMEOUT_MS=2000             per-provider live /models timeout
  OPENBRIDGE_SERVE_PROMPT_MAX_CHARS=64000     opencode serve prompt budget in characters
  OPENBRIDGE_SERVE_TIMEOUT_MS=900000          outer timeout for an opencode serve run (default 15 minutes)
  OPENBRIDGE_NO_UI=1                          disable the animated preflight UI
  OPENBRIDGE_COLOR_DEPTH=4|8|24              force ANSI color depth (16/256/truecolor aliases; NO_COLOR wins)
  OPENBRIDGE_MAX_BODY_BYTES                 max request body in bytes (default 33554432 = 32 MB; larger gets HTTP 413)
  OPENBRIDGE_OFFLINE=1                        skip live OpenCode service catalog (offline status; no live-service fetch/spawn)
  OPENBRIDGE_LIVE_CATALOG=0                   skip the live OpenCode service catalog (offline fallback)
  OPENBRIDGE_REFRESH=1                        force a fresh catalog read (same as --refresh)
  OPENBRIDGE_PREFER_FAVORITES=1               prefer favorite models when auto-selecting a default
  OPENBRIDGE_ZEN_API_KEY / OPENCODE_ZEN_API_KEY / OPENCODE_API_KEY  Zen credential (else OPENCODE_AUTH_CONTENT / auth.json)
  OPENCODE_GO_API_KEY                         opencode-go credential (wins over OPENCODE_API_KEY / OPENCODE_ZEN_API_KEY)
  OPENCODE_GO_BASE_URL                        opencode-go base URL override (wins over cache and OPENBRIDGE_UPSTREAM_URL)
  OPENCODE_AUTH_JSON / OPENCODE_AUTH_CONTENT  alternate auth.json path / inline auth blob
  OPENCODE_HOME                               alternate OpenCode data root (after XDG_DATA_HOME)
  OPENCODE_MODELS_PATH                        alternate models cache path
  OPENCODE_STATE_DIR / OPENCODE_SERVICE_JSON  alternate state dir / explicit service.json path
  CLAUDE_PATH                                 explicit claude executable path

Everything stays local: the proxy binds to 127.0.0.1 on an OS-assigned port,
lives only as long as the claude child process, and your normal claude runs
are completely untouched.
`;

const isHelp = (arg) => arg === '--help' || arg === '-h';

export function parseCli(argv) {
  const flags = { model: null, haikuModel: null, provider: null, list: false, favorites: false, refresh: false, verbose: false, help: false, version: false };
  const claudeArgs = [];
  let favoritesArgs = [];
  let statsArgs = [];
  let doctorArgs = [];
  let command = null;

  const needValue = (name) => {
    const err = new Error(`Flag ${name} requires a value`);
    err.usageError = true;
    throw err;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (command) {
      // Everything after the "claude" subcommand belongs to claude — forward
      // untouched (including claude's own -p/--print).
      claudeArgs.push(a);
      continue;
    }
    // "claude" and "--claude" are exact aliases for the subcommand; everything
    // after either one belongs to the claude binary (including its own -p).
    if (a === 'claude' || a === '--claude' || a === 'claude-code') {
      command = 'claude';
      continue;
    }
    if (a === 'favorites') { command = 'favorites'; favoritesArgs = argv.slice(i + 1); break; }
    if (a === 'stats') { command = 'stats'; statsArgs = argv.slice(i + 1); break; }
    if (a === 'doctor') { command = 'doctor'; doctorArgs = argv.slice(i + 1); break; }
    if (a === 'pin' || a === 'unpin') {
      command = 'favorites';
      favoritesArgs = [a === 'pin' ? 'add' : 'remove', ...argv.slice(i + 1)];
      break;
    }
    if (a === 'help') {
      flags.help = true;
      continue;
    }
    if (a === 'version') {
      flags.version = true;
      continue;
    }
    if (a === '--') {
      // OpenBridge flags end here. With no explicit subcommand, `--` implies
      // `claude`; a first token that is itself a claude alias is consumed.
      const rest = argv.slice(i + 1);
      command = 'claude';
      if (rest[0] === 'claude' || rest[0] === '--claude' || rest[0] === 'claude-code') claudeArgs.push(...rest.slice(1));
      else claudeArgs.push(...rest);
      break;
    }
    if (a === '--list') { flags.list = true; continue; }
    if (a === '--favorites') { flags.favorites = true; continue; }
    if (a === '--refresh') { flags.refresh = true; continue; }
    if (a === '--verbose') { flags.verbose = true; continue; }
    if (isHelp(a)) { flags.help = true; continue; }
    if (a === '--version' || a === '-v') { flags.version = true; continue; }
    if (a === '--model' || a === '-m') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) needValue(a); flags.model = argv[++i]; continue; }
    if (a === '--haiku-model') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) needValue(a); flags.haikuModel = argv[++i]; continue; }
    if (a === '--provider' || a === '-p') { if (!argv[i + 1] || argv[i + 1].startsWith('-')) needValue(a); flags.provider = argv[++i]; continue; }
    if (a.startsWith('--model=')) { flags.model = a.slice('--model='.length) || needValue('--model'); continue; }
    if (a.startsWith('--haiku-model=')) { flags.haikuModel = a.slice('--haiku-model='.length) || needValue('--haiku-model'); continue; }
    if (a.startsWith('--provider=')) { flags.provider = a.slice('--provider='.length) || needValue('--provider'); continue; }
    if (a.startsWith('-')) {
      const err = new Error(`Unknown openbridge flag: ${a}\n\n${HELP}`);
      err.usageError = true;
      throw err;
    }
    const unknownCmd = new Error(`Unknown command: ${a}\n\nDid you mean "openbridge claude" (or --claude)?\n\n${HELP}`);
    unknownCmd.usageError = true;
    throw unknownCmd;
  }
  return { flags, command, claudeArgs, favoritesArgs, statsArgs, doctorArgs };
}

/**
 * OpenCode's own model list (`opencode models`), run in the user's working
 * directory so it applies their config, credentials and models.dev state.
 * Returns null when the CLI cannot answer, so callers fall back to provider
 * /models endpoints.
 */
async function opencodeModelList(install, log = () => {}, { refresh = false } = {}) {
  if (!install.binary) return null;
  const res = await runOpencodeModels({
    binary: install.binary,
    cwd: process.cwd(),
    refresh: refresh || process.env.OPENBRIDGE_REFRESH === '1',
  });
  if (res.note) log(res.note);
  if (!res.ok) {
    log(`opencode models unavailable (${res.error}); falling back to provider /models`);
    return null;
  }
  return res;
}

export function resolveLaunchModels({ flags, models, config, providerIds, env = process.env, persistedModel = null }) {
  const modelOverride = flags.model || env.OPENBRIDGE_MODEL?.trim();
  const haikuOverride = flags.haikuModel || env.OPENBRIDGE_HAIKU_MODEL?.trim();
  const aliases = resolveModelAliases({ config, env, models, providerIds });
  const scope = flags.provider ? providerIds.filter((id) => id === flags.provider) : providerIds;
  const initial = selectInitialModel({
    models, config, providerIds: scope, aliases, modelOverride, persistedModel,
    overrideSource: flags.model ? '--model flag' : 'OPENBRIDGE_MODEL env',
    preferFavorites: env.OPENBRIDGE_PREFER_FAVORITES === '1',
    favorites: readFavorites({ env }),
  });
  const small = selectSmallModel({
    models, config, aliases, allProviderIds: providerIds,
    providerIds: splitModelRef(initial?.matchedRef, providerIds) ? [initial.provider] : scope,
    modelOverride: haikuOverride,
    overrideSource: flags.haikuModel ? '--haiku-model flag' : 'OPENBRIDGE_HAIKU_MODEL env',
    fallback: initial && { provider: initial.provider, modelId: initial.modelId },
  });
  return { initial, small, aliases, lockModel: initial?.explicit === true };
}

const createVerboseLog = (verbose) => (m) => {
  if (verbose) process.stderr.write(`${m.startsWith('[openbridge]') ? m : `[openbridge] ${m}`}\n`);
};

const syncTimeoutFromEnv = (env = process.env) => Number(env.OPENBRIDGE_SYNC_TIMEOUT_MS) || undefined;

async function hydrateDiscoveryWithLiveCatalog(install, { env = process.env, refresh = false, log = () => {}, warn = null, homedir = undefined, timeoutMs = undefined } = {}) {
  const disabled = env.OPENBRIDGE_LIVE_CATALOG === '0';
  const offline = env.OPENBRIDGE_OFFLINE === '1';
  const enabled = !disabled && !offline;
  const catalog = enabled
    ? await fetchOpencodeServiceCatalog({
        discovery: install.discovery,
        binary: install.binary,
        env,
        ...(homedir ? { homedir } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        forceRefresh: Boolean(refresh),
        allowSpawn: !offline,
        log,
      })
    : { ok: false, reason: disabled ? 'disabled' : 'offline', models: [], providers: [], providerById: {}, credentials: {} };
  if (catalog.ok) {
    const discovery = mergeDiscoveryAuth(install.discovery, catalog.credentials, 'service');
    discovery.liveCatalog = catalog;
    install.discovery = discovery;
  } else if (enabled) {
    const msg = `[openbridge] live OpenCode catalog unavailable (${catalog.reason || 'offline'}); using fallback catalog`;
    if (warn) warn(msg);
    else log(msg);
  }
  return catalog;
}

/**
 * Choose where the preflight banner writes and whether the interactive
 * preflight UI may animate. The banner follows its actual target stream
 * (stdout normally, stderr in print mode), while steps/summary write to
 * stderr. Require BOTH streams to support ANSI for interactive UI so a piped
 * stdout or piped stderr never receives escape sequences; banner rendering
 * still independently falls back to a plain frame on a non-TTY target.
 */
export function preflightTarget({ printMode = false, stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const bannerStream = printMode ? stderr : stdout;
  const interactive = !printMode && supportsAnsi(stdout, env) && supportsAnsi(stderr, env);
  return { bannerStream, interactive };
}

/** Short, human-readable live-catalog status appended to doctor provider details. */
function liveCatalogStatus(catalog, env = process.env) {
  if (env.OPENBRIDGE_LIVE_CATALOG === '0') return 'live catalog disabled';
  if (env.OPENBRIDGE_OFFLINE === '1') return 'offline';
  if (catalog && catalog.ok) return 'live catalog ok';
  const reason = (catalog && (catalog.reason || catalog.error)) || 'unavailable';
  return `live catalog unavailable (${reason})`;
}

function showUsage(usage) {
  process.stdout.write(`${usage}\n`);
  process.exitCode = 0;
}

async function doFavorites(args = [], flags = {}) {
  const usage = 'Usage: openbridge favorites <add|remove|list> [provider/model] (aliases: pin, unpin)';
  const [rawAction = 'list', target, extra] = args.filter((arg) => !isHelp(arg));
  const action = rawAction.toLowerCase();
  const list = action === 'list' || action === 'ls';
  const add = action === 'add' || action === 'pin';
  const remove = action === 'remove' || action === 'rm' || action === 'unpin';
  if (!list && !add && !remove) {
    throw Object.assign(new Error(`Unknown favorites subcommand: ${rawAction}\n\n${usage}`), { usageError: true });
  }
  const unexpected = list || target?.startsWith('-') ? target : extra;
  if (unexpected !== undefined) {
    throw Object.assign(new Error(`Unexpected favorites argument: ${unexpected}\n\n${usage}`), { usageError: true });
  }
  if (flags.help || args.some(isHelp)) return showUsage(usage);
  if (list) {
    const favs = readFavorites({ env: process.env });
    process.stdout.write(`${[`Favorites (${favs.length}):`, ...(favs.length ? favs.map((f) => `  ${servedModelId(f.provider, f.modelId)}`) : ['  (none)'])].join('\n')}\n`);
    process.exitCode = 0; return;
  }
  if (add) {
    if (!target) { process.stderr.write('Usage: openbridge favorites add <provider/model>\n'); process.exitCode = 1; return; }
    const ctx = await doList({ ...flags, _returnCatalog: true });
    if (!ctx) return;
    const norm = normalizeServedModel(target)?.toLowerCase();
    const routable = new Set(ctx.connected.filter((p) => p.routable).map((p) => p.id));
    const hit = ctx.sync.models.find((m) => routable.has(m.provider) && (servedModelId(m.provider, m.modelId).toLowerCase() === norm || (!target.includes('/') && m.modelId.toLowerCase() === target.toLowerCase())));
    if (!hit) { process.stderr.write(`Unknown or non-routable model "${target}". Run "openbridge --list" to see available models.\n`); process.exitCode = 1; return; }
    if (!addFavorite({ provider: hit.provider, modelId: hit.modelId, env: process.env })) {
      process.stderr.write(`Could not save favorite ${servedModelId(hit.provider, hit.modelId)}.\n`);
      process.exitCode = 1; return;
    }
    process.stdout.write(`Pinned ${servedModelId(hit.provider, hit.modelId)} to favorites.\n`);
    process.exitCode = 0; return;
  }
  if (remove) {
    if (!target) { process.stderr.write('Usage: openbridge favorites remove <provider/model>\n'); process.exitCode = 1; return; }
    const ok = removeFavorite({ model: target, env: process.env });
    process[ok ? 'stdout' : 'stderr'].write(ok ? `Removed ${target} from favorites.\n` : `Model "${target}" is not in favorites.\n`);
    process.exitCode = ok ? 0 : 1; return;
  }
}

function doStats(args = [], help = false) {
  let json = false, reset = false, since = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--reset') reset = true;
    else if (a === '--since') { if (!args[i + 1] || args[i + 1].startsWith('-')) throw Object.assign(new Error('Flag --since requires a value'), { usageError: true }); since = args[++i]; }
    else if (a.startsWith('--since=')) { since = a.slice('--since='.length); if (!since) throw Object.assign(new Error('Flag --since requires a value'), { usageError: true }); }
    else if (isHelp(a)) help = true;
    else throw Object.assign(new Error(`Unknown stats flag: ${a}`), { usageError: true });
  }
  if (help) return showUsage('Usage: openbridge stats [--json] [--reset] [--since <24h|7d|YYYY-MM-DD|all>]');
  if (reset) {
    const ok = resetStats({ env: process.env });
    if (json) process.stdout.write(`${JSON.stringify({ reset: ok })}\n`);
    else if (ok) process.stdout.write('Reset local OpenBridge stats.\n');
    else process.stderr.write('Failed to reset local OpenBridge stats.\n');
    process.exitCode = ok ? 0 : 1; return;
  }
  const summary = readStats({ since, env: process.env });
  process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : formatStats(summary));
  process.exitCode = 0;
}

const DOCTOR_ENV_KEYS = [
  'CLAUDE_PATH', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'OPENBRIDGE_MODEL', 'OPENBRIDGE_HAIKU_MODEL', 'OPENBRIDGE_UPSTREAM_URL', 'OPENCODE_GO_BASE_URL',
  'OPENBRIDGE_ZEN_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENCODE_AUTH_JSON', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_MODELS_PATH',
];

function redactEnvValue(name, value) {
  if (/KEY|TOKEN|SECRET|PASSWORD|AUTH_CONTENT/i.test(name)) return '[redacted]';
  try {
    const u = new URL(value);
    if (u.username || u.password) { u.username = '***'; u.password = '***'; }
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, '***');
    return u.toString();
  } catch { /* not a URL */ }
  return value;
}

function checkLocalBind() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', (err) => resolve({ ok: false, error: err.message }));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      srv.close(() => resolve({ ok: true, port }));
    });
  });
}

function dbAuthWarning(discovery) {
  if (discovery?.dbAuthStatus === 'sqlite-unavailable') {
    return `warning: opencode.db found at ${discovery.dbPath}, but node:sqlite requires Node.js >=22.5.0; offline DB credentials skipped.`;
  }
  if (discovery?.dbAuthStatus === 'parse-error') {
    return `warning: failed to parse opencode.db at ${discovery.dbPath} (${discovery.dbAuthError || 'invalid database'}); offline DB credentials skipped.`;
  }
  return null;
}

export async function runDoctor({ env = process.env, probe = false, loadSqlite } = {}) {
  const checks = [];
  const homedir = env.HOME || env.USERPROFILE || osHomedir();
  const add = (id, name, status, detail, hint) => checks.push({ id, name, status, detail, ...(hint ? { hint } : {}) });
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const install = detectInstallation({ homedir, env, ...(loadSqlite ? { loadSqlite } : {}) });
  const dbUnavailable = install.discovery.dbAuthStatus === 'sqlite-unavailable';
  const dbCorrupt = install.discovery.dbAuthStatus === 'parse-error';
  add('node', 'Node.js', nodeMajor < 20 ? 'FAIL' : dbUnavailable ? 'WARN' : 'PASS', `${process.version} (${process.platform}/${process.arch})${dbUnavailable ? '; node:sqlite unavailable for opencode.db' : ''}`, nodeMajor < 20 ? `Upgrade Node.js to >=20.0.0 (current: ${process.version}).` : dbUnavailable ? 'Upgrade Node.js to >=22.5.0 to read opencode.db offline (or use auth.json / env vars / live OpenCode service).' : null);
  add('openbridge', 'OpenBridge', 'PASS', `v${VERSION} (${dirname(dirname(fileURLToPath(import.meta.url)))})`);
  const ocVer = install.binary ? detectOpencodeCliVersion({ binary: install.binary, env }) : null;
  const urlOverrides = ['OPENCODE_GO_BASE_URL', 'OPENBRIDGE_UPSTREAM_URL'].filter((k) => env[k]?.trim());
  const ocNote = urlOverrides.length ? `; overrides: ${urlOverrides.join(', ')}` : '';
  if (!install.installed) add('opencode', 'OpenCode', 'FAIL', install.dirsFound ? 'not installed (stale/empty config dirs found)' : 'not found', 'Install OpenCode (https://opencode.ai/docs) and run `opencode auth login`.');
  else if (!install.binary) add('opencode', 'OpenCode', 'WARN', `config found without binary on PATH${ocNote}`, 'Install `opencode` on PATH so serve-backed providers work.');
  else add('opencode', 'OpenCode', 'PASS', `${install.binary}${ocVer ? ` (${ocVer})` : ''}${ocNote}`);

  // Match --list/launch precedence: the live OpenCode service catalog is
  // authoritative for credentials and providers when it is available. Doctor
  // stays read-only (no refresh) and bounded by the catalog's own timeouts.
  const liveCatalog = await hydrateDiscoveryWithLiveCatalog(install, { env, homedir, log: () => {} });
  const liveStatus = liveCatalogStatus(liveCatalog, env);

  const claudeExec = findClaudeExecutable({ env });
  const claudeVer = claudeExec ? detectClaudeVersion({ execPath: claudeExec, env }) : null;
  const redactedEnv = Object.fromEntries(DOCTOR_ENV_KEYS.filter((k) => env[k] && String(env[k]).trim()).map((k) => [k, redactEnvValue(k, String(env[k]).trim())]));
  const envNote = Object.keys(redactedEnv).length ? `; env: ${Object.keys(redactedEnv).join(', ')}` : '';
  if (claudeExec) add('claude', 'Claude CLI', 'PASS', `${claudeExec}${claudeVer ? ` (${claudeVer})` : ''}${envNote}`);
  else add('claude', 'Claude CLI', 'FAIL', `not found${envNote}`, 'Install Claude Code (`npm install -g @anthropic-ai/claude-code`) or set CLAUDE_PATH.');

  let authCorrupt = false;
  if (install.discovery.authPath && existsSync(install.discovery.authPath)) {
    try { JSON.parse(readFileSync(install.discovery.authPath, 'utf8')); } catch { authCorrupt = true; }
  }
  const connected = listConnectedProviders({ discovery: install.discovery, env }).filter((p) => p.connected);
  const badCreds = connected.filter((p) => !p.viaServe && (!p.token || typeof p.token !== 'string' || !p.token.trim()));
  const probeSummary = probe && connected.length ? (await syncAllCatalogs({ providers: connected, discovery: install.discovery, timeoutMs: 2000 })).summary : null;
  const probeFails = probeSummary ? probeSummary.filter((s) => !s.ok) : [];
  if (authCorrupt || !connected.length) {
    const detail = authCorrupt ? `corrupt auth.json at ${install.discovery.authPath}` : dbCorrupt ? `failed to parse opencode.db at ${install.discovery.dbPath}${install.discovery.dbAuthError ? ` (${install.discovery.dbAuthError})` : ''}` : dbUnavailable ? `0 connected providers (opencode.db at ${install.discovery.dbPath} requires node:sqlite on Node >=22.5.0)` : '0 connected providers';
    const hint = authCorrupt ? `Fix invalid JSON in ${install.discovery.authPath}.` : dbCorrupt ? 'Repair or re-authenticate opencode.db (`opencode auth login`), or export OPENBRIDGE_ZEN_API_KEY.' : dbUnavailable ? 'Upgrade Node.js to >=22.5.0 to read opencode.db offline, start the live OpenCode service, or export OPENBRIDGE_ZEN_API_KEY.' : 'Run `opencode auth login` or export OPENBRIDGE_ZEN_API_KEY.';
    add('providers', 'Providers & credentials', 'FAIL', `${detail}; ${liveStatus}`, hint);
  } else if (badCreds.length || connected.every((p) => !p.routable) || probeFails.length || dbCorrupt) {
    const why = badCreds.length ? `invalid credentials (${badCreds.map((p) => p.id).join(', ')})` : probeFails.length ? `probe failed for ${probeFails.map((s) => s.provider).join(', ')}` : dbCorrupt ? `failed to parse opencode.db at ${install.discovery.dbPath}${install.discovery.dbAuthError ? ` (${install.discovery.dbAuthError})` : ''}` : 'no routable providers';
    const hint = probeFails.length ? 'Check network access or credentials for failing providers.' : dbCorrupt ? 'Repair or re-authenticate opencode.db (`opencode auth login`).' : 'Verify provider credentials in auth.json or env.';
    add('providers', 'Providers & credentials', 'WARN', `${connected.length} connected (${connected.map((p) => p.id).join(', ')}); ${why}; ${liveStatus}`, hint);
  } else {
    add('providers', 'Providers & credentials', 'PASS', `${connected.length} connected (${connected.map((p) => p.id).join(', ')})${probeSummary ? `; probed ${probeSummary.map((s) => `${s.provider}:${s.count}`).join(', ')}` : ''}; ${liveStatus}`);
  }

  const stateFile = openbridgeStatePath({ homedir, env }), stateDir = dirname(stateFile), lockFile = `${stateFile}.lock`;
  const stateExists = existsSync(stateFile);
  let stateCorrupt = false;
  if (stateExists) {
    try { const p = JSON.parse(readFileSync(stateFile, 'utf8')); if (!p || typeof p !== 'object' || Array.isArray(p)) stateCorrupt = true; } catch { stateCorrupt = true; }
  }
  let staleLock = false;
  if (existsSync(lockFile)) { try { staleLock = Date.now() - statSync(lockFile).mtimeMs > 60000; } catch { staleLock = true; } }
  let writable = true, probeDir = stateDir;
  while (!existsSync(probeDir) && dirname(probeDir) !== probeDir) probeDir = dirname(probeDir);
  try { accessSync(probeDir, fsConstants.W_OK); } catch { writable = false; }
  if (stateCorrupt || !writable) add('state', 'State & cache', 'FAIL', `${stateFile} (${stateCorrupt ? 'corrupt JSON' : 'not writable'})`, stateCorrupt ? `Repair or remove corrupt state file: ${stateFile}` : `Make ${stateDir} writable.`);
  else if (staleLock) add('state', 'State & cache', 'WARN', `${stateFile} (stale lock present)`, `Remove stale lock file: ${lockFile}`);
  else add('state', 'State & cache', 'PASS', `${stateFile} (${stateExists ? 'valid JSON' : 'missing; dir ready'}, writable)`);

  const bind = await checkLocalBind();
  const badConfigs = install.discovery.configErrors || [];
  const badUrls = urlOverrides.filter((k) => { try { const u = new URL(env[k]); return u.protocol !== 'http:' && u.protocol !== 'https:'; } catch { return true; } });
  if (!bind.ok || badConfigs.length || badUrls.length) {
    const issues = [...(!bind.ok ? [`127.0.0.1 bind failed (${bind.error})`] : []), ...badConfigs.map(({ path }) => `invalid JSONC: ${path}`), ...badUrls.map((k) => `invalid URL: ${k}`)];
    add('proxy', 'Local proxy & config', 'FAIL', issues.join('; '), 'Ensure 127.0.0.1 TCP bind is allowed and fix invalid OpenCode JSONC files and URL overrides.');
  } else {
    add('proxy', 'Local proxy & config', 'PASS', `127.0.0.1 bind ok (ephemeral port ${bind.port}), config ok`);
  }

  return { ok: !checks.some((c) => c.status === 'FAIL'), version: VERSION, platform: process.platform, arch: process.arch, checks, env: redactedEnv, nextSteps: checks.filter((c) => c.hint).map((c) => c.hint) };
}

async function doDoctor(args = [], help = false) {
  let json = false, probe = false;
  for (const a of args) {
    if (a === '--json') json = true;
    else if (a === '--probe') probe = true;
    else if (isHelp(a)) help = true;
    else throw Object.assign(new Error(`Unknown doctor flag: ${a}`), { usageError: true });
  }
  if (help) return showUsage('Usage: openbridge doctor [--json] [--probe]');
  const report = await runDoctor({ env: process.env, probe });
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [`openbridge doctor (v${report.version})`, ''];
    for (const c of report.checks) {
      lines.push(`[${c.status}] ${c.name}: ${c.detail}`);
      if (c.hint) lines.push(`       hint: ${c.hint}`);
    }
    if (Object.keys(report.env).length) lines.push('', 'Environment (redacted):', ...Object.entries(report.env).map(([k, v]) => `  ${k}=${v}`));
    if (report.nextSteps.length) lines.push('', 'Next steps:', ...report.nextSteps.map((s) => `  - ${s}`));
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

async function doList(flags) {
  const install = detectInstallation({ env: process.env });
  for (const issue of install.discovery.configErrors || []) {
    process.stderr.write(`[openbridge] invalid JSONC: ${issue.path} (${issue.error})\n`);
  }
  if (!install.installed) {
    process.stderr.write(`${installationGuide(install.discovery)}\n`);
    process.exitCode = 1;
    return;
  }
  const log = createVerboseLog(flags.verbose);
  const liveCatalog = await hydrateDiscoveryWithLiveCatalog(install, {
    refresh: flags.refresh,
    log,
    warn: (m) => process.stderr.write(`${m}\n`),
  });
  const available = listConnectedProviders({ discovery: install.discovery, env: process.env })
    .filter((p) => p.connected);
  const connected = flags.provider ? available.filter((p) => p.id === flags.provider) : available;
  if (flags.provider && !connected.length) {
    const choices = available.map((p) => p.id).sort().join(', ') || '(none)';
    process.stderr.write(`Provider ${JSON.stringify(flags.provider)} is not connected or is disabled. Connected providers: ${choices}.\n`);
    process.exitCode = 1;
    return;
  }
  if (!connected.length) {
    process.stderr.write(`${noProvidersGuide(install.discovery)}\n`);
    process.exitCode = 1;
    return;
  }
  const dbWarn = !liveCatalog.ok ? dbAuthWarning(install.discovery) : null;
  if (dbWarn) process.stderr.write(`[openbridge] ${dbWarn}\n`);

  // Live OpenCode service catalog is authoritative when available; otherwise
  // fall back to `opencode models` + provider /models + cache metadata.
  const syncTimeout = syncTimeoutFromEnv(process.env);
  const cli = liveCatalog.ok ? null : await opencodeModelList(install, log, { refresh: flags.refresh });
  const cliModels = cli && flags.provider
    ? cli.models.filter((m) => m.provider === flags.provider)
    : cli ? cli.models : null;
  const sync = await syncAllCatalogs({
    providers: connected,
    discovery: install.discovery,
    cliModels,
    ...(syncTimeout ? { timeoutMs: syncTimeout } : {}),
    log,
  });
  if (flags._returnCatalog) return { connected, sync };
  const routableIds = connected.filter((p) => p.routable).map((p) => p.id);
    // Resolve routes through the same helper launch uses so the preview can't drift.
  // (Launch also considers a resumed session's pinned model; --list has no resume.)
  const hasExplicitOverride = Boolean(flags.model || (process.env.OPENBRIDGE_MODEL || '').trim());
  const persistedModel = hasExplicitOverride
    ? null
    : readClaudeUserModel({ env: process.env }) || readRememberedModel({ env: process.env })?.lastModel || null;
  let routes;
  try {
    routes = resolveLaunchModels({
      flags, models: sync.models, config: install.discovery.config, providerIds: routableIds,
      persistedModel,
    });
  } catch (err) {
    if (err instanceof OpenBridgeError && err.hint) {
      process.stderr.write(`openbridge: ${err.message}\n\n${err.hint}\n`);
    } else {
      process.stderr.write(`openbridge: ${err.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  const { initial, small } = routes;
  const lines = [];
  lines.push('OpenCode installation:');
  lines.push(`  binary: ${install.binary || '(not on PATH)'}`);
  lines.push(`  auth.json:  ${install.discovery.authPath || '(not found)'}`);
  if (install.discovery.dbPath) {
    lines.push(`  opencode.db: ${install.discovery.dbPath} (${install.discovery.dbAuthStatus})`);
  }
  lines.push(`  config:     ${(install.discovery.configPaths || []).join(', ') || '(not found)'}`);
  if (liveCatalog.ok) {
    lines.push(`  live service: ${liveCatalog.url}${liveCatalog.version ? ` (v${liveCatalog.version})` : ''}${liveCatalog.cached ? ' [cached]' : ''}`);
  }
  lines.push('');
  lines.push(`Providers (${connected.length} connected):`);
  for (const p of connected) {
    const s = sync.summary.find((x) => x.provider === p.id);
    const count = s ? `${s.count} models (${s.source})` : 'no catalog';
    const mark = s && s.count ? '+' : '~';
    lines.push(`  ${mark} ${p.id} (connected${p.routable ? '' : ', unsupported protocol'}) — ${count}`);
  }
  lines.push('');
  const cliKeys = new Set((cliModels || []).map((m) => `${m.provider}/${m.modelId}`));
  const syncKeys = new Set(sync.models.map((m) => `${m.provider}/${m.modelId}`));
  const cliCount = cliModels?.length || 0;
  const notInSyncCount = [...cliKeys].filter((k) => !syncKeys.has(k)).length;
  const addedBySyncCount = cliCount > 0 ? [...syncKeys].filter((k) => !cliKeys.has(k)).length : 0;
  const modelSource = liveCatalog.ok
    ? `live OpenCode service${liveCatalog.version ? ` v${liveCatalog.version}` : ''} (/api/model, ${liveCatalog.models.length} chat models)`
    : cliCount
      ? `opencode models (${cliCount} ${cliCount === 1 ? 'id' : 'ids'})`
      : cli ? 'provider /models (no OpenCode models for this provider)' : 'provider /models (opencode models unavailable)';
  const sourceNotes = [];
  if (notInSyncCount > 0) sourceNotes.push(`${notInSyncCount} not routable here`);
  if (addedBySyncCount > 0) sourceNotes.push(`${addedBySyncCount} added from provider cache`);
  lines.push(`Model source: ${modelSource}` + (sourceNotes.length ? `, ${sourceNotes.join(', ')}` : ''));
  if (initial) {
    
    lines.push(`Default route: ${servedModelId(initial.provider, initial.modelId)} (${initial.source})`);
    lines.push(`Haiku/background route: ${servedModelId(small.provider || initial.provider, small.modelId)}`);
  } else {
    lines.push('Default route: (none resolved) — pass --model <provider>/<model> or connect a provider');
  }
  const favSet = new Set(readFavorites({ env: process.env }).map((f) => servedModelId(f.provider, f.modelId).toLowerCase()));
  const isFav = (m) => favSet.has(servedModelId(m.provider, m.modelId).toLowerCase());
  const listed = (flags.favorites ? sync.models.filter(isFav) : [...sync.models]).sort((a, b) => Number(isFav(b)) - Number(isFav(a)));
  lines.push('', `Models (${listed.length} ${flags.favorites ? 'favorite' : 'chat-capable'} across providers):`);
  for (const m of listed.slice(0, 40)) lines.push(`  ${servedModelId(m.provider, m.modelId)}${m.name && m.name !== m.modelId ? ` — ${m.name}` : ''}${isFav(m) ? ' [favorite]' : ''}`);
  if (listed.length > 40) lines.push(`  … and ${listed.length - 40} more`);

  process.stdout.write(`${lines.join('\n')}\n`);
  process.exitCode = initial ? 0 : 1;
}

async function main() {
  const { flags, command, claudeArgs, favoritesArgs, statsArgs, doctorArgs } = parseCli(process.argv.slice(2));

  if (flags.version && !flags.help) {
    process.stdout.write(`openbridge ${VERSION}\n`);
    process.exitCode = 0;
    return;
  }
  if (command === 'favorites') { await doFavorites(favoritesArgs, flags); return; }
  if (command === 'stats') { doStats(statsArgs, flags.help); return; }
  if (command === 'doctor') { await doDoctor(doctorArgs, flags.help); return; }
  if (flags.help) return showUsage(HELP);
  if (flags.list) {
    await doList(flags);
    return;
  }
  if (!command) {
    process.stderr.write('Hint: run `openbridge claude` to start Claude Code.\n\n');
    process.stderr.write(`${HELP}\n`);
    process.exitCode = 1;
    return;
  }

  const verbose = flags.verbose;
  // Once claude owns the terminal, stderr belongs to its TUI renderer: any
  // stray write corrupts the screen. Flags flip at the spawn below.
  let claudeOwnsTerminal = false;
  const log = createVerboseLog(verbose);
  // Auth-failure hints go to stderr before launch (and in non-interactive
  // runs), but never into a live interactive TUI unless --verbose: a failing
  // background request must fail over silently instead of redrawing the screen.
  const warn = (m) => {
    if (claudeOwnsTerminal && !verbose) return;
    process.stderr.write(`${m.startsWith('[openbridge]') ? m : `[openbridge] ${m}`}\n`);
  };

  // Animated preflight only on a real TTY and never in claude -p/print mode,
  // so piped stdout/JSON is never corrupted. The banner writes to stdout in
  // normal launches (keeping --verbose stderr logs clean); print mode keeps
  // stdout pristine and falls back to a clean non-animated frame on stderr.
  const printMode = isPrintMode(claudeArgs);
  const { bannerStream, interactive } = preflightTarget({ printMode, env: process.env });
  const ui = createPreflight({
    enabled: interactive,
    version: VERSION,
    env: process.env,
    bannerStream,
    bannerAnimate: !printMode,
  });
  let uiCleaned = false;
  let proxy = null;
  const onSigInt = () => onSignal('SIGINT');
  const onSigTerm = () => onSignal('SIGTERM');
  const detachSignals = () => {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  };
  const cleanupUi = () => {
    if (uiCleaned) return;
    uiCleaned = true;
    detachSignals();
    ui.cleanup();
    if (activeUiCleanup === cleanupUi) activeUiCleanup = null;
  };
  activeUiCleanup = cleanupUi;
  const onSignal = (sig) => {
    cleanupUi();
    const exitCode = sig === 'SIGINT' ? 130 : 143;
    let exited = false;
    const finish = () => {
      if (exited) return;
      exited = true;
      process.exit(exitCode);
    };
    // Keep this timer referenced: an unref'd timer lets Node drain the event
    // loop and exit 0 before the 2s bound, losing the 130/143 exit code.
    setTimeout(finish, 2000);
    let closing;
    try {
      closing = proxy && typeof proxy.close === 'function' ? Promise.resolve(proxy.close()) : Promise.resolve();
    } catch {
      closing = Promise.resolve();
    }
    closing.catch(() => {}).then(() => {
      // Let a best-effort Windows `taskkill` finish before exiting.
      setTimeout(finish, 100);
    });
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  await ui.banner();

  // ---- Step 1: OpenCode installation check --------------------------------
  const stepInstall = ui.beginStep('Checking OpenCode installation');
  const install = detectInstallation({ env: process.env });
  for (const issue of install.discovery.configErrors || []) {
    warn(`invalid JSONC: ${issue.path} (${issue.error})`);
  }
  if (!install.installed) {
    stepInstall.fail('not found');
    cleanupUi();
    process.stderr.write(`\n${installationGuide(install.discovery)}\n`);
    process.exitCode = 1;
    return;
  }
  const opencodeVersion = detectOpencodeCliVersion({ binary: install.binary, env: process.env });
  const authKeys = Object.keys(install.discovery.auth || {});
  const authStatus = install.discovery.authPath
    ? authKeys.length
      ? `${authKeys.length} provider${authKeys.length === 1 ? '' : 's'} connected`
      : 'no credentials'
    : 'not found';
  const configDir =
    (install.discovery.configPaths || []).join(', ') || install.discovery.configPath || '(none)';
  stepInstall.succeed(
    `OpenCode ${opencodeVersion} · ${install.binary || install.discovery.authPath || install.discovery.configPath || 'config found'}`,
  );

  // ---- Live OpenCode service catalog (credentials + models) -------------- 
  const liveCatalog = await hydrateDiscoveryWithLiveCatalog(install, {
    refresh: flags.refresh,
    log,
    warn,
  });

  // ---- Step 2: connected providers ---------------------------------------
  const stepProviders = ui.beginStep('Finding connected providers');
  const providers = listConnectedProviders({ discovery: install.discovery, env: process.env });
  const connected = providers.filter((p) => p.connected);
  if (!connected.length) {
    stepProviders.fail('none connected');
    cleanupUi();
    process.stderr.write(`\n${noProvidersGuide(install.discovery)}\n`);
    process.exitCode = 1;
    return;
  }
  stepProviders.succeed(`${connected.length} connected`);
  const dbWarn = !liveCatalog.ok ? dbAuthWarning(install.discovery) : null;
  if (dbWarn) warn(dbWarn);

  // ---- Step 3: OpenCode's own model catalog (+ metadata enrichment) ------
  const stepSync = ui.beginStep('Syncing models from OpenCode');
  const syncTimeout = syncTimeoutFromEnv(process.env);
  const cli = liveCatalog.ok ? null : await opencodeModelList(install, log, { refresh: flags.refresh });
  const sync = await syncAllCatalogs({
    providers: connected,
    discovery: install.discovery,
    cliModels: cli ? cli.models : null,
    ...(syncTimeout ? { timeoutMs: syncTimeout } : {}),
    log,
  });
  const syncDetail = liveCatalog.ok
    ? `${sync.models.length} models from live OpenCode service`
    : cli
      ? `${cli.models.length} models from opencode models`
      : sync.summary.map((s) => `${s.count} from ${s.provider}`).join(', ') || 'no models';
  stepSync.succeed(syncDetail);
  const freeCount = sync.models.filter((m) => m.free).length;

  // ---- Resolve the initial default route (flags / config) ----------------
  const providerFlag = flags.provider;
  const hasExplicitOverride = Boolean(flags.model || (process.env.OPENBRIDGE_MODEL || '').trim());
  const resumeMode = hasResumeFlag(claudeArgs);
  const resumeSessionId = extractResumeSessionId(claudeArgs);
  const restoredSession = resumeSessionId
    ? readSessionModel(resumeSessionId, { env: process.env })
    : null;
  const savedClaudeModel = readClaudeUserModel({ env: process.env });
  const rememberedModel = readRememberedModel({ env: process.env });
  const rememberGatewayModel = (value) => {
    if (typeof value !== 'string') return;
    const clean = value.trim().replace(/\[[^\]]*\]$/, '');
    if (!/^(?:claude-code\/|claude-ob-)/.test(clean)) return;
    const normalized = normalizeServedModel(clean);
    const ref = normalized && normalized.startsWith('claude-code/') ? normalized.slice('claude-code/'.length) : normalized;
    const slash = ref ? ref.indexOf('/') : -1;
    if (slash > 0 && slash < ref.length - 1) {
      rememberModelSelection({ provider: ref.slice(0, slash), modelId: ref.slice(slash + 1), env: process.env });
    }
  };
  rememberGatewayModel(savedClaudeModel);
  const restoredPinModel = resumeMode && !hasExplicitOverride && restoredSession?.model ? restoredSession.model : null;
  const persistedForDefault = hasExplicitOverride
    ? null
    : restoredPinModel || savedClaudeModel || rememberedModel?.lastModel || null;
  const stepDefault = ui.beginStep('Resolving default model');
  const routableIds = connected.filter((p) => p.routable).map((p) => p.id);
  let routes;
  let upstream;
  try {
    routes = resolveLaunchModels({
      flags, models: sync.models, config: install.discovery.config, providerIds: routableIds,
      persistedModel: persistedForDefault,
    });
    const { initial, small } = routes;
    if (initial) {
      const entry = connected.find((p) => p.id === initial.provider) || {};
      upstream = {
        kind: entry.source === 'opencode.json' ? 'custom' : 'provider',
        providerId: initial.provider,
        providerLabel: entry.label || initial.provider,
        baseUrl: entry.baseUrl,
        chatPath: '/chat/completions',
        token: entry.token,
        tokenSource: entry.tokenSource,
        model: initial.modelId,
        modelSource: initial.source,
        haikuProvider: small.provider || initial.provider,
        haikuModel: small.modelId,
        family: modelFamily(initial.modelId),
        contextTokens: modelContextLimit(sync.models, initial.provider, initial.modelId),
        anthropicNative: entry.nativeAnthropic === true,
        authScheme: entry.authScheme,
        models: sync.models.filter((m) => m.provider === initial.provider),
      };
    } else if (providerFlag && sync.models.length && !sync.models.some((m) => m.provider === providerFlag)) {
      // The provider is named explicitly but OpenCode offers no models for it
      // (not connected, disabled, or a subscription that is not active).
      throw new OpenBridgeError(`Provider "${providerFlag}" has no chat models in your OpenCode installation.`, {
        hint: `OpenCode reports ${sync.models.length} models in total. Run \`openbridge --list\` to see them, or \`opencode auth login\` to connect ${providerFlag}.`,
        code: 'NO_PROVIDER_MODELS',
      });
    } else {
      // No usable route in the synced catalog (e.g. --provider with no key):
      // fall back to the resolver so the user gets an actionable error.
      upstream = await resolveUpstream({
        discovery: install.discovery,
        providerOverride: providerFlag,
        env: process.env,
        log,
      });
    }
  } catch (err) {
    stepDefault.fail(err.code || 'failed');
    cleanupUi();
    if (err instanceof OpenBridgeError && err.hint) {
      process.stderr.write(`openbridge: ${err.message}\n\n${err.hint}\n`);
    } else {
      process.stderr.write(`openbridge: ${err.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  stepDefault.succeed(`${upstream.providerId}/${upstream.model}${upstream.modelSource ? ` (${upstream.modelSource})` : ''}`);

  // ---- Locate Claude Code -------------------------------------------------
  const stepClaude = ui.beginStep('Locating Claude Code');
  const claudeExec = findClaudeExecutable();
  if (!claudeExec) {
    stepClaude.fail('not found');
    cleanupUi();
    process.stderr.write(`openbridge: ${claudeNotFoundHint()}\n`);
    process.exitCode = 127;
    return;
  }
  stepClaude.succeed(claudeExec);

  // ---- Step 4: proxy with the full provider registry + discovery catalog ---
  const registry = new Map();
  for (const p of connected) {
    if (!p.routable) continue;
    registry.set(p.id, {
      baseUrl: p.baseUrl,
      token: p.token,
      authScheme: p.authScheme,
      compat: p.compat,
      nativeAnthropic: p.nativeAnthropic === true,
      label: p.label,
      integrationID: p.integrationID,
      viaServe: p.viaServe === true,
      live: p.live === true,
      protocol: p.protocol,
      package: p.package,
      headers: p.headers || {},
      liveModels: p.liveModels,
      modelMeta: p.modelMeta,
      freeModels: p.freeModels,
    });
  }
  if (!registry.has(upstream.providerId)) {
    registry.set(upstream.providerId, {
      baseUrl: upstream.baseUrl,
      token: upstream.token,
      authScheme: upstream.authScheme,
      compat: upstream.kind === 'zen' ? 'openai' : upstream.anthropicNative ? 'anthropic' : 'openai',
      nativeAnthropic: upstream.anthropicNative === true,
      label: upstream.providerLabel,
      integrationID: upstream.providerId === 'opencode' || upstream.providerId === 'opencode-go' ? 'opencode' : upstream.providerId,
      viaServe: upstream.providerId === 'opencode' || upstream.providerId === 'opencode-go',
    });
  }

  // Discovery catalog: live-synced models, with the default provider's catalog
  // as fallback if every provider sync failed.
  let catalogModels = sync.models;
  if (!catalogModels.length && Array.isArray(upstream.models)) {
    catalogModels = upstream.models.map((m) => ({ ...m, provider: upstream.providerId, modelId: m.id, id: `${upstream.providerId}/${m.id}` }));
  }

  const explicitModel = routes.lockModel;
  const haikuProvider = upstream.haikuProvider || upstream.providerId;
  const stepProxy = ui.beginStep('Starting translation proxy');
  try {
    proxy = await startProxy({
      providers: registry,
      // OpenCode-managed providers run through the local `opencode serve` API;
      // that needs the discovered binary.
      opencodeBinary: install.binary,
      defaultRoute: { provider: upstream.providerId, modelId: upstream.model },
      haikuRoute: { provider: haikuProvider, modelId: upstream.haikuModel },
      models: catalogModels,
      aliases: routes.aliases,
      logger: log,
      warn,
      resumeSessionId: resumeSessionId || null,
      resumeMode,
      lockModel: explicitModel,
      recordStats: true,
    });
  } catch (err) {
    stepProxy.fail(err.message);
    cleanupUi();
    process.stderr.write(`openbridge: could not start local proxy: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  const servedDefault = servedModelId(upstream.providerId, upstream.model);
  const servedHaiku = servedModelId(haikuProvider, upstream.haikuModel);
  stepProxy.succeed(`127.0.0.1:${proxy.port} · /model: ${catalogModels.length} models`);

  const providerCounts = new Map();
  for (const m of catalogModels) {
    providerCounts.set(m.provider, (providerCounts.get(m.provider) || 0) + 1);
  }
  const providerRows = connected.map((p) => {
    const s = sync.summary.find((x) => x.provider === p.id);
    const count = s && typeof s.count === 'number' ? s.count : providerCounts.get(p.id) || 0;
    const authSource = p.tokenSource || p.source || (p.live ? 'live OpenCode service' : 'auth.json');
    return {
      id: p.id,
      routable: p.routable,
      source: p.source,
      tokenSource: p.tokenSource,
      authSource,
      modelCount: count,
    };
  });
  const hasRestoredRoute = Boolean(
    resumeMode && !explicitModel && restoredSession?.model &&
    normalizeServedModel(restoredSession.model)?.replace(/\[[^\]]*\]$/, '') === servedDefault,
  );
  const sessionModel = servedDefault;
  ui.summary({
    installation: {
      installed: true,
      version: opencodeVersion,
      binary: install.binary,
      configDir,
      authPath: install.discovery.authPath || '(env)',
      authStatus,
      claudePath: claudeExec,
    },
    providers: providerRows,
    catalog: { total: catalogModels.length, free: freeCount },
    proxy: { url: `http://127.0.0.1:${proxy.port}` },
    route: servedDefault,
    haikuRoute: servedHaiku,
    session: { mode: resumeMode ? 'resumed' : 'new', model: sessionModel },
  });

  // Verbose runs keep the extra log details; normal TTY runs use the summary.
  const note = (m) => {
    if (ui.enabled) {
      if (verbose) ui.line(m);
    } else {
      log(m);
    }
  };
  note(`openbridge ${VERSION}`);
  note(`opencode auth: ${install.discovery.authPath || '(env)'}`);
  note(`providers: ${[...registry.keys()].join(', ')}`);
  note(`default route: ${servedDefault}`);
  note(`haiku/background route: ${servedHaiku}`);
  const breakdown = [...providerCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([provider, count]) => `${provider}:${count}`)
    .join(', ');
  note(
    `discovery: ${catalogModels.length} models served from /v1/models${breakdown ? ` (${breakdown})` : ''}`,
  );
  // Lead with the resolved default route for fresh sessions unless the user
  // chose a model themselves. Fresh sessions do NOT get CLI --model (that
  // would block /model mid-session); instead they get ANTHROPIC_DEFAULT_*
  // env vars plus an isolated --settings file. Resumed sessions seed that
  // isolated settings file with the session's saved model.
  let forwardArgs = withInitialModel(claudeArgs, servedDefault, {
    force: explicitModel,
  });
  const claudeVersion = detectClaudeVersion({ execPath: claudeExec, env: process.env });
  const supportsDefaultModel = claudeSupportsDefaultModel(claudeVersion);
  const initialSettingsModel = explicitModel
    ? servedDefault
    : resumeMode
      ? (hasRestoredRoute ? servedDefault : null)
      : (supportsDefaultModel ? null : servedDefault);
  let launchSettings = null;
  let settingsGuard = null;
  const cleanupLaunchFiles = () => {
    try {
      if (launchSettings) launchSettings.cleanup();
    } catch {
      /* best effort */
    }
    try {
      if (settingsGuard) settingsGuard.cleanup();
    } catch {
      /* best effort */
    }
  };
  try {
    // Snapshot ~/.claude/settings.json and keep any gateway model leak out of
    // it, both before launch and on exit; capture a `/model` choice into the
    // global preferred default before sanitizing the user settings file.
    settingsGuard = createClaudeSettingsGuard({
      env: process.env,
      onSelectedGatewayModel: rememberGatewayModel,
    });
    launchSettings = createLaunchSettings({
      model: initialSettingsModel,
      allowEmpty: !initialSettingsModel && (resumeMode || supportsDefaultModel),
      env: process.env,
    });
    if (launchSettings) forwardArgs = withSettingsFile(forwardArgs, launchSettings.path);
  } catch (err) {
    note(`could not create isolated Claude settings: ${err.message}`);
  }
  process.once('exit', cleanupLaunchFiles);
  // Observation-only hook: cleans up on fatal uncaught exceptions/unhandled
  // rejections without changing Node's default crash behavior.
  process.on('uncaughtExceptionMonitor', cleanupLaunchFiles);
  if (resumeMode && !explicitModel) {
    note("resuming: keeping the session's own model (use openbridge -m to override)");
  }
  note(`spawning claude ${claudeExec} ${forwardArgs.join(' ')}`);

  // ---- Spawn claude; everything after "claude" is forwarded ----------------
  const childEnv = buildClaudeEnv({
    env: process.env,
    port: proxy.port,
    token: 'openbridge-local',
    lockModel: explicitModel,
    model: sessionModel,
    haikuModel: hasRestoredRoute && !routes.small?.explicit ? restoredSession.model : servedHaiku,
    contextTokens: upstream.contextTokens,
    interactive,
  });

  detachSignals();
  ui.cleanup();
  // Once claude owns an interactive TTY, proxy-owned stderr output is off:
  // a background auth failure must fail over silently, never redraw the TUI.
  if (interactive && !verbose) proxy.setQuiet?.(true);
  claudeOwnsTerminal = true;
  let code;
  try {
    code = await runClaude({
      execPath: claudeExec,
      args: forwardArgs,
      env: childEnv,
      proxyClose: proxy.close,
      logger: log,
    });
  } finally {
    cleanupUi();
    cleanupLaunchFiles();
    process.removeListener('exit', cleanupLaunchFiles);
    process.removeListener('uncaughtExceptionMonitor', cleanupLaunchFiles);
  }
  // No forced process.exit: let the event loop drain so fetch/undici sockets
  // close cleanly (a forced exit on Windows can trip libuv's UV_HANDLE_CLOSING
  // assertion).
  process.exitCode = typeof code === 'number' ? code : 1;
}

/**
 * Decide whether this module was invoked as the entry script. When run via
 * `npm link` / global shims (or any symlink), `process.argv[1]` points at the
 * symlinked path while `import.meta.url` points at the real target file, so a
 * raw string comparison fails silently and main() never runs. Resolve both
 * sides with realpathSync (and normalize case on Windows) before comparing.
 */
function invokedAsEntry() {
  if (!process.argv[1]) return false;
  const entryPath = fileURLToPath(import.meta.url);
  const samePath = (p, q) =>
    process.platform === 'win32' ? p.toLowerCase() === q.toLowerCase() : p === q;
  try {
    return samePath(realpathSync(process.argv[1]), realpathSync(entryPath));
  } catch {
    // Unresolvable path (deleted/cycled symlink): fall back to the raw comparison.
    return samePath(process.argv[1], entryPath);
  }
}

export function handleEntrypointError(err, cleanup = null) {
  // The top-level catch is the last chance to restore the terminal after an
  // unexpected startup error, so run the active preflight cleanup first.
  try {
    if (typeof cleanup === 'function') cleanup();
  } catch {
    /* best effort: never hide the original startup error */
  }
  if (err && err.usageError) {
    // CLI usage mistakes get a clean, actionable message (no stack trace).
    process.stderr.write(`${err.message}\n`);
  } else {
    process.stderr.write(`openbridge: unexpected error: ${err.stack || err.message}\n`);
  }
  process.exitCode = 1;
}

if (invokedAsEntry()) {
  main().catch((err) => handleEntrypointError(err, activeUiCleanup));
}

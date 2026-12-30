// test/proxy.test.js — node:test suite for OpenBridge.
// Covers: (1) OpenCode discovery/auth with mock files, (2) non-streaming
// Anthropic -> OpenAI -> Anthropic translation incl. tool_use/tool_result,
// (3) SSE streaming translation incl. fragmented tool-call arguments.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir as osHomedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  addFavorite,
  anthropicPromptText,
  applyConfigFilters,
  candidateDirs,
  CURATED_ZEN_FREE_MODELS,
  DEFAULT_SERVE_FIRST_PROGRESS_TIMEOUT_MS,
  DEFAULT_SERVE_STALL_TIMEOUT_MS,
  DEFAULT_SERVE_TIMEOUT_MS,
  detectInstallation,
  detectOpencodeCliVersion,
  extractZenToken,
  fetchOpencodeServiceCatalog,
  findOpenCode,
  installationGuide,
  isChatModel,
  isFreeOpencodeModel,
  killProcessTree,
  listConnectedProviders,
  mergeDiscoveryAuth,
  modelContextLimit,
  modelIdsFromCache,
  modelsFromProviderConfig,
  modelProtocolFromPackage,
  noProvidersGuide,
  parseOpencodeModelsOutput,
  parseServeToolCalls,
  parseSinceWindow,
  loadOpenCodeConfigs,
  opencodeServiceStatePaths,
  readFavorites,
  readJsonFile,
  readJsoncFile,
  readOpenbridgeState,
  readOpencodeServiceInfo,
  readRememberedModel,
  readSessionModel,
  readSessionModelAsync,
  readSessionModels, readStats, recordStats, recordStatsAsync,
  rememberModelSelection,
  rememberSessionModel,
  rememberSessionModelAsync,
  removeFavorite, resetStats,
  resolveModelAliases,
  resolveServeFirstProgressTimeoutMs,
  resolveServeStallTimeoutMs,
  resolveServeTimeoutMs,
  providerConnection,
  resolveUpstream,
  resetOpencodeCaches,
  runOpencodeModels,
  selectDefaultModel,
  selectInitialModel,
  selectOpencodeCredential,
  selectSmallModel,
  serveChat,
  serveMessageComplete,
  setupInstructions,
  splitModelRef,
  startOpencodeServer,
  stripJsoncComments,
  syncAllCatalogs,
  syncProviderCatalog,
  updateOpenbridgeState,
  updateOpenbridgeStateAsync,
  OpenBridgeError,
} from '../src/opencode.js';
import {
  anthropicToOpenai,
  bridgeNonStreamIntoSse,
  bridgeOpenaiStreamToAnthropic,
  buildModelCatalog,
  collectSseToOpenai,
  estimateTokens,
  extractClaudeSessionId,
  formatLaneFailure,
  isAliasRequest,
  isRetryableFailure,
  isServeDeadError,
  modelFamily,
  normalizeModelId,
  openaiToAnthropic,
  parseModelRef,
  parseRetryAfterMs,
  parseSseEvents,
  remainingCooldownSeconds,
  repairJson,
  resolveSafeBackgroundRoute,
  sanitizeModelIdentityText,
  servedModelId,
  startProxy,
  streamUsageRetryBody,
  stripThinkTags,
} from '../src/proxy.js';
import {
  buildClaudeEnv,
  claudeUserSettingsPath,
  contextSwitchWarning,
  contextWindowCompatibilityWarning,
  resolveLaunchContextTokens,
  createClaudeSettingsGuard,
  createLaunchSettings,
  extractResumeSessionId,
  hasResumeFlag,
  runClaude,
  sweepStaleLaunchSettings,
  withInitialModel,
  withSettingsFile,
} from '../src/runner.js';
import { spawnSafe, spawnSyncSafe } from '../src/spawn.js';
import {
  ANSI,
  ARCH_ROWS,
  BANNER_SUBTITLE,
  BANNER_WIDTH,
  BRIDGE_BAR,
  LOGO_COLORS,
  SPINNER_FRAMES,
  THEME,
  UI_VERSION,
  WORDMARK_ROWS,
  WORDMARK_WIDTH,
  animateBanner,
  banner,
  createPreflight,
  gradientRgb,
  isCI,
  isPrintMode,
  metadataLine,
  renderBanner,
  shimmerRgb,
  supportsAnsi,
  visibleWidth,
} from '../src/ui.js';
import { handleEntrypointError, parseCli, resolveLaunchModels, runDoctor } from '../bin/cli.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PACKAGE_VERSION_RE = PACKAGE_VERSION.replaceAll('.', '\\.');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeHome(t, { auth, config, models } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-test-'));
  const write = async (rel, content) => {
    const p = join(home, rel);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  };
  if (auth) await write(join('.local', 'share', 'opencode', 'auth.json'), auth);
  if (config) await write(join('.config', 'opencode', 'opencode.json'), config);
  if (models) await write(join('.cache', 'opencode', 'models.json'), models);
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function makeLiveCatalog(providerSpecs) {
  const providers = [];
  const models = [];
  const providerById = {};
  for (const spec of providerSpecs) {
    const pkg = spec.package || '@opencode/ai/providers/openai-compatible';
    const list = (spec.models || []).map((raw) => {
      const m = typeof raw === 'string' ? { modelId: raw } : raw;
      const modelId = m.modelId || m.id;
      const packageName = m.package || pkg;
      return {
        id: modelId,
        modelId,
        provider: spec.id,
        providerID: spec.id,
        integrationID: spec.integrationID || spec.id,
        name: m.name || modelId,
        package: packageName,
        protocol: m.protocol || modelProtocolFromPackage(packageName),
        baseUrl: m.baseUrl || spec.baseUrl || null,
        headers: m.headers || {},
        type: 'chat',
        status: 'active',
        free: Boolean(m.free),
        tools: m.tools !== false,
        variants: null,
      };
    });
    const provider = {
      id: spec.id,
      integrationID: spec.integrationID || spec.id,
      name: spec.name || spec.label || spec.id,
      label: spec.label || spec.name || spec.id,
      package: pkg,
      baseUrl: spec.baseUrl || null,
      headers: spec.headers || {},
      modelCount: list.length,
      models: list,
    };
    providers.push(provider);
    providerById[provider.id] = provider;
    models.push(...list);
  }
  return { ok: true, providers, providerById, models, credentials: {}, version: '2.6.3', cached: false, fetchedAt: Date.now() };
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const portOf = (server) => server.address().port;

/** Minimal HTTP client used to talk to the proxy under test. */
function request(port, { method = 'POST', path = '/v1/messages', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            raw: text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sse = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;

/** A representative Claude Code request: system, image, tool_use, tool_result. */
function fullAnthropicBody(overrides = {}) {
  return {
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'You are concise.' }],
    temperature: 0.7,
    stop_sequences: ['STOP'],
    tools: [
      { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
    ],
    tool_choice: { type: 'any' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather in Paris?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '18C and sunny' }] }],
      },
    ],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. OpenCode discovery & auth (mock files)
// ---------------------------------------------------------------------------

test('discovery: finds a XDG-layout OpenCode installation', async (t) => {
  const home = await makeHome(t, {
    auth: { opencode: { type: 'api', key: 'oc_sk_test_1234567890' } },
    config: { model: 'opencode/big-pickle', small_model: 'opencode/mimo-v2.6-flash-free' },
    models: {
      opencode: {
        name: 'OpenCode',
        models: {
          'big-pickle': { id: 'big-pickle', name: 'Big Pickle', tool_call: true },
          'mimo-v2.6-flash-free': { id: 'mimo-v2.6-flash-free', name: 'MiMo', tool_call: true },
        },
      },
    },
  });

  const d = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(d.found, true);
  assert.ok(d.authPath.endsWith(join('.local', 'share', 'opencode', 'auth.json')));
  assert.ok(d.configPath.endsWith(join('.config', 'opencode', 'opencode.json')));
  assert.ok(d.modelsPath.endsWith(join('.cache', 'opencode', 'models.json')));
  assert.equal(d.auth.opencode.key, 'oc_sk_test_1234567890');
  assert.equal(d.config.model, 'opencode/big-pickle');
  assert.equal(d.config.small_model, 'opencode/mimo-v2.6-flash-free');

  const ids = modelIdsFromCache(d.modelsCache).map((m) => m.id);
  assert.ok(ids.includes('big-pickle'));
  assert.ok(ids.includes('mimo-v2.6-flash-free'));
});

test('discovery: XDG env overrides take precedence over default paths', async (t) => {
  const home = await makeHome(t, {
    // Decoy in the default location — must NOT be picked.
    auth: { opencode: { type: 'api', key: 'oc_sk_decoy_decoy_decoy' } },
  });
  const xdg = await mkdtemp(join(tmpdir(), 'openbridge-xdg-'));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  const dataDir = join(xdg, 'data');
  await mkdir(join(dataDir, 'opencode'), { recursive: true });
  await writeFile(
    join(dataDir, 'opencode', 'auth.json'),
    JSON.stringify({ opencode: { type: 'api', key: 'oc_sk_from_xdg_env_1234' } }),
  );

  const d = findOpenCode({
    homedir: home,
    env: { XDG_DATA_HOME: dataDir, XDG_CONFIG_HOME: join(xdg, 'config'), XDG_CACHE_HOME: join(xdg, 'cache') },
    platform: 'linux',
  });
  assert.equal(d.found, true);
  assert.ok(d.authPath.startsWith(dataDir), `authPath ${d.authPath} should be under XDG_DATA_HOME`);
  assert.equal(d.auth.opencode.key, 'oc_sk_from_xdg_env_1234');
});

test('discovery: clean not-found state (no throw)', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const d = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(d.found, false);
  assert.equal(d.authPath, null);
  assert.equal(extractZenToken(d.auth, {}), null);
  assert.ok(setupInstructions(d).includes('Install OpenCode'));
});

test('credentials: env override, oauth/legacy/wellknown shapes, placeholders rejected', () => {
  // Env var wins over auth.json.
  assert.equal(
    extractZenToken({ opencode: { type: 'api', key: 'oc_sk_file_12345678' } }, { OPENCODE_ZEN_API_KEY: 'oc_sk_env_12345678' }).token,
    'oc_sk_env_12345678',
  );
  // Current oauth shape.
  assert.equal(extractZenToken({ opencode: { type: 'oauth', access: 'oa_oauth_token_1234', refresh: 'r', expires: 0 } }, {}).token, 'oa_oauth_token_1234');
  // Legacy nested shape: tokens.default.access_token.
  assert.equal(extractZenToken({ opencode: { tokens: { default: { access_token: 'oc_sk_legacy_token_1234' } } } }, {}).token, 'oc_sk_legacy_token_1234');
  // wellknown shape, non-opencode provider id.
  assert.equal(extractZenToken({ zen: { type: 'wellknown', key: 'wk_wellknown_key_1234', token: 'tk' } }, {}).token, 'wk_wellknown_key_1234');
  // Placeholders are not credentials.
  assert.equal(extractZenToken({ opencode: { type: 'api', key: 'your-key-here' } }, {}), null);
  assert.equal(extractZenToken({}, {}), null);
});

test('config: JSONC comments are stripped without touching strings', () => {
  const jsonc = `{
  // main model
  "model": "opencode/big-pickle", /* block comment */
  "docs": "see https://opencode.ai/docs"
}`;
  const parsed = JSON.parse(stripJsoncComments(jsonc));
  assert.equal(parsed.model, 'opencode/big-pickle');
  assert.equal(parsed.docs, 'see https://opencode.ai/docs');
});

test('models cache: free-tier detection and provider scoping', () => {
  const cache = {
    opencode: {
      models: {
        'big-pickle': { id: 'big-pickle', name: 'Big Pickle', tool_call: true },
        'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', tool_call: true },
      },
    },
    anthropic: {
      models: { 'claude-sonnet-4-5': { id: 'claude-sonnet-4-5', pricing: { input: '3', output: '15' } } },
    },
  };
  const byId = Object.fromEntries(modelIdsFromCache(cache).map((m) => [m.id, m]));
  assert.equal(byId['big-pickle'].free, true); // curated free id
  assert.equal(byId['deepseek-v4.1-flash-free'].free, true); // -free suffix
  assert.equal(byId['claude-sonnet-4-5'].free, false); // priced
  assert.equal(byId['claude-sonnet-4-5'].provider, 'anthropic');
});

test('default model selection prefers curated free tool-capable models', () => {
  const models = [
    { id: 'claude-sonnet-4-5', free: false, tools: true },
    { id: 'mimo-v2.6-flash-free', free: true, tools: true },
    { id: 'big-pickle', free: true, tools: true },
  ];
  assert.equal(selectDefaultModel(models), 'big-pickle');
  assert.equal(selectDefaultModel([{ id: 'only-model', tools: false }]), 'only-model');
  assert.equal(selectDefaultModel([]), null);
});

test('candidateDirs: windows APPDATA/LOCALAPPDATA layout', () => {
  const dirs = candidateDirs({
    homedir: 'C:\\Users\\T',
    env: { APPDATA: 'C:\\Users\\T\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\T\\AppData\\Local' },
    platform: 'win32',
  });
  // The fixture uses Windows separators but join() follows the host platform,
  // so normalise both sides before comparing (the suite also runs on POSIX CI).
  const norm = (p) => p.replace(/\\/g, '/');
  assert.ok(dirs.config.some((p) => norm(p).includes('AppData/Roaming/opencode')));
  assert.ok(dirs.data.some((p) => norm(p).includes('AppData/Local/opencode')));
});

test('candidateDirs: relative XDG overrides are resolved to absolute paths', () => {
  const home = '/home/u';
  const dirs = candidateDirs({
    homedir: home,
    env: { XDG_CONFIG_HOME: 'rel-config', XDG_DATA_HOME: 'rel-data', XDG_CACHE_HOME: 'rel-cache' },
    platform: 'linux',
  });
  assert.equal(dirs.config[0], resolve(home, 'rel-config', 'opencode'));
  assert.equal(dirs.data[0], resolve(home, 'rel-data', 'opencode'));
  assert.equal(dirs.cache[0], resolve(home, 'rel-cache', 'opencode'));
  const relativeHome = candidateDirs({
    env: { HOME: 'rel-home', XDG_CONFIG_HOME: 'rel-config' },
    platform: 'linux',
  });
  assert.equal(relativeHome.config[0], resolve('rel-home', 'rel-config', 'opencode'));
});

test('opencodeServiceStatePaths: relative XDG_STATE_HOME is resolved against homedir', () => {
  const home = '/home/u';
  const paths = opencodeServiceStatePaths({
    homedir: home,
    env: { XDG_STATE_HOME: 'rel-state' },
    platform: 'linux',
  });
  assert.equal(paths[0], resolve(home, 'rel-state', 'opencode', 'service.json'));
});

test('resolveHomedir: HOME, then USERPROFILE, then the OS home', async () => {
  // Loaded lazily so the rest of this file still loads on builds without it.
  const { resolveHomedir } = await import('../src/opencode.js');
  assert.equal(resolveHomedir({ HOME: '/srv/home', USERPROFILE: 'C:/u' }), resolve('/srv/home'));
  assert.equal(resolveHomedir({ USERPROFILE: '/win/u' }), resolve('/win/u'));
  assert.equal(resolveHomedir({ HOME: 'rel-home' }), resolve('rel-home'));
  assert.equal(resolveHomedir({}), osHomedir());
});

// ---------------------------------------------------------------------------
// 2. Non-streaming translation: Anthropic -> OpenAI -> Anthropic
// ---------------------------------------------------------------------------

test('anthropicToOpenai: full conversation translation (system, image, tool_use, tool_result)', () => {
  const out = anthropicToOpenai(fullAnthropicBody(), { model: 'zen-main', haikuModel: 'zen-haiku' });

  assert.equal(out.model, 'zen-main');
  assert.equal(out.stream, false);
  assert.equal(out.max_tokens, 1024);
  assert.equal(out.temperature, 0.7);
  assert.deepEqual(out.stop, ['STOP']);
  assert.deepEqual(out.tools, [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    },
  ]);
  assert.equal(out.tool_choice, 'required'); // anthropic "any" -> openai "required"

  const [sys, user, asst, tool] = out.messages;
  assert.equal(sys.role, 'system');
  assert.equal(sys.content, 'You are concise.');

  assert.equal(user.role, 'user');
  assert.equal(user.content[0].type, 'text');
  assert.equal(user.content[0].text, 'Weather in Paris?');
  assert.equal(user.content[1].type, 'image_url');
  assert.equal(user.content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');

  assert.equal(asst.role, 'assistant');
  assert.equal(asst.content, 'Let me check.');
  assert.deepEqual(asst.tool_calls, [
    { id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
  ]);

  assert.equal(tool.role, 'tool');
  assert.equal(tool.tool_call_id, 'toolu_1');
  assert.equal(tool.content, '18C and sunny');
});

test('anthropicToOpenai: preserves interleaved user text and images, including after a tool result', () => {
  const content = [
    { type: 'text', text: 'Before:' },
    { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
    { type: 'text', text: 'After:' },
    { type: 'image', source: { type: 'url', url: 'https://example.com/b.png' } },
  ];
  const expected = [
    { type: 'text', text: 'Before:' },
    { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    { type: 'text', text: 'After:' },
    { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
  ];
  const out = anthropicToOpenai({
    messages: [
      { role: 'user', content },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, ...content] },
    ],
  });
  assert.deepEqual(out.messages[0].content, expected);
  assert.deepEqual(out.messages.slice(2), [
    { role: 'tool', tool_call_id: 't1', content: 'ok' },
    { role: 'user', content: expected },
  ]);
});

test('anthropicToOpenai: joins text-only blocks with blank lines', () => {
  const content = [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }];
  const out = anthropicToOpenai({ messages: [{ role: 'user', content }] });
  assert.equal(out.messages[0].content, 'one\n\ntwo');
});

test('anthropicToOpenai: model tier mapping and preserved thinking blocks', () => {
  // haiku-tier request -> haiku model
  const haiku = anthropicToOpenai(fullAnthropicBody({ model: 'claude-haiku-4-5-20251001' }), {
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  assert.equal(haiku.model, 'zen-haiku');

  // sonnet/opus tiers -> main model
  assert.equal(anthropicToOpenai(fullAnthropicBody({ model: 'claude-opus-4-5' }), { model: 'zen-main', haikuModel: 'zen-haiku' }).model, 'zen-main');
  assert.equal(anthropicToOpenai(fullAnthropicBody({ model: 'claude-sonnet-4-5' }), { model: 'zen-main', haikuModel: 'zen-haiku' }).model, 'zen-main');

  // thinking blocks map to the provider reasoning field instead of vanishing;
  // redacted_thinking keeps an explicit marker.
  const out = anthropicToOpenai(
    {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'ok' }] },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'ciphertext' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' }] },
      ],
    },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages[0].content, 'ok');
  assert.equal(out.messages[0].reasoning_content, 'hmm');
  assert.equal(out.messages[0].tool_calls, undefined);
  assert.equal(out.messages[1].role, 'assistant');
  assert.equal(out.messages[1].reasoning_content, '[redacted_thinking]');
  assert.equal(out.messages[2].role, 'tool');
  assert.equal(out.messages[2].content, 'Error: boom');
});

test('anthropicToOpenai: tool_choice variants, url images, stop slicing, defaults', () => {
  const mk = (toolChoice, stop) =>
    anthropicToOpenai(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
        ...(stop !== undefined ? { stop_sequences: stop } : {}),
      },
      { model: 'zen-main', haikuModel: 'zen-haiku' },
    );
  assert.equal(mk('auto').tool_choice, 'auto');
  assert.equal(mk('none').tool_choice, 'none');
  assert.equal(mk({ type: 'none' }).tool_choice, 'none');
  assert.equal(mk({ type: 'auto' }).tool_choice, 'auto');
  assert.equal(mk({ type: 'any' }).tool_choice, 'required');
  assert.deepEqual(mk({ type: 'tool', name: 'deploy' }).tool_choice, { type: 'function', function: { name: 'deploy' } });
  assert.throws(() => mk({ type: 'bogus' }), /unsupported tool_choice/);
  assert.equal(mk(undefined).tool_choice, undefined);
  assert.deepEqual(mk(undefined, ['a', 'b', 'c', 'd', 'e', 'f']).stop, ['a', 'b', 'c', 'd']); // OpenAI caps at 4

  // url-based image source passes through
  const out = anthropicToOpenai(
    { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }] }] },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages[0].content[0].image_url.url, 'https://x/y.png');

  // missing max_tokens gets a sane default; string system becomes a system message
  const out2 = anthropicToOpenai({ model: 'm', system: 'be brief', messages: [{ role: 'user', content: 'hi' }] }, { model: 'zen-main', haikuModel: 'zen-haiku' });
  assert.equal(out2.max_tokens, 8192);
  assert.equal(out2.messages[0].role, 'system');
  assert.equal(out2.messages[0].content, 'be brief');
});

test('anthropicToOpenai: rejects non-positive, non-integer and non-finite max_tokens with 400', () => {
  const ok = anthropicToOpenai(fullAnthropicBody({ max_tokens: 2048 }), { model: 'm', haikuModel: 'm' });
  assert.equal(ok.max_tokens, 2048);

  const invalid = [0, -5, 1.5, NaN, Infinity, null, 'bad', Number.MAX_SAFE_INTEGER + 1];
  for (const max_tokens of invalid) {
    assert.throws(
      () => anthropicToOpenai(fullAnthropicBody({ max_tokens }), { model: 'm', haikuModel: 'm' }),
      (err) => err.statusCode === 400 && /max_tokens must be a positive finite integer/.test(err.message),
      `max_tokens=${JSON.stringify(max_tokens)} should be rejected`,
    );
  }
});

test('openaiToAnthropic: content + tool_calls with usage and stop_reason mapping', () => {
  const resp = {
    id: 'chatcmpl-9',
    model: 'zen-main',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: 'I will check.',
          tool_calls: [{ id: 'call_7', type: 'function', function: { name: 'search', arguments: '{"q":"hi"}' } }],
        },
      },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
  };
  const m = openaiToAnthropic(resp, 'claude-sonnet-4-5');
  assert.equal(m.type, 'message');
  assert.equal(m.role, 'assistant');
  assert.equal(m.id, 'msg_chatcmpl-9');
  const msgChoice = [{ finish_reason: 'stop', message: { content: 'ok' } }];
  assert.equal(openaiToAnthropic({ id: 'msg_native', choices: msgChoice }, 'm').id, 'msg_native');
  assert.equal(openaiToAnthropic({ id: 'msg_msg_nested', choices: msgChoice }, 'm').id, 'msg_msg_nested');
  assert.match(openaiToAnthropic({ choices: msgChoice }, 'm').id, /^msg_/);
  assert.equal(m.model, 'claude-sonnet-4-5');
  assert.equal(m.stop_reason, 'tool_use');
  assert.deepEqual(m.usage, { input_tokens: 11, output_tokens: 5 });
  assert.equal(m.content[0].type, 'text');
  assert.equal(m.content[0].text, 'I will check.');
  assert.equal(m.content[1].type, 'tool_use');
  assert.equal(m.content[1].id, 'call_7');
  assert.equal(m.content[1].name, 'search');
  assert.deepEqual(m.content[1].input, { q: 'hi' });
});

test('openaiToAnthropic: finish_reason mapping, reasoning separation, empty guard', () => {
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'length', message: { content: 'x' } }] }, 'm').stop_reason, 'max_tokens');
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: 'x' } }] }, 'm').stop_reason, 'end_turn');
  assert.equal(openaiToAnthropic({ choices: [{ finish_reason: 'content_filter', message: { content: 'x' } }] }, 'm').stop_reason, 'refusal');

  // Reasoning stays a separate thinking block, never visible assistant text.
  const reasoning = openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: 'the answer' } }] }, 'm');
  assert.equal(reasoning.content[0].type, 'thinking');
  assert.equal(reasoning.content[0].thinking, 'the answer');
  assert.ok(!reasoning.content.some((block) => block.type === 'text' && block.text === 'the answer'));
  const mixed = openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: 'visible', reasoning: 'secret thought' } }] }, 'm');
  assert.equal(mixed.content[0].type, 'thinking');
  assert.equal(mixed.content[0].thinking, 'secret thought');
  assert.equal(mixed.content[1].type, 'text');
  assert.equal(mixed.content[1].text, 'visible');

  // Legacy function_call responses synthesize a tool_use block.
  const legacy = openaiToAnthropic(
    { choices: [{ finish_reason: 'function_call', message: { content: '', function_call: { name: 'lookup', arguments: '{"q":"x"}' } } }] },
    'm',
  );
  assert.equal(legacy.stop_reason, 'tool_use');
  assert.equal(legacy.content.length, 1);
  assert.equal(legacy.content[0].type, 'tool_use');
  assert.equal(legacy.content[0].name, 'lookup');
  assert.deepEqual(legacy.content[0].input, { q: 'x' });

  // Never emit an empty content array — Claude Code requires >= 1 block.
  const empty = openaiToAnthropic({ choices: [{ finish_reason: 'stop', message: { content: '' } }] }, 'm');
  assert.equal(empty.content.length, 1);
  assert.equal(empty.content[0].type, 'text');
});

test('openaiToAnthropic: preserves cache token fields and estimates missing usage with requestBody', () => {
  const cached = openaiToAnthropic({
    choices: [{ finish_reason: 'stop', message: { content: 'cached answer' } }],
    usage: {
      prompt_tokens: 80,
      completion_tokens: 9,
      prompt_tokens_details: { cached_tokens: 32, cache_write_tokens: 8 },
    },
  }, 'm');
  assert.deepEqual(cached.usage, {
    input_tokens: 40,
    cache_read_input_tokens: 32,
    cache_creation_input_tokens: 8,
    output_tokens: 9,
  });

  const clamped = openaiToAnthropic({
    choices: [{ finish_reason: 'stop', message: { content: 'x' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 12 } },
  }, 'm');
  assert.deepEqual(clamped.usage, {
    input_tokens: 0,
    cache_read_input_tokens: 12,
    output_tokens: 2,
  });

  const reqBody = { messages: [{ role: 'user', content: 'estimate my prompt tokens please' }] };
  const estimated = openaiToAnthropic({
    choices: [{ finish_reason: 'stop', message: { content: 'sixteen-char msg' } }],
    usage: {},
  }, 'm', reqBody);
  assert.deepEqual(estimated.usage, {
    input_tokens: estimateTokens(reqBody),
    output_tokens: 4,
  });

  const bare = openaiToAnthropic({
    choices: [{ finish_reason: 'stop', message: { content: 'sixteen-char msg' } }],
    usage: {},
  }, 'm');
  assert.deepEqual(bare.usage, { input_tokens: 0, output_tokens: 0 });
});

test('repairJson: tolerates truncation, chatter, quotes, commas', () => {
  assert.deepEqual(repairJson('{"a":1}'), { a: 1 });
  assert.deepEqual(repairJson('{"a":1,}'), { a: 1 });
  assert.deepEqual(repairJson('{"a":1,"b":[2,'), { a: 1, b: [2] });
  assert.deepEqual(repairJson('Sure! Here it is: {"a": 1}'), { a: 1 });
  assert.deepEqual(repairJson("{'a': 1}"), { a: 1 });
  assert.deepEqual(repairJson('{a: 1}'), { a: 1 });
  assert.deepEqual(repairJson(''), {});
  assert.deepEqual(repairJson('complete garbage'), {});
  assert.deepEqual(repairJson('{"a"'), {});
});

test('modelFamily / estimateTokens / parseSseEvents', () => {
  assert.equal(modelFamily('claude-sonnet-5'), 'anthropic');
  assert.equal(modelFamily('big-pickle'), 'openai');
  assert.ok(estimateTokens({ system: 'sys', messages: [{ role: 'user', content: 'hello world this is a sentence' }] }) > 0);
  const basic = estimateTokens({ messages: [{ role: 'user', content: 'hello' }] });
  assert.ok(estimateTokens({ messages: [{ role: 'user', content: 'hello' }], tools: [{ name: 'lookup', input_schema: { properties: { query: { type: 'string' } } } }] }) > basic);
  assert.ok(estimateTokens({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoning text' }] }] }) > basic);
  assert.ok(estimateTokens({ messages: [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 'opaque reasoning payload' }] }] }) > basic);
  assert.ok(estimateTokens({ messages: [], tool_choice: { type: 'tool', name: 'lookup' } }) > 1);
  assert.ok(estimateTokens({ system: [{ type: 'text', text: 'system instructions' }], messages: [] }) > 1);
  assert.ok(estimateTokens({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'nested result words' }] }] }] }) > basic);
  assert.ok(estimateTokens({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }] }] }) > basic);
  assert.ok(estimateTokens({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }] }] }] }) > basic);

  const events = parseSseEvents('event: message_start\ndata: {"type":"message_start"}\n\ndata: {"a":1}\n\n: comment\n\n');
  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'message_start');
  assert.deepEqual(events[1].data, { a: 1 });
});

// ---------------------------------------------------------------------------
// 2b. Integration: non-streaming round trip through the real proxy server
// ---------------------------------------------------------------------------

test('integration: non-stream round trip incl. tool_use and tool_result', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-xyz',
          object: 'chat.completion',
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: 'I will check.',
                tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lyon","unit":"C"}' } }],
              },
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
        }),
      );
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'test-token-123',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody() });
  assert.equal(res.status, 200);

  // What the upstream actually received (the Anthropic->OpenAI half).
  const up = seen[0];
  assert.equal(up.url, '/chat/completions');
  assert.equal(up.headers.authorization, 'Bearer test-token-123');
  assert.equal(up.body.model, 'zen-main');
  assert.equal(up.body.stream, false);
  assert.equal(up.body.messages[0].role, 'system');
  assert.equal(up.body.messages[0].content, 'You are concise.');
  assert.equal(up.body.messages[1].content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');
  assert.deepEqual(up.body.messages[2].tool_calls[0].function, { name: 'get_weather', arguments: '{"city":"Paris"}' });
  assert.equal(up.body.messages[3].role, 'tool');
  assert.equal(up.body.messages[3].tool_call_id, 'toolu_1');
  assert.equal(up.body.messages[3].content, '18C and sunny');
  assert.equal(up.body.tool_choice, 'required');
  assert.deepEqual(up.body.stop, ['STOP']);

  // What Claude Code received back (the OpenAI->Anthropic half).
  const msg = res.json();
  assert.equal(msg.type, 'message');
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.model, 'claude-sonnet-4-5');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content[0].type, 'text');
  assert.equal(msg.content[0].text, 'I will check.');
  assert.equal(msg.content[1].type, 'tool_use');
  assert.equal(msg.content[1].id, 'call_9');
  assert.equal(msg.content[1].name, 'get_weather');
  assert.deepEqual(msg.content[1].input, { city: 'Lyon', unit: 'C' });
  assert.deepEqual(msg.usage, { input_tokens: 42, output_tokens: 7 });
});

test('integration: haiku-tier requests route to the haiku model', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'cc', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ model: 'claude-haiku-4-5-20251001' }) });
  assert.equal(res.status, 200);
  assert.equal(seen[0].model, 'zen-haiku');
});

test('integration: count_tokens answers locally, upstream errors and outages map cleanly', async (t) => {
  // count_tokens
  const errServer = await startServer((req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '403 FreeTierError: free tier is restricted' } }));
  });
  t.after(() => errServer.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(errServer)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const ct = await request(proxy.port, { path: '/v1/messages/count_tokens', body: fullAnthropicBody() });
  assert.equal(ct.status, 200);
  assert.ok(ct.json().input_tokens > 0);

  // upstream 403 with Zen's free-tier error
  const forbidden = await request(proxy.port, { body: fullAnthropicBody() });
  assert.equal(forbidden.status, 403);
  const errBody = forbidden.json();
  assert.equal(errBody.type, 'error');
  assert.equal(errBody.error.type, 'permission_error');
  assert.match(errBody.error.message, /FreeTierError/);
  assert.match(errBody.error.message, /free tier/i);

  // upstream unreachable -> 502 api_error
  const deadProxy = await startProxy({ baseUrl: 'http://127.0.0.1:1', token: 'tok', model: 'm', haikuModel: 'm' });
  t.after(() => deadProxy.close());
  const dead = await request(deadProxy.port, { body: fullAnthropicBody() });
  assert.equal(dead.status, 502);
  assert.equal(dead.json().error.type, 'api_error');
});

test('count_tokens rejects malformed JSON and structurally invalid bodies with 400', async (t) => {
  const proxy = await startProxy({ baseUrl: 'http://127.0.0.1:1', token: 'tok', model: 'm', haikuModel: 'm' });
  t.after(() => proxy.close());
  const check400 = async (body) => {
    const res = await request(proxy.port, { path: '/v1/messages/count_tokens', headers: { 'content-type': 'application/json' }, body });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.json().error.type, 'invalid_request_error');
  };
  await check400('{');
  await check400('');
  await check400([]);
  await check400({ messages: 'not-an-array' });
  await check400({ messages: [], tools: 'not-an-array' });
  await check400({ messages: [], system: 42 });
  const empty = await request(proxy.port, { path: '/v1/messages/count_tokens', body: { messages: [] } });
  assert.equal(empty.status, 200);
  assert.equal(empty.json().input_tokens, 1);
});

test('messages: invalid max_tokens is rejected with 400 before any upstream call', async (t) => {
  let fetchCalls = 0;
  const proxy = await startProxy({
    baseUrl: 'http://127.0.0.1:1',
    token: 'tok',
    model: 'm',
    haikuModel: 'm',
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('upstream must not be called');
    },
  });
  t.after(() => proxy.close());

  const invalid = [0, -5, 1.5, NaN, Infinity, null, 'bad', Number.MAX_SAFE_INTEGER + 1];
  for (const max_tokens of invalid) {
    const reply = await request(proxy.port, { body: fullAnthropicBody({ max_tokens }) });
    assert.equal(reply.status, 400, `max_tokens=${JSON.stringify(max_tokens)}`);
    assert.equal(reply.json().error.type, 'invalid_request_error');
    assert.match(reply.json().error.message, /max_tokens/);
  }
  assert.equal(fetchCalls, 0);

  const valid = await request(proxy.port, { body: fullAnthropicBody({ max_tokens: 2048 }) });
  // Validation passed; the unreachable stub can only fail with a transport error, not a 400.
  assert.notEqual(valid.status, 400);
});

// ---------------------------------------------------------------------------
// 3. SSE streaming translation
// ---------------------------------------------------------------------------

test('SSE usage is requested only for translated streaming requests', () => {
  assert.deepEqual(anthropicToOpenai({ stream: true }).stream_options, { include_usage: true });
  assert.equal('stream_options' in anthropicToOpenai({ stream: false }), false);
});

test('SSE usage retry removes just the rejected option and cannot repeat', () => {
  const body = anthropicToOpenai(fullAnthropicBody({ stream: true }));
  const { stream_options, ...plain } = body;
  const rejection = JSON.stringify({ error: { param: 'stream_options', message: 'Unsupported parameter' } });
  assert.deepEqual(streamUsageRetryBody(body, 400, rejection), plain);
  assert.deepEqual(streamUsageRetryBody(body, 422, 'Unknown field: include_usage'), plain);
  const badRequest = { error: 'Bad Request', message: 'Unknown field: stream_options' };
  const validation = { detail: [{ loc: ['body', 'stream_options'], input: 'quota exceeded' }] };
  assert.deepEqual([
    streamUsageRetryBody(body, 400, JSON.stringify(badRequest)),
    streamUsageRetryBody(body, 422, JSON.stringify(validation)),
  ], [plain, plain]);
  const nested = { error: { detail: validation.detail, request: 'quota exceeded' } };
  assert.deepEqual(streamUsageRetryBody(body, 422, JSON.stringify(nested)), plain);
  assert.equal(streamUsageRetryBody(body, 400, JSON.stringify({ ...badRequest, error: 'quota exceeded' })), null);
  assert.equal(streamUsageRetryBody(body, 422, JSON.stringify({ ...nested, type: 'QuotaExceeded' })), null);
  assert.equal(streamUsageRetryBody(body, 400, JSON.stringify({ ...badRequest, error: { code: 'insufficient_quota' } })), null);
  const quota = { detail: [{ loc: ['body', 'stream_options'], msg: 'quota exceeded' }] };
  assert.equal(streamUsageRetryBody(body, 422, JSON.stringify(quota)), null);
  const error = { detail: [{ loc: ['body', 'model'], msg: 'Invalid model', input: body }] };
  assert.equal(streamUsageRetryBody(body, 422, JSON.stringify(error)), null);
  assert.equal(streamUsageRetryBody(body, 400, JSON.stringify({ error: 'Invalid model', request: body })), null);
  assert.deepEqual(streamUsageRetryBody(body, 422, '{"detail":[{"loc":["body","stream_options"]}]}'), plain);
  assert.equal(streamUsageRetryBody(plain, 400, rejection), null);
  assert.equal(streamUsageRetryBody(body, 400, 'Unknown model'), null);
  assert.equal(streamUsageRetryBody(body, 429, rejection), null);
  assert.equal(streamUsageRetryBody(body, 400, 'Free usage limit reached: stream_options'), null);
  assert.deepEqual(body.stream_options, { include_usage: true });
});

test('SSE usage arrives after live text and finish_reason in a choices-free frame', async () => {
  const requestBody = fullAnthropicBody({ stream: true });
  const events = [];
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const encode = (chunk) => new TextEncoder().encode(sse(chunk));
  const finished = bridgeOpenaiStreamToAnthropic(stream.readable, (_, data) => events.push(data), undefined, { requestBody });
  await writer.write(encode({ choices: [{ delta: { content: 'hello' } }], usage: null }));
  assert.equal(events.at(-1).delta.text, 'hello');
  await writer.write(encode({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
  await writer.write(encode({ choices: [], usage: { prompt_tokens: 43, completion_tokens: 17 } }));
  await writer.write(encode('[DONE]'));
  await writer.close();
  await finished;
  assert.deepEqual(events.at(-2).usage, { input_tokens: 43, output_tokens: 17 });
  assert.deepEqual(events[0].message.usage, { input_tokens: estimateTokens(requestBody), output_tokens: 0 });
});

test('SSE usage merges early cache counts and later totals in live and buffered streams', async () => {
  const raw = sse({ choices: [], usage: { prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 32 } } })
    + sse({ choices: [{ delta: { content: 'answer' } }], usage: { completion_tokens: 2 } })
    + sse({ choices: [], usage: { prompt_tokens: null, completion_tokens: 9, prompt_tokens_details: { cache_write_tokens: 8 } } })
    + sse('[DONE]');
  const live = [];
  await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => live.push(data));
  const buffered = [];
  bridgeNonStreamIntoSse(collectSseToOpenai(raw), 'm', (_, data) => buffered.push(data));
  assert.deepEqual(live[0].message.usage, { input_tokens: 48, cache_read_input_tokens: 32, output_tokens: 2 });
  const usage = { input_tokens: 40, cache_read_input_tokens: 32, cache_creation_input_tokens: 8, output_tokens: 9 };
  assert.deepEqual(live.at(-2).usage, usage);
  assert.deepEqual(buffered[0].message.usage, { ...usage, output_tokens: 0 });
  assert.deepEqual(buffered.at(-2).usage, usage);
});

test('SSE usage estimates missing counts across fragments and preserves reported zeroes', async () => {
  const requestBody = fullAnthropicBody({ stream: true });
  const text = sse({ choices: [{ delta: { content: 'a' } }] }) + sse({ choices: [{ delta: { content: 'bcd' } }] });
  for (const [usage, expected] of [
    [undefined, { input_tokens: estimateTokens(requestBody), output_tokens: 1 }],
    [{ prompt_tokens: 28 }, { input_tokens: 28, output_tokens: 1 }],
    [{ completion_tokens: 8 }, { input_tokens: estimateTokens(requestBody), output_tokens: 8 }],
    [{ prompt_tokens: 0, completion_tokens: 0 }, { input_tokens: 0, output_tokens: 0 }],
  ]) {
    const events = [];
    const raw = text + sse({ choices: [], usage }) + sse('[DONE]');
    await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => events.push(data), undefined, { requestBody });
    assert.deepEqual(events.at(-2).usage, expected);
  }
});

test('SSE usage on truncation counts visible text and excludes unfinished tool calls', async () => {
  const raw = sse({ choices: [{ delta: { content: 'hello' } }], usage: { prompt_tokens: 25 } })
    + sse({ choices: [{ delta: { tool_calls: [{ function: { name: 'write', arguments: '{"path":' } }] } }] });
  const events = [];
  const result = await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => events.push(data), undefined, { requireFinish: true });
  assert.equal(result.complete, false);
  assert.deepEqual(result.usage, { input_tokens: 25, output_tokens: 2 });
  assert.equal(events.at(-1).type, 'content_block_stop');
});

test('SSE from a JSON completion reports output tokens only in the final delta', () => {
  const requestBody = fullAnthropicBody({ stream: true });
  const choices = [{ message: { content: 'hello world' } }];
  for (const [usage, expected] of [
    [{ prompt_tokens: 10, completion_tokens: 7 }, { input_tokens: 10, output_tokens: 7 }],
    [{ prompt_tokens: 0, completion_tokens: 0 }, { input_tokens: 0, output_tokens: 0 }],
    [undefined, { input_tokens: estimateTokens(requestBody), output_tokens: 3 }],
  ]) {
    const events = [];
    const meta = bridgeNonStreamIntoSse({ choices, usage }, 'm', (_, data) => events.push(data), requestBody);
    assert.deepEqual(events[0].message.usage, { ...expected, output_tokens: 0 });
    assert.deepEqual(events.map((e) => e.type), [
      'message_start', 'ping', 'content_block_start', 'content_block_delta',
      'content_block_stop', 'message_delta', 'message_stop',
    ]);
    assert.deepEqual(events.at(-2).usage, expected);
    assert.deepEqual(meta.usage, expected);
  }
});

test('SSE preserves first-seen block order across interleaved tools and text', async () => {
  const deltas = [
    { tool_calls: [{ index: 0, id: 'a', function: { name: 'write_file', arguments: '{"path":' } }] },
    { content: 'between' },
    { tool_calls: [{ index: 1, id: 'b', function: { name: 'list', arguments: '{}' } }] },
    { content: 'after' },
    { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
  ];
  const raw = deltas.map((delta) => sse({ choices: [{ delta }] })).join('') + sse('[DONE]');
  const events = [];
  await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => events.push(data));

  assert.deepEqual(events.map((e) => [e.type, e.index]), [
    ['message_start', undefined], ['ping', undefined],
    ...[0, 1, 2, 3].flatMap((i) => [
      ['content_block_start', i], ['content_block_delta', i], ['content_block_stop', i],
    ]),
    ['message_delta', undefined], ['message_stop', undefined],
  ]);
  const blocks = events.filter((e) => e.content_block).map((e) => e.content_block);
  assert.deepEqual(blocks.map((b) => b.id ?? b.type), ['a', 'text', 'b', 'text']);
  const parts = events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta);
  assert.deepEqual(parts.map((d) => d.text ?? JSON.parse(d.partial_json)), [{ path: 'a.txt' }, 'between', {}, 'after']);
});

test('integration: SSE streaming with fragmented tool-call arguments', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(sse(o));
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: null }] });
      // tool call 1: name first, then fragmented arguments
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty": "Paris"}' } }] }, finish_reason: null }] });
      // tool call 2 (different index)
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'search_web', arguments: '{"q":"bri' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: 'dge"}' } }] }, finish_reason: null }] });
      send({ id: 'cc1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.equal(seen[0].stream, true); // upstream saw the translated stream flag

  const events = parseSseEvents(res.raw);
  const names = events.map((e) => e.event);
  const data = (e) => e.data;

  // Event skeleton
  assert.equal(names[0], 'message_start');
  assert.equal(data(events[0]).message.role, 'assistant');
  assert.ok(names.includes('ping'));
  assert.equal(names[names.length - 1], 'message_stop');

  // Text streams live as text_delta on block 0, and closes before tools start.
  const textStartIdx = events.findIndex((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'text');
  const toolStartIdx = events.findIndex((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  const textStopIdx = events.findIndex((e) => e.event === 'content_block_stop' && e.data.index === 0);
  assert.ok(textStartIdx < toolStartIdx, 'text block must start before tool blocks');
  assert.ok(textStopIdx < toolStartIdx, 'text block must close before tool blocks');
  const textDeltas = events.filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta').map((e) => e.data.delta.text);
  assert.deepEqual(textDeltas, ['Hel', 'lo']);

  // Tool blocks: started in first-seen index order with correct ids/names.
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.deepEqual(
    toolStarts.map((e) => [e.data.content_block.name, e.data.content_block.id]),
    [
      ['get_weather', 'call_1'],
      ['search_web', 'call_2'],
    ],
  );

  // Tool arguments arrive as complete, valid JSON (buffered + repaired).
  const argDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json);
  assert.deepEqual(
    argDeltas.map((s) => JSON.parse(s)),
    [
      { city: 'Paris' },
      { q: 'bridge' },
    ],
  );

  // Block indices are unique and ordered; stop reasons map correctly.
  const toolStops = events.filter((e) => e.event === 'content_block_stop').map((e) => e.data.index);
  assert.deepEqual(toolStops, [0, 1, 2]);
  const msgDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(typeof msgDelta.data.usage.output_tokens, 'number');
});

test('integration: SSE with truncated tool arguments is repaired, not fatal', async (t) => {
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_t', function: { name: 'edit_file', arguments: '{"path": "/tmp/x", "content": "trunc' } }] }, finish_reason: null }] }));
      res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.equal(toolStart.data.content_block.name, 'edit_file');
  const argDelta = events.find((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta');
  const parsed = JSON.parse(argDelta.data.delta.partial_json); // must not throw
  assert.equal(typeof parsed, 'object');
  const msgDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(events[events.length - 1].event, 'message_stop');
});

test('integration: SSE empty completion yields a well-formed empty assistant message', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const names = events.map((e) => e.event);
  assert.ok(names.includes('message_start'));
  assert.ok(names.includes('content_block_start'));
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
  assert.equal(names[names.length - 1], 'message_stop');
});

test('integration: upstream error object mid-stream becomes an Anthropic error event', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }));
    res.write(sse({ error: { message: 'upstream exploded' } }));
    res.end();
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());

  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  assert.equal(res.status, 200);
  const events = parseSseEvents(res.raw);
  const errEvent = events.find((e) => e.event === 'error');
  assert.ok(errEvent, 'expected an SSE error event');
  assert.match(errEvent.data.error.message, /upstream exploded/);
  assert.deepEqual(events.slice(-3).map((e) => e.event), ['content_block_stop', 'error', 'message_stop']);
  assert.equal(events.at(-3).data.index, events.find((e) => e.event === 'content_block_start').data.index);
  assert.ok(!events.some((e) => e.event === 'message_delta'));
});

test('SSE joins split tool names and ids without duplicating repeated fields', async () => {
  const raw = [
    { index: 0, function: { name: 'co', arguments: '{"n":' } },
    { index: 1, id: 'call_', function: { name: 'read', arguments: '{"file":"' } },
    { index: 1, id: 'b', function: { name: 'read', arguments: 'ação' } },
    { index: 1, id: 'call_b', function: { name: 'read', arguments: '"}' } },
    { index: 0, id: 'call_a', function: { name: 'de', arguments: '1}' } },
  ].map((call) => sse({ choices: [{ delta: { tool_calls: [call] } }] })).join('');
  for (const liveTools of [true, false]) {
    const events = [];
    await bridgeOpenaiStreamToAnthropic(
      new Response(raw + 'data: [DONE]\n\n').body, (_, e) => events.push(e), () => {}, { liveTools },
    );
    const a = ['call_a', 'code', { n: 1 }];
    const b = ['call_b', 'read', { file: 'ação' }];
    const blocks = events.filter((e) => e.type.startsWith('content_block_'));
    assert.deepEqual(blocks.map((e) => e.index), [0, 0, 0, 1, 1, 1]);
    const calls = [0, 3].map((i) => {
      const { id, name } = blocks[i].content_block;
      assert.equal(blocks[i + 2].type, 'content_block_stop');
      return [id, name, JSON.parse(blocks[i + 1].delta.partial_json)];
    });
    assert.deepEqual(calls, liveTools ? [b, a] : [a, b]);
  }
});

test('SSE waits for a late tool id even when arguments are complete', async () => {
  const raw = sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'list', arguments: '{}' } }] } }] });
  for (const id of ['call_late', null]) {
    const late = id ? sse({ choices: [{ delta: { tool_calls: [{ index: 0, id }] } }] }) : '';
    const events = [];
    await bridgeOpenaiStreamToAnthropic(
      new Response(raw + late + 'data: [DONE]\n\n').body, (_, e) => events.push(e), () => {}, { liveTools: true },
    );
    const starts = events.filter((e) => e.content_block?.type === 'tool_use');
    assert.equal(starts.length, 1);
    if (id) assert.equal(starts[0].content_block.id, id);
    else assert.match(starts[0].content_block.id, /^toolu_/);
  }
});

test('SSE truncation keeps a complete live tool and drops its unfinished sibling', async () => {
  const raw = sse({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"file":' } },
    { index: 1, id: 'call_b', function: { name: 'list', arguments: '{}' } },
  ] } }] });
  const events = [];
  const result = await bridgeOpenaiStreamToAnthropic(
    new Response(raw).body, (_, e) => events.push(e), () => {}, { liveTools: true, requireFinish: true },
  );
  assert.equal(result.complete, false);
  assert.equal(result.nextIndex, 1);
  assert.deepEqual(events.filter((e) => e.content_block).map((e) => e.content_block.id), ['call_b']);
  assert.ok(!events.some((e) => e.type === 'message_stop'));
});

test('SSE error closes text after a live tool exactly once and never repairs a partial tool', async () => {
  const tool = (index, args) => ({ index, id: 'call_' + index, function: { name: 'lookup', arguments: args } });
  for (const args of ['{}', '{"key":']) {
    const raw = sse({ choices: [{ delta: { tool_calls: [tool(0, args)] } }] })
      + sse({ choices: [{ delta: { content: 'after' } }] })
      + sse({ error: { message: 'stream failed' } });
    const events = [];
    await assert.rejects(bridgeOpenaiStreamToAnthropic(
      new Response(raw).body, (_, data) => events.push(data), () => {}, { liveTools: true },
    ), /stream failed/);
    const blocks = events.filter((e) => e.type.startsWith('content_block_'));
    assert.deepEqual(blocks.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type),
      args === '{}' ? ['tool_use', 'text'] : []);
    assert.deepEqual(blocks.filter((e) => e.type === 'content_block_stop').map((e) => e.index),
      args === '{}' ? [0, 1] : []);
    assert.ok(!events.some((e) => e.type === 'message_delta' || e.type === 'message_stop'));
  }
});

// ---------------------------------------------------------------------------
// 3b. Anthropic-native passthrough (Zen claude-family routing)
// ---------------------------------------------------------------------------

test('integration: claude-family ids passthrough natively, others translate', async (t) => {
  const hits = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      hits.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      if (req.url === '/messages') {
        // Anthropic-native surface: relay verbatim SSE.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"native-ok"}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'cc2', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'translated-ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      }
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'zen-token-xyz',
    model: 'claude-sonnet-5',
    haikuModel: 'mimo-free',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  // A: claude-family request -> verbatim passthrough to /messages
  const a = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], stream: true },
    headers: { 'anthropic-version': '2023-06-01' },
  });
  assert.equal(a.status, 200);
  assert.match(a.raw, /native-ok/);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, '/messages');
  assert.equal(hits[0].headers.authorization, 'Bearer zen-token-xyz');
  assert.equal(hits[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(hits[0].body.model, 'claude-sonnet-5');

  // B: haiku-tier request maps to a non-claude id -> translation path
  const b = await request(proxy.port, {
    body: { model: 'claude-haiku-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(b.status, 200);
  assert.equal(b.json().content[0].text, 'translated-ok');
  assert.equal(hits[1].url, '/chat/completions');
  assert.equal(hits[1].body.model, 'mimo-free');
  assert.equal(hits[1].headers.authorization, 'Bearer zen-token-xyz');
});

test('integration: bearer-native relay defaults anthropic-version when the client omits it', async (t) => {
  const hits = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'zen-token-xyz',
    model: 'claude-sonnet-5',
    haikuModel: 'mimo-free',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], stream: true },
  });
  assert.equal(res.status, 200);
  assert.match(res.raw, /message_stop/);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, '/messages');
  assert.equal(hits[0].headers.authorization, 'Bearer zen-token-xyz');
  assert.equal(hits[0].headers['anthropic-version'], '2023-06-01');

  const supplied = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], stream: true },
    headers: { 'anthropic-version': '2024-01-01' },
  });
  assert.equal(supplied.status, 200);
  assert.equal(hits.length, 2);
  assert.equal(hits[1].headers['anthropic-version'], '2024-01-01', 'client-supplied version wins');
});

test('integration: native relay does not duplicate mixed-case provider anthropic-version', async (t) => {
  const hits = [];
  const upstream = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push({ headers: req.headers, raw: req.rawHeaders });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({
    providers: new Map([['native', {
      baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
      token: 'native-token',
      compat: 'anthropic',
      nativeAnthropic: true,
      headers: { 'Anthropic-Version': '2024-01-01' },
    }]]),
    defaultRoute: { provider: 'native', modelId: 'claude-sonnet-5' },
    models: [{ id: 'native/claude-sonnet-5', provider: 'native', modelId: 'claude-sonnet-5' }],
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: { model: 'claude-code/native/claude-sonnet-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], stream: true },
  });
  assert.equal(res.status, 200);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].headers['anthropic-version'], '2024-01-01');
  const rawVersionHeaders = [];
  for (let i = 0; i < hits[0].raw.length; i += 2) {
    if (String(hits[0].raw[i]).toLowerCase() === 'anthropic-version') rawVersionHeaders.push(hits[0].raw[i + 1]);
  }
  assert.deepEqual(rawVersionHeaders, ['2024-01-01'], 'only one anthropic-version header is sent');
});

test('integration: translated response preserves upstream msg_ ids through the proxy', async (t) => {
  const upstream = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_native',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 't',
    model: 'big-pickle',
    haikuModel: 'big-pickle',
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: { model: 'big-pickle', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json().id, 'msg_native');
});

test('integration: native relay forwards safe upstream headers and strips hop-by-hop/private headers', async (t) => {
  let calls = 0;
  const upstream = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'request-id': 'req_123',
          'x-request-id': 'xreq_123',
          'anthropic-ratelimit-remaining': '42',
          'anthropic-ratelimit-input-tokens-remaining': '100',
          'x-ratelimit-remaining': '7',
          'retry-after': '9',
          'connection': 'keep-alive',
          'keep-alive': 'timeout=5',
          'set-cookie': 'session=secret',
          'x-secret': 'hidden',
          'proxy-authenticate': 'Basic realm="secret"',
        });
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        );
      } else {
        res.writeHead(429, {
          'content-type': 'application/json',
          'request-id': 'req_err',
          'x-request-id': 'xreq_err',
          'anthropic-ratelimit-remaining': '0',
          'retry-after': '12',
        });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'upstream rate limited' } }));
      }
    });
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 't',
    model: 'claude-sonnet-5',
    haikuModel: 'claude-sonnet-5',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  const ok = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], stream: true },
    headers: { 'anthropic-version': '2023-06-01' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'text/event-stream');
  assert.equal(ok.headers['request-id'], 'req_123');
  assert.equal(ok.headers['x-request-id'], 'xreq_123');
  assert.equal(ok.headers['anthropic-ratelimit-remaining'], '42');
  assert.equal(ok.headers['anthropic-ratelimit-input-tokens-remaining'], '100');
  assert.equal(ok.headers['x-ratelimit-remaining'], '7');
  assert.equal(ok.headers['retry-after'], '9');
  assert.equal(ok.headers['set-cookie'], undefined);
  assert.equal(ok.headers['x-secret'], undefined);
  assert.equal(ok.headers['proxy-authenticate'], undefined);
  assert.notEqual(ok.headers.connection, 'close', 'upstream hop-by-hop connection header is not copied');

  const err = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], stream: false },
    headers: { 'anthropic-version': '2023-06-01' },
  });
  assert.equal(err.status, 429);
  assert.equal(err.headers['request-id'], 'req_err');
  assert.equal(err.headers['x-request-id'], 'xreq_err');
  assert.equal(err.headers['anthropic-ratelimit-remaining'], '0');
  assert.equal(err.headers['retry-after'], '12');
  assert.equal(err.json().error.type, 'rate_limit_error');
});

// ---------------------------------------------------------------------------
// 4. CLI smoke tests
// ---------------------------------------------------------------------------

test('cli: --version, --help, unknown flag, and no-command behaviors', () => {
  const cli = join(PROJECT_ROOT, 'bin', 'cli.js');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  const v = run(['--version']);
  assert.equal(v.status, 0);
  assert.match(v.stdout, new RegExp(`^openbridge ${PACKAGE_VERSION_RE}`));

  const h = run(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /USAGE/);
  assert.match(h.stdout, /--refresh/);
  assert.match(h.stdout, /claude-code/);
  assert.match(h.stdout, /help\s+Same as --help/);
  assert.match(h.stdout, /version\s+Same as --version/);
  // Regression for #83: help must not promise the removed [free] display tags, and it
  // should list the environment switches the CLI and README actually support.
  assert.doesNotMatch(h.stdout, /\[free\]/);
  for (const name of ['OPENBRIDGE_MAX_BODY_BYTES', 'OPENBRIDGE_COLOR_DEPTH', 'OPENBRIDGE_OFFLINE', 'OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS', 'OPENBRIDGE_SERVE_STALL_TIMEOUT_MS']) {
    assert.match(h.stdout, new RegExp(name), 'help should document ' + name);
  }
  const helpAlias = run(['help']);
  assert.equal(helpAlias.status, 0);
  assert.match(helpAlias.stdout, /USAGE/);
  const versionAlias = run(['version']);
  assert.equal(versionAlias.status, 0);
  assert.match(versionAlias.stdout, new RegExp(`^openbridge ${PACKAGE_VERSION_RE}`));

  const versionHelp = run(['version', '-h']);
  assert.equal(versionHelp.status, 0);
  assert.match(versionHelp.stdout, /USAGE/);

  const bad = run(['--bogus', 'claude']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown openbridge flag/);
  // Usage errors must be clean and actionable — no stack traces, no silent exit.
  assert.doesNotMatch(bad.stderr, /node:internal|unexpected error/);

  const none = run([]);
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '', 'no-command usage must not pollute stdout');
  assert.match(none.stderr, /openbridge claude/);
  assert.match(none.stderr, /USAGE/);
});

test('cli: subcommand help validates all arguments before running a command', async (t) => {
  const home = await makeHome(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: home, OPENBRIDGE_OFFLINE: '1', PATH: home };
  const run = (args) => spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args.split(' ')], {
    cwd: home, env, encoding: 'utf8', timeout: 10000,
  });

  for (const args of [
    'favorites --help', 'favorites ls -h', 'pin -h', 'unpin --help', 'help favorites',
    'stats --reset -h', 'stats --help --since=7d', 'doctor --probe --help', 'doctor -h',
  ]) {
    const result = run(args);
    assert.equal(result.status, 0, args);
    assert.match(result.stdout, /^Usage: openbridge (favorites|stats|doctor)\b/, args);
    assert.equal(result.stderr, '', args);
  }

  for (const args of [
    'favorites list extra', 'favorites ls -h extra', 'favorites add p/m extra', 'favorites rm --bogus',
    'pin p/m extra', 'unpin p/m extra', 'favorites unknown -h', 'help favorites list extra',
    'stats --help --bogus', 'stats --bogus -h', 'stats -h --since', 'stats --since -h',
    'doctor -h extra', 'doctor --bogus --help', '--help doctor --bogus',
  ]) {
    const result = run(args);
    assert.equal(result.status, 1, args);
    assert.equal(result.stdout, '', args);
    assert.match(result.stderr, /Unknown|Unexpected|requires a value/, args);
    assert.doesNotMatch(result.stderr, /\n\s+at /, args);
  }
});

test('cli: explicit launch overrides must resolve before locating Claude, including on resume', async (t) => {
  const home = await makeHome(t);
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: home,
    OPENBRIDGE_LIVE_CATALOG: '0', XDG_CACHE_HOME: join(home, '.cache'),
  };
  const proxy = await startProxy({
    providers: { opencode: providerConnection({ pid: 'opencode', env }) },
    defaultRoute: { provider: 'opencode', modelId: CURATED_ZEN_FREE_MODELS[0] },
    stateEnv: env,
  });
  t.after(() => proxy.close());
  const local = buildClaudeEnv({ port: proxy.port, env });
  const config = {
    provider: { bridge: {
      options: { baseURL: `${local.ANTHROPIC_BASE_URL}/v1`, apiKey: local.ANTHROPIC_AUTH_TOKEN },
      models: Object.fromEntries(CURATED_ZEN_FREE_MODELS.map((id) => [id, {}])),
    } },
    model: 'bridge/big-pickle',
  };
  await writeFile(join(home, 'opencode.json'), JSON.stringify(config));
  const sessionId = 'explicit-launch';
  rememberSessionModel({ sessionId, provider: 'bridge', modelId: 'beam-free', env });
  const run = (args, overrides = {}) => new Promise((resolve, reject) => {
    execFile(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      cwd: home, env: { ...env, ...overrides }, timeout: 12000,
    }, (err, stdout, stderr) => {
      if (err && !Number.isInteger(err.code)) return reject(err);
      resolve({ status: err?.code || 0, stdout, stderr });
    });
  });
  const resume = ['claude', '--resume', sessionId];
  for (const [args, overrides, label] of [
    [['--model', 'brdge/big-pickle', 'claude'], {}, '--model'],
    [['-m', 'bridge/typo', ...resume], {}, '--model'],
    [['--haiku-model=typo', 'claude'], {}, '--haiku-model'],
    [resume, { OPENBRIDGE_MODEL: 'typo' }, 'OPENBRIDGE_MODEL'],
    [resume, { OPENBRIDGE_HAIKU_MODEL: 'typo' }, 'OPENBRIDGE_HAIKU_MODEL'],
  ]) {
    await t.test(args.join(' ') + ' ' + label, async () => {
      const result = await run(args, overrides);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(label), result.stderr);
      assert.match(result.stderr, /bridge\/big-pickle/);
      assert.match(result.stderr, /openbridge --list/);
      assert.match(result.stderr, /opencode auth login/);
      assert.doesNotMatch(result.stderr, /Locating Claude|unexpected error/);
    });
  }
    // --list must reject unresolved overrides exactly like launch does (#60).
  for (const [args, overrides, label] of [
    [['--list', '--model', 'bridge/typo'], {}, '--model'],
    [['--list', '--haiku-model=typo'], {}, '--haiku-model'],
    [['--list'], { OPENBRIDGE_MODEL: 'typo' }, 'OPENBRIDGE_MODEL'],
    [['--list'], { OPENBRIDGE_HAIKU_MODEL: 'typo' }, 'OPENBRIDGE_HAIKU_MODEL'],
  ]) {
    await t.test(`${args.join(' ')} ${label}`, async () => {
      const result = await run(args, overrides);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.includes(label), result.stderr);
      assert.match(result.stderr, /bridge\/big-pickle/);
      assert.match(result.stderr, /openbridge --list/);
    });
  }
  // Without bad overrides, --list still works and shows the configured default.
  const listed = await run(['--list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Default route: claude-code\/bridge\/big-pickle/);
});

test('cli: explicit launch rejects unavailable models before considering saved or automatic defaults', () => {
  const config = { provider: { bridge: { models: { 'beam-free': {} } } } };
  const models = modelsFromProviderConfig(config, 'bridge');
  const persistedModel = 'bridge/beam-free';
  const fallback = selectInitialModel({ models, persistedModel });
  assert.equal(fallback.source, 'saved /model selection');
  assert.throws(() => selectInitialModel({ models, persistedModel, modelOverride: 'typo' }), /--model/);
  assert.throws(() => selectSmallModel({ modelOverride: 'typo', fallback }), /--haiku-model/);
});

test('cli: explicit launch resolves aliases and locks only the requested primary route', async (t) => {
  const home = await makeHome(t);
  const catalog = Object.fromEntries(CURATED_ZEN_FREE_MODELS.map((id) => [id, {}]));
  const config = {
    provider: { opencode: { models: catalog }, bridge: { models: catalog } },
    model: 'opencode/big-pickle', small_model: 'opencode/beam-free',
    aliases: { fast: 'bridge/beam-free', 'opencode/fast': 'bridge/beam-free' },
  };
  const providerIds = Object.keys(config.provider);
  const models = providerIds.flatMap((id) => modelsFromProviderConfig(config, id));
  const launch = (args, env = {}, selection = { models, config }) => resolveLaunchModels({
    flags: parseCli([...args, 'claude', '--resume']).flags, ...selection, providerIds,
    env: { XDG_CACHE_HOME: home, ...env },
  });
  const defaults = launch([]);
  assert.equal(defaults.lockModel, false);
  assert.equal(defaults.initial.source, 'opencode.json "model"');
  assert.equal(defaults.small.modelId, 'beam-free');

  const selected = launch(['--model=fast', '--haiku-model', 'opencode/big-pickle'], {
    OPENBRIDGE_MODEL: 'typo', OPENBRIDGE_HAIKU_MODEL: 'typo',
  });
  assert.equal(selected.lockModel, true);
  assert.equal(selected.initial.provider, 'bridge');
  assert.equal(selected.initial.modelId, 'beam-free');
  assert.equal(selected.small.provider, 'opencode');
  assert.equal(selected.small.modelId, 'big-pickle');

  const alias = launch(['-m', 'opencode/fast', '--haiku-model', 'big-pickle']);
  assert.equal(alias.lockModel, true);
  assert.equal(alias.initial.provider, 'bridge');
  assert.equal(alias.initial.modelId, 'beam-free');
  assert.equal(alias.small.provider, 'bridge');
  assert.equal(launch(['-m', 'opencode/big-pickle', '--haiku-model', 'beam-free']).small.provider, 'opencode');
  const background = launch(['--provider', 'opencode'], { OPENBRIDGE_HAIKU_MODEL: 'fast' });
  assert.equal(background.lockModel, false);
  assert.equal(background.small.explicit, true);
  assert.equal(background.small.provider, 'bridge');
  const primary = launch([], { OPENBRIDGE_MODEL: ' claude-code/bridge/beam-free ' });
  assert.equal(primary.lockModel, true);
  assert.equal(primary.initial.source, 'OPENBRIDGE_MODEL env');
  assert.equal(primary.initial.modelId, 'beam-free');
  assert.equal(launch(['-p', 'bridge', '-m', 'opencode/fast']).initial.provider, 'bridge');
  const aliases = { OPENBRIDGE_ALIASES: 'bridge/fast=opencode/beam-free,quick=opencode/beam-free' };
  const limited = { models: models.filter((m) => m.modelId === (m.provider === 'opencode' ? 'beam-free' : 'big-pickle')) };
  for (const name of ['bridge/fast', 'BRIDGE/FAST']) {
    const args = ['-m', name, '--haiku-model', 'big-pickle'];
    assert.throws(() => launch(args, aliases, limited), /Cannot resolve --haiku-model/);
    assert.throws(() => launch(['-p', 'bridge', ...args], aliases), /Cannot resolve --model/);
    const { initial, small } = launch(args, aliases);
    assert.deepEqual([initial.provider, small.provider], ['opencode', 'opencode']);
  }
  assert.equal(launch(['-m', 'QUICK', '--haiku-model', 'big-pickle'], aliases).small.provider, 'bridge');
  assert.throws(() => launch(['--provider', 'opencode', '-m', 'opencode/fast']), /Cannot resolve --model/);
  assert.throws(() => launch(['-m', 'disconnected/beam-free']), /Cannot resolve --model/);
  const forwarded = parseCli(['claude', '--model', 'sonnet']);
  assert.equal(forwarded.flags.model, null);
  assert.deepEqual(forwarded.claudeArgs, ['--model', 'sonnet']);
});

test('cli: top-level error handler cleans up the active preflight UI', () => {
  const previousExitCode = process.exitCode;
  const previousWrite = process.stderr.write;
  const chunks = [];
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  let cleaned = 0;
  try {
    handleEntrypointError(new Error('boom'), () => { cleaned += 1; });
  } finally {
    process.stderr.write = previousWrite;
    process.exitCode = previousExitCode;
  }
  assert.equal(cleaned, 1, 'cleanup runs before the startup error is reported');
  assert.match(chunks.join(''), /unexpected error: Error: boom/);
});

// ---------------------------------------------------------------------------
// 5. Provider scoping, chat-only filtering, --provider support
// ---------------------------------------------------------------------------

test('models cache: provider scoping and chat-only filtering', () => {
  const cache = {
    opencode: {
      models: {
        'big-pickle': { id: 'big-pickle', tool_call: true },
        'flux-image-gen': { id: 'flux-image-gen', modalities: { input: ['text'], output: ['image'] } },
        'tts-voice': { id: 'tts-voice', modalities: { input: ['text'], output: ['audio'] } },
        'chat-ok': { id: 'chat-ok', modalities: { input: ['text', 'image'], output: ['text'] } },
        'no-modality-info': { id: 'no-modality-info', tool_call: true },
      },
    },
    openrouter: {
      models: {
        'deepseek/deepseek-chat': { id: 'deepseek/deepseek-chat', modalities: { output: ['text'] } },
        'openai/whisper-1': { id: 'openai/whisper-1', modalities: { input: ['audio'], output: ['text'] } },
      },
    },
  };

  // Scoped to opencode: only opencode entries, image/audio models excluded.
  const zen = modelIdsFromCache(cache, { provider: 'opencode' }).map((m) => m.id);
  assert.ok(zen.includes('big-pickle'));
  assert.ok(zen.includes('chat-ok'));
  assert.ok(zen.includes('no-modality-info')); // no modality info -> keep (conservative)
  assert.ok(!zen.includes('flux-image-gen'));
  assert.ok(!zen.includes('tts-voice'));
  assert.ok(!zen.includes('deepseek/deepseek-chat'));

  // Scoped to openrouter: whisper is audio input but text output -> kept.
  const or = modelIdsFromCache(cache, { provider: 'openrouter' }).map((m) => m.id);
  assert.deepEqual(or, ['deepseek/deepseek-chat', 'openai/whisper-1']);

  // Unscoped: still filters non-chat models everywhere.
  const all = modelIdsFromCache(cache).map((m) => m.id);
  assert.ok(!all.includes('flux-image-gen'));
  assert.ok(!all.includes('tts-voice'));

  assert.equal(isChatModel({ modalities: { output: ['text'] } }), true);
  assert.equal(isChatModel({ modalities: { output: ['image'] } }), false);
  assert.equal(isChatModel({ modalities: { output: [] } }), true);
  assert.equal(isChatModel({}), true);
});

test('resolveUpstream: --provider openrouter uses cache api url + auth.json key + scoped models', async () => {
  const discovery = {
    found: true,
    auth: { openrouter: { type: 'api', key: 'sk-or-test-1234567890' } },
    config: {},
    modelsCache: {
      openrouter: {
        api: 'https://openrouter.ai/api/v1',
        npm: '@openrouter/ai-sdk-provider',
        env: ['OPENROUTER_API_KEY'],
        name: 'OpenRouter',
        models: {
          'deepseek/deepseek-chat': { id: 'deepseek/deepseek-chat', tool_call: true, modalities: { output: ['text'] } },
          'black-forest-labs/flux-image': { id: 'black-forest-labs/flux-image', modalities: { output: ['image'] } },
        },
      },
    },
  };
  const up = await resolveUpstream({ discovery, providerOverride: 'openrouter', env: {} });
  assert.equal(up.kind, 'provider');
  assert.equal(up.providerId, 'openrouter');
  assert.equal(up.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(up.token, 'sk-or-test-1234567890');
  assert.equal(up.authScheme, 'bearer');
  assert.equal(up.model, 'deepseek/deepseek-chat'); // image model filtered out of default selection
  assert.equal(up.anthropicNative, false);
  assert.equal(up.haikuModel, 'deepseek/deepseek-chat');
});

test('resolveUpstream: provider env-key fallback, model from config prefix, custom provider options', async () => {
  // env fallback via the cache entry's env names
  const nvidiaUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {},
      modelsCache: {
        nvidia: {
          api: 'https://integrate.api.nvidia.com/v1',
          npm: '@ai-sdk/openai-compatible',
          env: ['NVIDIA_API_KEY'],
          models: { 'meta/llama-3': { id: 'meta/llama-3', tool_call: true } },
        },
      },
    },
    providerOverride: 'nvidia',
    env: { NVIDIA_API_KEY: 'nvapi-key-123456789' },
  });
  assert.equal(nvidiaUp.token, 'nvapi-key-123456789');
  assert.equal(nvidiaUp.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(nvidiaUp.model, 'meta/llama-3');

  // config model with provider prefix is honored (prefix stripped, slashes kept)
  const cfgUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: { openrouter: { type: 'api', key: 'sk-or-cfg-1234567890' } },
      config: { model: 'openrouter/deepseek/deepseek-r1' },
      modelsCache: { openrouter: { api: 'https://openrouter.ai/api/v1', models: {} } },
    },
    providerOverride: 'openrouter',
    env: {},
  });
  assert.equal(cfgUp.model, 'deepseek/deepseek-r1');

  // custom provider in opencode.json (options.baseURL shape) wins for its own id
  const customUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {
        provider: {
          'my-gateway': { type: 'custom', name: 'My Gateway', options: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'gw-key-123456789' }, models: { m1: { id: 'm1', tool_call: true } } },
        },
      },
      modelsCache: {},
    },
    providerOverride: 'my-gateway',
    env: {},
  });
  assert.equal(customUp.kind, 'custom');
  assert.equal(customUp.baseUrl, 'http://127.0.0.1:9/v1');
  assert.equal(customUp.token, 'gw-key-123456789');
});

test('resolveUpstream: live catalog provider keeps opencode.json custom apiKey ahead of auth/env', async () => {
  const live = makeLiveCatalog([
    { id: 'my-gateway', baseUrl: 'https://gw.example.com/v1', models: ['gpt-main'] },
  ]);

  // A custom provider configured in opencode.json that also appears in the
  // live catalog must keep its configured apiKey; the live branch previously
  // resolved credentials only from auth.json/env and dropped the custom key.
  const customKeyUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {
        provider: {
          'my-gateway': {
            type: 'custom',
            name: 'My Gateway',
            options: { baseURL: 'https://gw.example.com/v1', apiKey: 'gw-key-custom-123456789' },
            models: { 'gpt-main': { id: 'gpt-main', tool_call: true } },
          },
        },
      },
      liveCatalog: live,
      modelsCache: {},
    },
    providerOverride: 'my-gateway',
    env: {},
  });
  assert.equal(customKeyUp.baseUrl, 'https://gw.example.com/v1');
  assert.equal(customKeyUp.model, 'gpt-main');
  assert.equal(customKeyUp.token, 'gw-key-custom-123456789');
  assert.equal(customKeyUp.tokenSource, 'opencode.json provider.my-gateway');

  // Without a configured custom key, an auth.json credential still resolves.
  const authUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: { 'my-gateway': { type: 'api', key: 'gw-auth-json-123456789' } },
      config: {},
      liveCatalog: live,
      modelsCache: {},
    },
    providerOverride: 'my-gateway',
    env: {},
  });
  assert.equal(authUp.model, 'gpt-main');
  assert.equal(authUp.token, 'gw-auth-json-123456789');
  assert.equal(authUp.tokenSource, 'auth.json');

  // A non-custom live provider keeps its env credential resolution unchanged.
  const envUp = await resolveUpstream({
    discovery: {
      found: true,
      auth: {},
      config: {},
      liveCatalog: live,
      modelsCache: {},
    },
    providerOverride: 'my-gateway',
    env: { MY_GATEWAY_API_KEY: 'gw-env-key-123456789' },
  });
  assert.equal(envUp.model, 'gpt-main');
  assert.equal(envUp.token, 'gw-env-key-123456789');
  assert.equal(envUp.tokenSource, 'env');
});

test('resolveUpstream: anthropic provider gets native passthrough with x-api-key', async () => {
  const up = await resolveUpstream({
    discovery: {
      found: true,
      auth: { anthropic: { type: 'api', key: 'sk-ant-test-123456' } },
      config: {},
      modelsCache: {
        anthropic: { npm: '@ai-sdk/anthropic', models: { 'claude-sonnet-4-5': { id: 'claude-sonnet-4-5', tool_call: true } } },
      },
    },
    providerOverride: 'anthropic',
    env: {},
  });
  assert.equal(up.kind, 'provider');
  assert.equal(up.authScheme, 'x-api-key');
  assert.equal(up.anthropicNative, true);
  assert.equal(up.model, 'claude-sonnet-4-5');
  assert.equal(up.baseUrl, 'https://api.anthropic.com/v1'); // built-in directory fallback
});

test('resolveUpstream: OPENCODE_GO_BASE_URL routes opencode-go chat to the same URL as discovery', async () => {
  const discovery = {
    found: true,
    auth: { opencode: { type: 'api', key: 'oc_sk_go_1234567890' } },
    config: {},
    modelsCache: {
      'opencode-go': {
        api: 'https://stale-cache.example/v1',
        npm: '@ai-sdk/openai-compatible',
        models: { 'glm-5.3': { id: 'glm-5.3', tool_call: true } },
      },
    },
  };
  const env = { OPENCODE_GO_BASE_URL: 'https://my-proxy.example/v1/', OPENBRIDGE_UPSTREAM_URL: 'https://generic.example/v1' };
  const up = await resolveUpstream({ discovery, providerOverride: 'opencode-go', env });
  assert.equal(up.baseUrl, 'https://my-proxy.example/v1');
  // Discovery resolves the identical URL (same precedence chain).
  assert.equal(providerConnection({ pid: 'opencode-go', discovery, env }).baseUrl, up.baseUrl);

  // Unset: built-in Go gateway, unchanged from before (cache/generic env ignored).
  const fallback = await resolveUpstream({ discovery, providerOverride: 'opencode-go', env: {} });
  assert.equal(fallback.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(providerConnection({ pid: 'opencode-go', discovery, env: {} }).baseUrl, fallback.baseUrl);
});

test('resolveUpstream: unknown provider and missing credentials fail with actionable hints', async () => {
  const emptyDiscovery = { found: true, auth: {}, config: {}, modelsCache: {} };
  await assert.rejects(
    resolveUpstream({ discovery: emptyDiscovery, providerOverride: 'mystery-provider', env: {} }),
    (err) => err instanceof OpenBridgeError && err.code === 'UNKNOWN_PROVIDER' && /base URL/i.test(err.message),
  );

  const nvidiaNoCreds = {
    found: true,
    auth: {},
    config: {},
    modelsCache: {
      nvidia: { api: 'https://integrate.api.nvidia.com/v1', npm: '@ai-sdk/openai-compatible', env: ['NVIDIA_API_KEY'], models: { 'meta/llama-3': { tool_call: true } } },
    },
  };
  await assert.rejects(
    resolveUpstream({ discovery: nvidiaNoCreds, providerOverride: 'nvidia', env: {} }),
    (err) => err instanceof OpenBridgeError && /opencode auth login/.test(err.hint) && /NVIDIA_API_KEY/.test(err.hint),
  );
});

test('integration: foreground upstream 401/403 triggers the stderr hint exactly once', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
  });
  t.after(() => upstream.close());

  const warns = [];
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'zen-main',
    haikuModel: 'zen-haiku',
    providerLabel: 'OpenRouter',
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());

  const body = { model: 'm1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
  const r1 = await request(proxy.port, { body });
  const r2 = await request(proxy.port, { body });
  assert.equal(r1.status, 401);
  assert.equal(r2.status, 401);
  assert.equal(warns.length, 1, 'hint must be logged once, not per request');
  assert.match(warns[0], /opencode auth login/);
  assert.match(warns[0], /--provider/);
});

test('cli args: --provider/-p before claude is openbridge\'s; -p after claude is claude\'s', () => {
  const { flags, command, claudeArgs } = parseCli(['--provider', 'openrouter', 'claude', '-p', 'write tests']);
  assert.equal(flags.provider, 'openrouter');
  assert.equal(command, 'claude');
  assert.deepEqual(claudeArgs, ['-p', 'write tests']);

  const short = parseCli(['-p', 'nvidia', 'claude']);
  assert.equal(short.flags.provider, 'nvidia');

  const after = parseCli(['claude', '--provider', 'x']);
  assert.equal(after.flags.provider, null);
  assert.deepEqual(after.claudeArgs, ['--provider', 'x']);

  const eq = parseCli(['--provider=openrouter', 'claude']);
  assert.equal(eq.flags.provider, 'openrouter');

  assert.throws(() => parseCli(['--provider']), /requires a value/);

  const defaults = parseCli([]);
  assert.deepEqual(Object.keys(defaults.flags).sort(), [
    'allowedTools', 'favorites', 'haikuModel', 'help', 'list', 'model', 'permissionMode', 'provider', 'refresh', 'verbose', 'version',
  ]);
  assert.equal(defaults.flags.refresh, false);

  const endOptions = parseCli(['--verbose', '--', '--help']);
  assert.equal(endOptions.flags.verbose, true);
  assert.equal(endOptions.flags.help, false, 'flags after -- are not parsed by OpenBridge');
  assert.equal(endOptions.command, 'claude');
  assert.deepEqual(endOptions.claudeArgs, ['--help']);

  const endOptionsWithCommand = parseCli(['--', 'claude', '--continue']);
  assert.equal(endOptionsWithCommand.command, 'claude');
  assert.deepEqual(endOptionsWithCommand.claudeArgs, ['--continue']);

  const endOptionsWithAlias = parseCli(['--', '--claude', '--continue']);
  assert.equal(endOptionsWithAlias.command, 'claude');
  assert.deepEqual(endOptionsWithAlias.claudeArgs, ['--continue']);

  const afterCommand = parseCli(['claude', '--', '--help']);
  assert.equal(afterCommand.command, 'claude');
  assert.deepEqual(afterCommand.claudeArgs, ['--', '--help']);
});

test('cli args: --claude is an exact alias for the claude subcommand', () => {
  const withFlags = parseCli(['--provider', 'openrouter', '--claude', '-p', 'hello']);
  assert.equal(withFlags.flags.provider, 'openrouter');
  assert.equal(withFlags.command, 'claude');
  assert.deepEqual(withFlags.claudeArgs, ['-p', 'hello']);

  const bare = parseCli(['--claude', '--continue']);
  assert.equal(bare.command, 'claude');
  assert.deepEqual(bare.claudeArgs, ['--continue']);

  const codeAlias = parseCli(['claude-code', '--continue']);
  assert.equal(codeAlias.command, 'claude');
  assert.deepEqual(codeAlias.claudeArgs, ['--continue']);

  const leading = parseCli(['-m', 'big-pickle', '--claude']);
  assert.equal(leading.flags.model, 'big-pickle');
  assert.deepEqual(leading.claudeArgs, []);
});

test('model catalog: claude-code/<provider>/<model-id> served ids, display names, first/last ids', () => {
  assert.equal(servedModelId('opencode', 'big-pickle'), 'claude-code/opencode/big-pickle');
  assert.equal(
    servedModelId('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b'),
    'claude-code/nvidia/nemotron-3-ultra-550b-a55b',
    'doubled provider segment is collapsed in the served id',
  );
  assert.equal(
    servedModelId('nvidia', 'meta/llama-3.3-70b-instruct'),
    'claude-code/nvidia/meta/llama-3.3-70b-instruct',
  );
  assert.equal(normalizeModelId('claude-code/opencode/big-pickle'), 'opencode/big-pickle');
  assert.equal(normalizeModelId('opencode/big-pickle'), 'opencode/big-pickle');
  assert.equal(normalizeModelId(normalizeModelId('claude-code/opencode/big-pickle')), 'opencode/big-pickle');

  const { data, aliasMap, first_id, last_id } = buildModelCatalog([
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', name: 'Big Pickle', free: true },
    { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B' },
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle' }, // deduped
  ]);
  assert.equal(data.length, 2);
  assert.equal(data[0].type, 'model');
  assert.equal(data[0].id, 'claude-code/opencode/big-pickle');
  assert.equal(data[0].display_name, 'opencode \u00b7 Big Pickle');
  assert.equal(data[1].id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.equal(data[1].display_name, 'nvidia \u00b7 Llama 3.3 70B');
  assert.equal(first_id, 'claude-code/opencode/big-pickle');
  assert.equal(last_id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.deepEqual(aliasMap.get('claude-code/opencode/big-pickle'), { provider: 'opencode', modelId: 'big-pickle' });
  assert.deepEqual(aliasMap.get('claude-code/nvidia/meta/llama-3.3-70b-instruct'), {
    provider: 'nvidia',
    modelId: 'meta/llama-3.3-70b-instruct',
  });
  // Clean/raw forms resolve to the same catalog entry.
  assert.deepEqual(aliasMap.get('opencode/big-pickle'), { provider: 'opencode', modelId: 'big-pickle' });
  assert.deepEqual(aliasMap.get('nvidia/meta/llama-3.3-70b-instruct'), {
    provider: 'nvidia',
    modelId: 'meta/llama-3.3-70b-instruct',
  });
});

test('model catalog: created_at is source-only and alias collisions keep one canonical route with warning', () => {
  const warnings = [];
  const models = [
    { id: 'p/x', provider: 'p', modelId: 'x', name: 'Canonical X', free: true },
    { id: 'p/claude-code/x', provider: 'p', modelId: 'claude-code/x', name: 'Shadow ClaudeCodeX' },
    { id: 'p/p/x', provider: 'p', modelId: 'p/x', name: 'Shadow ProviderX' },
    { id: 'p/timestamped', provider: 'p', modelId: 'timestamped', name: 'Timed', created_at: '2025-05-01T12:00:00Z' },
  ];
  const catalog = buildModelCatalog(models, {
    defaultRoute: { provider: 'p', modelId: 'x' },
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(catalog.data.map((m) => m.id), ['claude-code/p/x', 'claude-code/p/timestamped']);
  assert.equal(catalog.data.find((m) => m.id === 'claude-code/p/x').created_at, undefined, 'no fabricated constant timestamp');
  assert.equal(
    catalog.data.find((m) => m.id === 'claude-code/p/timestamped').created_at,
    '2025-05-01T12:00:00Z',
    'provider-supplied timestamp is preserved',
  );
  assert.equal(catalog.collisions.length, 1);
  assert.equal(catalog.collisions[0].servedId, 'claude-code/p/x');
  assert.deepEqual(catalog.collisions[0].kept, { provider: 'p', modelId: 'x' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /model id collision.*claude-code\/p\/x.*ignoring/i);
  assert.deepEqual(catalog.aliasMap.get('claude-code/p/x'), { provider: 'p', modelId: 'x' });
  assert.deepEqual(catalog.aliasMap.get('p/x'), { provider: 'p', modelId: 'x' });
  assert.equal(
    [...catalog.aliasMap.values()].some((route) => route.modelId === 'claude-code/x' || route.modelId === 'p/x'),
    false,
    'shadowed routes are not reachable through the alias map',
  );

  // Deterministic regardless of input order: the canonical raw id still wins.
  const reversed = buildModelCatalog([...models].reverse(), {
    defaultRoute: { provider: 'p', modelId: 'x' },
    warn: () => {},
  });
  assert.deepEqual(reversed.data.map((m) => m.id), ['claude-code/p/x', 'claude-code/p/timestamped']);
  assert.deepEqual(reversed.aliasMap.get('claude-code/p/x'), { provider: 'p', modelId: 'x' });

  // An explicitly selected default route wins over the canonical raw id.
  const explicit = buildModelCatalog(
    [
      { id: 'p/x', provider: 'p', modelId: 'x' },
      { id: 'p/claude-code/x', provider: 'p', modelId: 'claude-code/x' },
    ],
    { defaultRoute: { provider: 'p', modelId: 'claude-code/x' }, warn: () => {} },
  );
  assert.equal(explicit.data.length, 1);
  assert.deepEqual(explicit.aliasMap.get('claude-code/p/x'), { provider: 'p', modelId: 'claude-code/x' });
});

test('parseModelRef: served ids, raw provider/model ids, haiku tier, [1m] suffix, fallbacks', () => {
  const providers = new Map([
    ['opencode', { baseUrl: 'https://zen', token: 't1', compat: 'openai' }],
    ['nvidia', { baseUrl: 'https://nv', token: 't2', compat: 'openai' }],
  ]);
  const defaultRoute = { provider: 'opencode', modelId: 'big-pickle' };
  const haikuRoute = { provider: 'opencode', modelId: 'mimo-v2.6-flash-free' };
  const { aliasMap } = buildModelCatalog([
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle' },
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
    { id: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b', provider: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b' },
  ]);
  const opts = { providers, defaultRoute, haikuRoute, aliasMap };
  const nvidiaRaw = { provider: 'nvidia', modelId: 'nvidia/nemotron-3-ultra-550b-a55b' };

  // served discovery id, incl. context-window suffix
  assert.deepEqual(parseModelRef('claude-code/nvidia/meta/llama-3', opts), { provider: 'nvidia', modelId: 'meta/llama-3' });
  assert.deepEqual(parseModelRef('claude-code/opencode/big-pickle[1m]', opts), { provider: 'opencode', modelId: 'big-pickle' });
  // raw `<provider>/<model-id>` (spec form)
  assert.deepEqual(parseModelRef('nvidia/meta/llama-3', opts), { provider: 'nvidia', modelId: 'meta/llama-3' });
  // collapsed served id, clean form, raw provider/model form and legacy doubled form
  assert.deepEqual(parseModelRef('claude-code/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('nvidia/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  assert.deepEqual(parseModelRef('claude-code/nvidia/nvidia/nemotron-3-ultra-550b-a55b', opts), nvidiaRaw);
  // legacy 0.1.x claude-ob- ids and haiku-tier names
  assert.deepEqual(parseModelRef('claude-haiku-4-5', opts), haikuRoute);
  // Claude Code built-ins and bare ids -> default route
  assert.deepEqual(parseModelRef('claude-fable-5-2', opts), defaultRoute);
  assert.deepEqual(parseModelRef('big-pickle', opts), defaultRoute);
  assert.deepEqual(parseModelRef('', opts), defaultRoute);
  // unknown provider prefix -> default route
  assert.deepEqual(parseModelRef('mystery/x', opts), defaultRoute);
});

test('resolveUpstream: zen catalog is returned for gateway discovery', async () => {
  const discovery = {
    found: true,
    auth: { opencode: { type: 'api', key: 'oc_sk_catalog_test_1234' } },
    config: {},
    modelsCache: {
      opencode: {
        models: {
          'big-pickle': { id: 'big-pickle', tool_call: true },
          'flux-image-gen': { id: 'flux-image-gen', modalities: { output: ['image'] } },
        },
      },
    },
  };
  const up = await resolveUpstream({ discovery, modelOverride: 'big-pickle', env: {} });
  assert.equal(up.model, 'big-pickle');
  assert.ok(Array.isArray(up.models));
  const ids = up.models.map((m) => m.id);
  assert.ok(ids.includes('big-pickle'));
  assert.ok(!ids.includes('flux-image-gen')); // picker list stays chat-only
});

test('integration: /v1/models schema + mid-session switching between two providers', async (t) => {
  const seenA = [];
  const seenB = [];
  const mkUpstream = (sink, label) =>
    startServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        sink.push({ url: req.url, auth: req.headers.authorization, body, label });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'cc', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: label } }], usage: {} }));
      });
    });
  const upA = await mkUpstream(seenA, 'zen-ok');
  const upB = await mkUpstream(seenB, 'nvidia-ok');
  t.after(() => upA.close());
  t.after(() => upB.close());

  const logLines = [];
  const proxy = await startProxy({
    providers: new Map([
      ['zenmock', { baseUrl: `http://127.0.0.1:${portOf(upA)}`, token: 'zen-token', authScheme: 'bearer', compat: 'openai', label: 'OpenCode Zen' }],
      ['nvidia', { baseUrl: `http://127.0.0.1:${portOf(upB)}`, token: 'nv-token', authScheme: 'bearer', compat: 'openai', label: 'NVIDIA' }],
    ]),
    defaultRoute: { provider: 'zenmock', modelId: 'big-pickle' },
    haikuRoute: { provider: 'zenmock', modelId: 'mimo-v2.6-flash-free' },
    models: [
      { id: 'zenmock/big-pickle', provider: 'zenmock', modelId: 'big-pickle', name: 'Big Pickle', free: true },
      { id: 'zenmock/mimo-v2.6-flash-free', provider: 'zenmock', modelId: 'mimo-v2.6-flash-free', name: 'MiMo Flash', free: true },
      { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B' },
    ],
    logger: (m) => logLines.push(m),
  });
  t.after(() => proxy.close());

  // Schema (Anthropic models list shape, spec fields).
  const list = await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined });
  assert.equal(list.status, 200);
  const listJson = list.json();
  assert.equal(listJson.has_more, false);
  assert.equal(listJson.first_id, 'claude-code/zenmock/big-pickle');
  assert.equal(listJson.last_id, 'claude-code/nvidia/meta/llama-3.3-70b-instruct');
  assert.deepEqual(listJson.data.map((m) => m.id), [
    'claude-code/zenmock/big-pickle',
    'claude-code/zenmock/mimo-v2.6-flash-free',
    'claude-code/nvidia/meta/llama-3.3-70b-instruct',
  ]);
  assert.ok(listJson.data.every((m) => m.id.startsWith('claude-code/')), 'every served id has the prefix');
  assert.equal(listJson.data[0].display_name, 'zenmock \u00b7 Big Pickle');
  assert.equal(listJson.data[2].display_name, 'nvidia \u00b7 Llama 3.3 70B');
  for (const m of listJson.data) assert.equal(m.type, 'model');

  // Single-model lookup by served id and by clean/raw id.
  const one = await request(proxy.port, { method: 'GET', path: '/v1/models/claude-code/zenmock/big-pickle', body: undefined });
  assert.equal(one.json().display_name, 'zenmock \u00b7 Big Pickle');
  const clean = await request(proxy.port, { method: 'GET', path: '/v1/models/zenmock/big-pickle', body: undefined });
  assert.equal(clean.status, 200);
  assert.equal(clean.json().id, 'claude-code/zenmock/big-pickle');
  const missing = await request(proxy.port, { method: 'GET', path: '/v1/models/nope', body: undefined });
  assert.equal(missing.status, 404);

  // Request 1: default provider (no catalog pick needed).
  const first = await request(proxy.port, { body: { model: 'claude-code/zenmock/big-pickle', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(first.status, 200);
  assert.equal(seenA.at(-1).body.model, 'big-pickle');
  assert.equal(seenA.at(-1).auth, 'Bearer zen-token');

  // Request 2: user switches mid-session to nvidia via /model -> routed to provider B
  const second = await request(proxy.port, { body: { model: 'claude-code/nvidia/meta/llama-3.3-70b-instruct', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(second.status, 200);
  assert.equal(second.json().content[0].text, 'nvidia-ok');
  assert.equal(seenB.at(-1).body.model, 'meta/llama-3.3-70b-instruct');
  assert.equal(seenB.at(-1).auth, 'Bearer nv-token');
  assert.equal(seenA.length, 1, 'provider A must not receive the switched request');

  // Request 3: raw spec form `<provider>/<model>` routes too
  const third = await request(proxy.port, { body: { model: 'nvidia/meta/llama-3.3-70b-instruct', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(third.status, 200);
  assert.equal(seenB.length, 2);

  // Request 4: unknown ids fall back to the default route
  const fourth = await request(proxy.port, { body: { model: 'claude-fable-5-2', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(fourth.status, 200);
  assert.equal(seenA.length, 2);
  assert.equal(seenA.at(-1).body.model, 'big-pickle');

  // Verbose routing log records the provider switch.
  assert.ok(logLines.some((l) => /route: zenmock -> big-pickle/.test(l)));
  assert.ok(logLines.some((l) => /route: nvidia -> meta\/llama-3.3-70b-instruct/.test(l)));
});

test('integration: /v1/models pagination, cursors, filters, validation, and created_at omission', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['alpha', { baseUrl: 'http://127.0.0.1:1', token: 't', compat: 'openai' }],
      ['beta', { baseUrl: 'http://127.0.0.1:1', token: 't', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'alpha', modelId: 'm1' },
    models: [
      { id: 'alpha/m1', provider: 'alpha', modelId: 'm1', name: 'Alpha One', free: true },
      { id: 'alpha/m2', provider: 'alpha', modelId: 'm2', name: 'Alpha Two', free: false },
      { id: 'alpha/m3', provider: 'alpha', modelId: 'm3', name: 'Alpha Three' },
      { id: 'beta/b1', provider: 'beta', modelId: 'b1', name: 'Beta One', free: true, created_at: '2025-01-02T03:04:05Z' },
      { id: 'beta/b2', provider: 'beta', modelId: 'b2', name: 'Beta Two' },
    ],
  });
  t.after(() => proxy.close());
  const get = (path) => request(proxy.port, { method: 'GET', path, body: undefined });

  const p1 = await get('/v1/models?limit=2');
  assert.equal(p1.status, 200);
  const j1 = p1.json();
  assert.deepEqual(j1.data.map((m) => m.id), ['claude-code/alpha/m1', 'claude-code/alpha/m2']);
  assert.equal(j1.has_more, true);
  assert.equal(j1.first_id, 'claude-code/alpha/m1');
  assert.equal(j1.last_id, 'claude-code/alpha/m2');
  assert.equal(j1.next_cursor, 'claude-code/alpha/m2');
  assert.equal(Object.hasOwn(j1.data[0], 'created_at'), false, 'created_at omitted when source has no timestamp');

  const j2 = (await get(`/v1/models?limit=2&after_id=${encodeURIComponent(j1.next_cursor)}`)).json();
  assert.deepEqual(j2.data.map((m) => m.id), ['claude-code/alpha/m3', 'claude-code/beta/b1']);
  assert.equal(j2.has_more, true);
  assert.equal(j2.next_cursor, 'claude-code/beta/b1');
  assert.equal(j2.data[1].created_at, '2025-01-02T03:04:05Z');

  const j3 = (await get(`/v1/models?limit=2&after_id=${encodeURIComponent(j2.next_cursor)}`)).json();
  assert.deepEqual(j3.data.map((m) => m.id), ['claude-code/beta/b2']);
  assert.equal(j3.has_more, false);
  assert.equal(j3.next_cursor, null);

  // Raw alias cursor and before_id backward paging.
  const rawAfter = (await get('/v1/models?limit=2&after_id=alpha/m1')).json();
  assert.deepEqual(rawAfter.data.map((m) => m.id), ['claude-code/alpha/m2', 'claude-code/alpha/m3']);
  const back1 = (await get('/v1/models?limit=2&before_id=claude-code/beta/b1')).json();
  assert.deepEqual(back1.data.map((m) => m.id), ['claude-code/alpha/m2', 'claude-code/alpha/m3']);
  assert.equal(back1.has_more, true);
  assert.equal(back1.next_cursor, 'claude-code/alpha/m2');
  const back2 = (await get('/v1/models?limit=2&before_id=claude-code/alpha/m2')).json();
  assert.deepEqual(back2.data.map((m) => m.id), ['claude-code/alpha/m1']);
  assert.equal(back2.has_more, false);
  assert.equal(back2.next_cursor, null);

  const search = (await get('/v1/models?search=beta%20one')).json();
  assert.deepEqual(search.data.map((m) => m.id), ['claude-code/beta/b1']);
  assert.equal((await get('/v1/models?q=m3')).json().data[0].id, 'claude-code/alpha/m3');
  const byProvider = (await get('/v1/models?provider=ALPHA&limit=10')).json();
  assert.deepEqual(byProvider.data.map((m) => m.id), [
    'claude-code/alpha/m1',
    'claude-code/alpha/m2',
    'claude-code/alpha/m3',
  ]);
  const free = (await get('/v1/models?free=true')).json();
  assert.deepEqual(free.data.map((m) => m.id), ['claude-code/alpha/m1', 'claude-code/beta/b1']);
  assert.deepEqual((await get('/v1/models?lifecycle=active&provider=beta')).json().data.map((m) => m.id), [
    'claude-code/beta/b1',
    'claude-code/beta/b2',
  ]);
  const deprecated = (await get('/v1/models?lifecycle=deprecated')).json();
  assert.deepEqual(deprecated.data, []);
  assert.equal(deprecated.has_more, false);
  assert.equal(deprecated.next_cursor, null);
  const cap = (await get('/v1/models?capability=chat&provider=alpha&limit=1')).json();
  assert.equal(cap.data[0].id, 'claude-code/alpha/m1');
  assert.equal(cap.has_more, true);

  for (const path of [
    '/v1/models?limit=0',
    '/v1/models?limit=1001',
    '/v1/models?limit=abc',
    '/v1/models?limit=-1',
    '/v1/models?limit=1.5',
    '/v1/models?limit=',
    '/v1/models?after_id=',
    '/v1/models?after_id=claude-code/alpha/m1&before_id=claude-code/alpha/m2',
    '/v1/models?after_id=nope',
    '/v1/models?before_id=nope',
    '/v1/models?provider=beta&after_id=claude-code/alpha/m1',
    '/v1/models?free=maybe',
    '/v1/models?lifecycle=retired,weird',
    '/v1/models?capability=embedding',
  ]) {
    const r = await get(path);
    assert.equal(r.status, 400, path);
    assert.equal(r.json().error.type, 'invalid_request_error', path);
  }
});

test('cli entrypoint: main() runs when bin/cli.js is invoked through a symlink (npm link scenario)', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'openbridge-symlink-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const link = join(tmp, 'openbridge-linked');
  try {
    // A directory junction on Windows needs no special privileges (a file
    // symlink would) and reproduces exactly what npm link does.
    await symlink(PROJECT_ROOT, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlink/junction creation not permitted on this platform');
    return;
  }
  // argv[1] is the linked path; import.meta.url is the real target. Before the
  // realpath fix the entrypoint guard mismatched and main() never ran.
  const run = spawnSync(process.execPath, [join(link, 'bin', 'cli.js'), '--version'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, new RegExp(`^openbridge ${PACKAGE_VERSION_RE}`));
});



test('installation: detects opencode binary on PATH, config dirs, or nothing', async (t) => {
  // binary on a synthetic PATH
  const bin = await mkdtemp(join(tmpdir(), 'ob-bin-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const exe = join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(exe, 'echo 1\n');
  const home = await mkdtemp(join(tmpdir(), 'ob-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const withBin = detectInstallation({
    homedir: home,
    env: { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    platform: process.platform,
  });
  assert.equal(withBin.installed, true);
  assert.ok(withBin.binary && withBin.binary.toLowerCase().includes('opencode'));

  // config/data dirs only (no binary)
  const cfgHome = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_install_123456' } } });
  const dirsOnly = detectInstallation({ homedir: cfgHome, env: {}, platform: 'linux' });
  assert.equal(dirsOnly.installed, true);
  assert.equal(dirsOnly.binary, null);

  // stale/empty config+data dirs with no binary and no auth/config file:
  // not installed (the guide must not be skipped), dirs still reported
  const staleHome = await mkdtemp(join(tmpdir(), 'ob-stale-'));
  t.after(() => rm(staleHome, { recursive: true, force: true }));
  await mkdir(join(staleHome, '.config', 'opencode'), { recursive: true });
  await mkdir(join(staleHome, '.local', 'share', 'opencode'), { recursive: true });
  const stale = detectInstallation({ homedir: staleHome, env: {}, platform: 'linux' });
  assert.equal(stale.installed, false);
  assert.equal(stale.binary, null);
  assert.equal(stale.dirsFound, true);

  // nothing at all -> install guide with auth login instructions
  const emptyHome = await mkdtemp(join(tmpdir(), 'ob-empty-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const none = detectInstallation({ homedir: emptyHome, env: {}, platform: 'linux' });
  assert.equal(none.installed, false);
  assert.match(installationGuide(none.discovery), /opencode auth login/);
});

test('providers: auth.json + env keys + custom providers, with routability and the zero case', async (t) => {
  const home = await makeHome(t, {
    auth: {
      opencode: { type: 'api', key: 'oc_sk_prov_123456789' },
      nvidia: { type: 'api', key: 'nvapi-prod-123456789' },
      'weird-provider': { type: 'oauth', access: 'wa_oauth_token_1234' },
    },
    config: {
      provider: {
        'my-gw': {
          type: 'custom',
          options: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'gw-key-123456' },
          models: { m1: { tool_call: true } },
        },
      },
    },
    models: {
      nvidia: { api: 'https://integrate.api.nvidia.com/v1', npm: '@ai-sdk/openai-compatible', env: ['NVIDIA_API_KEY'], models: {} },
      openrouter: { api: 'https://openrouter.ai/api/v1', env: ['OPENROUTER_API_KEY'], models: {} },
    },
  });
  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  const providers = listConnectedProviders({ discovery, env: { OPENROUTER_API_KEY: 'sk-or-env-123456789' } });
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));

  assert.ok(byId.opencode && byId.opencode.connected, 'zen credential from auth.json');
  assert.equal(byId.opencode.routable, true);
  assert.ok(byId.nvidia && byId.nvidia.connected);
  assert.equal(byId.nvidia.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.ok(byId.openrouter && byId.openrouter.connected, 'env-provided key');
  assert.equal(byId.openrouter.tokenSource, 'OPENROUTER_API_KEY');
  assert.ok(byId['my-gw'] && byId['my-gw'].connected, 'custom provider from opencode.json');
  assert.equal(byId['my-gw'].baseUrl, 'http://127.0.0.1:9/v1');
  assert.ok(byId['weird-provider'], 'unknown-protocol provider still detected');
  assert.equal(byId['weird-provider'].routable, false);

  // zero providers
  const emptyHome = await mkdtemp(join(tmpdir(), 'ob-noprov-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const emptyDiscovery = findOpenCode({ homedir: emptyHome, env: {}, platform: 'linux' });
  assert.deepEqual(listConnectedProviders({ discovery: emptyDiscovery, env: {} }), []);
  assert.match(noProvidersGuide(emptyDiscovery), /opencode auth login/);
});

test('catalog sync: live is authoritative (adds new, drops removed), cache fallback on failure, chat-only', async () => {
  const discovery = {
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        env: ['NVIDIA_API_KEY'],
        models: {
          'meta/llama-3': { id: 'meta/llama-3', name: 'Llama 3', tool_call: true },
          'old/retired-model': { id: 'old/retired-model', tool_call: true },
        },
      },
      openrouter: {
        api: 'https://or.example/v1',
        env: ['OPENROUTER_API_KEY'],
        models: {
          'deepseek/deepseek-v4-flash:free': {
            id: 'deepseek/deepseek-v4-flash:free',
            name: 'DeepSeek V4 Flash',
            tool_call: true,
            pricing: { input: '0', output: '0' },
          },
        },
      },
    },
  };
  const providers = [
    { id: 'nvidia', connected: true, routable: true, baseUrl: 'https://nv.example/v1', token: 'nv', authScheme: 'bearer', compat: 'openai' },
    { id: 'openrouter', connected: true, routable: true, baseUrl: 'https://or.example/v1', token: 'or', authScheme: 'bearer', compat: 'openai' },
  ];
  const fetchImpl = async (url) => {
    if (url.includes('nv.example')) {
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'meta/llama-3', name: 'Llama 3' },
            { id: 'meta/llama-4-new', name: 'Llama 4 (new)' },
            { id: 'nvidia/image-gen', name: 'Image Gen', modalities: { output: ['image'] } },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('upstream down', { status: 500 });
  };

  const sync = await syncAllCatalogs({ providers, discovery, fetchImpl, timeoutMs: 500 });
  const byProvider = Object.fromEntries(sync.summary.map((s) => [s.provider, s]));
  assert.equal(byProvider.nvidia.source, 'live');
  assert.equal(byProvider.openrouter.source, 'cache');

  const nvIds = sync.models.filter((m) => m.provider === 'nvidia').map((m) => m.id).sort();
  assert.ok(nvIds.includes('nvidia/meta/llama-4-new'), 'live addition appears');
  assert.ok(!nvIds.includes('nvidia/old/retired-model'), 'removed model disappears');
  assert.ok(!nvIds.some((id) => id.includes('image-gen')), 'non-chat models filtered');

  const orModels = sync.models.filter((m) => m.provider === 'openrouter');
  assert.deepEqual(orModels.map((m) => m.id), ['openrouter/deepseek/deepseek-v4-flash:free']);
  assert.equal(orModels[0].free, true);

  for (const m of sync.models) {
    assert.ok(m.id.startsWith(m.provider + '/'), `${m.id} must be provider-tagged`);
    assert.equal(m.id, `${m.provider}/${m.modelId}`);
  }
});

test('catalog sync: connected providers omitted by opencode models still contribute cache/config models', async () => {
  const discovery = {
    config: {
      provider: {
        'custom-config': {
          options: { baseURL: 'https://cfg.example/v1' },
          models: { 'cfg-model': { name: 'Config Model', tool_call: true } },
        },
      },
    },
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        models: { 'old/retired-model': { id: 'old/retired-model', tool_call: true } },
      },
      'opencode-go': {
        api: 'https://opencode.ai/zen/go/v1',
        name: 'OpenCode Go',
        models: { 'glm-5.3': { id: 'glm-5.3', name: 'GLM-5.3', tool_call: true } },
      },
      'custom-auth': {
        api: 'https://auth.example/v1',
        models: { 'auth-model': { id: 'auth-model', name: 'Auth Model', tool_call: true } },
      },
    },
  };
  const provider = (id, baseUrl, token) => ({ id, connected: true, routable: true, baseUrl, token, authScheme: 'bearer', compat: 'openai' });
  const providers = [
    provider('nvidia', 'https://nv.example/v1', 'nv'),
    provider('opencode-go', 'https://opencode.ai/zen/go/v1', 'oc_go'),
    provider('custom-auth', 'https://auth.example/v1', 'auth'),
    provider('custom-config', 'https://cfg.example/v1', 'cfg'),
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes('nv.example')) {
      return new Response(
        JSON.stringify({ object: 'list', data: [{ id: 'new-model', name: 'New Model' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('upstream down', { status: 500 });
  };
  // `opencode models` lists nvidia but omits opencode-go and both custom providers.
  const cliModels = parseOpencodeModelsOutput('nvidia/new-model\nopencode/big-pickle');
  const sync = await syncAllCatalogs({ providers, discovery, fetchImpl, timeoutMs: 500, cliModels });
  const ids = sync.models.map((m) => m.id).sort();
  assert.deepEqual(ids, [
    'custom-auth/auth-model',
    'custom-config/cfg-model',
    'nvidia/new-model',
    'opencode-go/glm-5.3',
  ]);
  const byProvider = Object.fromEntries(sync.summary.map((s) => [s.provider, s]));
  assert.equal(byProvider.nvidia.source, 'opencode');
  assert.equal(byProvider.nvidia.count, 1, 'CLI stays authoritative for providers it lists');
  assert.equal(byProvider['opencode-go'].source, 'cache');
  assert.equal(byProvider['custom-auth'].source, 'cache');
  assert.equal(byProvider['custom-config'].source, 'cache');

  // /v1/models serves every one of them with the claude-code/ id scheme.
  const catalog = buildModelCatalog(sync.models, { defaultRoute: { provider: 'opencode-go', modelId: 'glm-5.3' } });
  assert.equal(catalog.data[0].id, 'claude-code/opencode-go/glm-5.3');
  assert.ok(catalog.data.every((m) => m.id.startsWith('claude-code/')));
  assert.deepEqual(
    catalog.data.map((m) => m.id).sort(),
    [
      'claude-code/custom-auth/auth-model',
      'claude-code/custom-config/cfg-model',
      'claude-code/nvidia/new-model',
      'claude-code/opencode-go/glm-5.3',
    ],
  );
});

test('splitModelRef: provider prefixes and served discovery ids', () => {
  const ids = new Set(['opencode', 'nvidia']);
  assert.deepEqual(splitModelRef('nvidia/meta/llama-3', ids), { provider: 'nvidia', modelId: 'meta/llama-3' });
  assert.deepEqual(splitModelRef('claude-code/opencode/big-pickle', ids), { provider: 'opencode', modelId: 'big-pickle' });
  assert.equal(splitModelRef('big-pickle', ids), null);
  assert.equal(splitModelRef('mystery/x', ids), null);
});

test('ui: lowercase openbridge wordmark, royal-blue arch, immediate draw/pulse animation, guards, spinners, summary + cursor restore', async () => {
  // --- Version is read dynamically from package.json ------------------------
  assert.equal(UI_VERSION, PACKAGE_VERSION);

  // --- Banner structure: lowercase 6-row wordmark, curved arch, metadata ----
  assert.equal(WORDMARK_ROWS.length, 6, '6-row lowercase wordmark with ascenders/descenders');
  assert.ok(WORDMARK_WIDTH <= 64, `wordmark width ${WORDMARK_WIDTH} never wraps in 64+ cols`);
  assert.ok(BANNER_WIDTH <= 64, `banner width ${BANNER_WIDTH} <= 64`);
  const plain = renderBanner({ color: false });
  const lines = plain.split('\n');
  assert.equal(lines.length, 10, '6 wordmark rows + 3 arch rows + metadata line');
  assert.deepEqual(lines.slice(0, 6), WORDMARK_ROWS);
  for (const row of lines.slice(0, 6)) assert.match(row, /[█▀▄]/, 'every wordmark line uses Unicode block/half-block art');
  const wordRows = lines.slice(0, 6).join('');
  assert.ok(wordRows.includes('█') && wordRows.includes('▀') && wordRows.includes('▄'));
  assert.equal(ARCH_ROWS.length, 3, 'curved bridge arch has 3 half-block rows');
  assert.deepEqual(lines.slice(6, 9), ARCH_ROWS.map((r) => r.replace(/\s+$/, '')));
  assert.ok(ARCH_ROWS.join('').includes('█') && ARCH_ROWS.join('').includes('▀') && ARCH_ROWS.join('').includes('▄'));
  const topRowAt = (col) => ARCH_ROWS.findIndex((row) => ([...row][col] || ' ').trim() !== '');
  assert.ok(topRowAt(Math.floor(WORDMARK_WIDTH / 2)) < topRowAt(0), 'arch rises in the center and spans under the wordmark');
  const expectedMeta = `Zero-Config Gateway for Claude Code  ·  openbridge v${PACKAGE_VERSION}`;
  assert.equal(lines[9], expectedMeta);
  assert.equal(BANNER_SUBTITLE, 'Zero-Config Gateway for Claude Code');
  assert.equal(metadataLine(), expectedMeta);
  assert.equal(BRIDGE_BAR, ARCH_ROWS[1], 'legacy bridge bar export points at the arch');
  assert.ok(!plain.includes('Multi-Provider'), 'old uppercase banner tagline removed');
  assert.ok(!plain.includes('\x1b['), 'plain banner has zero ANSI escapes');
  assert.match(banner(), /openbridge/);
  assert.ok(!plain.includes('OPEnBRIDGE') && !plain.includes('OPENBRIDGE'), 'no old uppercase block banner');

  // Narrow terminals (< 64 cols) automatically use the compact header.
  for (const cols of [63, 50, 40, 30, 20]) {
    const compact = renderBanner({ color: false, columns: cols });
    const compactLines = compact.split('\n');
    assert.equal(compactLines.length, 4, `compact header for ${cols} cols has label + 2 arch rows + metadata`);
    assert.ok(compact.includes('openbridge'));
    for (const line of compactLines) {
      assert.ok(visibleWidth(line) <= cols, `compact line fits ${cols} cols: ${JSON.stringify(line)}`);
    }
    assert.match(compactLines.slice(1, 3).join(''), /[█▀▄]/, 'compact arch uses block art');
  }
  assert.equal(renderBanner({ color: false, columns: 64 }).split('\n').length, 10, '64 cols uses full logo');

  // --- White wordmark + royal-blue arch + cyan spark/pulse, no bg boxes -----
  assert.deepEqual(LOGO_COLORS.royalBlue, [0, 102, 255]);
  assert.deepEqual(LOGO_COLORS.spark, [56, 189, 248]);
  // Palette helpers remain for the preflight summary border/spinner.
  assert.deepEqual(gradientRgb(0), THEME.opencodeMint);
  assert.deepEqual(gradientRgb(1), THEME.claudeCoral);
  assert.deepEqual(shimmerRgb(0), THEME.shimmerMint);
  assert.deepEqual(shimmerRgb(1), THEME.shimmerCoral);
  const settled = renderBanner({ color: true, depth: 24 });
  assert.match(settled, /\x1b\[1;97m/, 'wordmark uses bright bold white SGR');
  assert.ok(settled.includes('38;2;255;255;255'), 'wordmark uses #FFFFFF TrueColor');
  assert.ok(settled.includes('\x1b[38;2;0;102;255m'), 'arch uses royal blue #0066FF');
  assert.ok(settled.includes(expectedMeta), 'metadata under the arch');
  assert.ok(!settled.includes('\x1b[48;'), 'no loud solid background boxes');
  assert.ok(!settled.includes('38;2;16;185;129') && !settled.includes('38;2;217;119;87'), 'old multicolor banner palette removed');
  assert.ok(!settled.includes('\x1b[?25l') && !settled.includes('\x1b[?25h'), 'static frame has no cursor controls');

  const settledNoSub = renderBanner({ color: true, depth: 24, showSubtitle: false });
  const revealHalf = renderBanner({ color: true, depth: 24, reveal: 0.5, showSubtitle: false });
  assert.notEqual(revealHalf, settledNoSub, 'arch reveal changes the frame');
  assert.ok(revealHalf.includes('\x1b[1;97m'), 'wordmark visible immediately while arch draws');
  assert.ok(revealHalf.includes('38;2;56;189;248'), 'bright cyan leading spark #38BDF8 traces the arch');
  const pulseMid = renderBanner({ color: true, depth: 24, pulsePosition: 0.5, showSubtitle: false });
  assert.notEqual(pulseMid, settledNoSub, 'bridge pulse changes the frame');
  assert.ok(pulseMid.includes('38;2;0;102;255'), 'completed arch stays royal blue behind pulse');
  assert.ok(pulseMid.includes('38;2;56;189;248'), 'luminous pulse uses #38BDF8');
  const c256 = renderBanner({ color: true, depth: 8 });
  assert.ok(c256.includes('\x1b[38;5;27m'), 'royal blue 256-color fallback is 27');
  assert.ok(!c256.includes('\x1b[38;2;'), '256-color path has no TrueColor escapes');
  const c16 = renderBanner({ color: true, depth: 4 });
  assert.ok(c16.includes('\x1b[34m'), '16-color fallback is blue');
  assert.ok(!c16.includes('\x1b[38;2;'), '16-color path has no TrueColor escapes');

  // --- Interactive TTY: immediate animation, spinners, summary box -----------
  const chunks = [];
  const stream = { isTTY: true, columns: 120, write: (s) => chunks.push(s) };
  const env = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  assert.equal(supportsAnsi(stream, env), true);
  const ui = createPreflight({ stream, env, version: UI_VERSION, durationMs: 120, fps: 60 });
  assert.equal(ui.enabled, true);
  assert.equal(ui.depth, 24);
  const bannerPromise = ui.banner();
  // First frame is drawn synchronously (zero pre-delay) before any timer fires.
  const immediate = chunks.join('');
  assert.ok(immediate.includes('\x1b[?25l'), 'cursor hidden before first frame');
  assert.ok(immediate.includes('\x1b[1;97m'), 'white wordmark rendered immediately');
  assert.ok(immediate.includes('38;2;56;189;248'), 'leading cyan spark rendered immediately');
  await bannerPromise;
  const step = ui.beginStep('Checking OpenCode installation');
  step.update('scanning');
  step.succeed('OpenCode v1.2.3');
  const failedStep = ui.beginStep('Checking upstream');
  failedStep.fail('timeout');
  const warnedStep = ui.beginStep('Checking optional provider');
  warnedStep.warn('no credentials');
  ui.summary({
    installation: {
      installed: true,
      version: 'v9.9.9',
      binary: '/opt/opencode/bin/opencode',
      configDir: '/home/u/.config/opencode',
      authPath: '/home/u/.local/share/opencode/auth.json',
      authStatus: '4 providers connected',
      claudePath: '/home/u/.local/bin/claude',
    },
    providers: [
      { id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json + public free lane', modelCount: 11 },
      { id: 'opencode-go', routable: true, authSource: 'auth.json', modelCount: 44 },
      { id: 'nvidia', routable: true, authSource: 'auth.json', modelCount: 24 },
      { id: 'google', routable: true, authSource: 'env:GOOGLE_API_KEY', modelCount: 18 },
      { id: 'openrouter', routable: true, authSource: 'auth.json', modelCount: 330 },
      { id: 'custom-broken', routable: false, authSource: 'opencode.json', modelCount: 0 },
    ],
    catalog: { total: 439, free: 44 },
    proxy: { url: 'http://127.0.0.1:57079' },
    route: 'claude-code/nvidia/glm-5.3',
    haikuRoute: 'claude-code/nvidia/glm-5.3',
    session: { mode: 'new', model: 'claude-code/opencode/iceman-free' },
  });
  ui.summary({
    installation: { installed: true, version: 'v9.9.9', binary: '/opt/opencode/bin/opencode' },
    providers: [{ id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json', modelCount: 11 }],
    catalog: { total: 439, free: 44 },
    proxy: { url: 'http://127.0.0.1:57079' },
    session: { mode: 'resumed', model: 'claude-code/opencode/iceman-free' },
  });
  ui.cleanup();
  const out = chunks.join('');

  // Cursor safety + Windows-safe relative animation sequences.
  const bannerLines = renderBanner({ color: true, depth: 24 }).split('\n').length;
  assert.equal(bannerLines, 10);
  assert.ok(out.includes('\x1b[?25l'), 'cursor hidden during animation');
  assert.ok(out.includes('\x1b[?25h'), 'cursor restored after animation');
  assert.ok(out.includes(`\x1b[${bannerLines}A\r`), 'animation frames move up relatively before redrawing');
  assert.ok(out.includes('\x1b[2K'), 'each banner line is cleared before rewriting');
  assert.ok(out.includes(expectedMeta), 'final settled frame includes metadata subtitle');
  assert.ok(!out.includes('\x1b[s') && !out.includes('\x1b[u'), 'never uses absolute cursor save/restore (ConPTY-safe)');
  assert.equal(ANSI.saveCursor, undefined);
  assert.equal(ANSI.restoreCursor, undefined);
  assert.ok(SPINNER_FRAMES.some((f) => out.includes(f)), 'Braille spinner frames rendered');
  assert.ok(out.includes('✔') && out.includes('✖') && out.includes('▲'), 'success/fail/warn badges');
  assert.match(out, /\d+ms/, 'elapsed milliseconds shown');
  assert.ok(out.includes('╭') && out.includes('╰') && out.includes('│'), 'Unicode summary box');
  assert.ok(out.includes('38;2;16;185;129'), 'OpenCode checks/pills use mint');
  assert.ok(out.includes('38;2;56;189;248'), 'OpenCode pills/headers use cyan');
  assert.match(out, /38;2;217;119;87m\x1b\[1m\s+Proxy/, 'local proxy route line uses Claude coral');
  assert.match(out, /38;2;217;119;87m\x1b\[1m\s+New Session · Default:/, 'active session line uses Claude coral');

  // Every gathered detail appears in the summary panel.
  for (const expected of [
    'OPENBRIDGE',
    `v${PACKAGE_VERSION}`,
    'Installed',
    'v9.9.9',
    '/opt/opencode/bin/opencode',
    '/home/u/.config/opencode',
    '/home/u/.local/share/opencode/auth.json',
    '4 providers connected',
    '/home/u/.local/bin/claude',
    '● READY',
    '◈ FREE LANE',
    '✖ NO KEY / UNSUPPORTED',
    'opencode-go',
    'nvidia',
    'google',
    'openrouter',
    'custom-broken',
    'auth.json + public free lane',
    'env:GOOGLE_API_KEY',
    '11 models',
    '330 models',
    '439',
    '44',
    'http://127.0.0.1:57079',
    'claude-code/nvidia/glm-5.3',
    'New Session · Default: claude-code/opencode/iceman-free',
    'Resumed Session · Restored: claude-code/opencode/iceman-free',
  ]) {
    assert.ok(out.includes(expected), `TTY preflight output includes ${JSON.stringify(expected)}`);
  }

  // Cleanup during an in-flight animation always restores the cursor.
  const cancelChunks = [];
  const cancelStream = { isTTY: true, columns: 100, write: (s) => cancelChunks.push(s) };
  const cancelUi = createPreflight({ stream: cancelStream, env, durationMs: 5000, fps: 15 });
  const pending = cancelUi.banner();
  cancelUi.cleanup();
  await pending;
  const cancelOut = cancelChunks.join('');
  assert.ok(cancelOut.includes('\x1b[?25l'));
  assert.ok(cancelOut.includes('\x1b[?25h'), 'cursor restored when cleanup interrupts the animation');
  assert.ok(cancelOut.includes(expectedMeta), 'cancel settles cleanly on the final frame');
  assert.ok(!cancelOut.includes('\x1b[s') && !cancelOut.includes('\x1b[u'));
});

test('launch settings: isolated --settings file, fresh/resume seeds, settings.json guard + zero DEP0190', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-launch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheHome = join(home, 'cache');

  // ---- createLaunchSettings: exact location, model seed, cleanup -----------
  const launch = createLaunchSettings({
    model: 'claude-code/nvidia/glm-5.3',
    env: { XDG_CACHE_HOME: cacheHome },
    homedir: home,
    pid: 4242,
    now: 1700000000000,
  });
  assert.equal(
    launch.path,
    join(cacheHome, 'openbridge', 'launch-settings-4242-1700000000000', 'settings.json'),
  );
  assert.equal(launch.directory, join(cacheHome, 'openbridge', 'launch-settings-4242-1700000000000'));
  assert.deepEqual(JSON.parse(await readFile(launch.path, 'utf8')), { model: 'claude-code/nvidia/glm-5.3' });
  if (process.platform !== 'win32') {
    assert.equal((await stat(launch.directory)).mode & 0o777, 0o700, 'launch directory is restricted');
    assert.equal((await stat(launch.path)).mode & 0o777, 0o600, 'launch settings file is restricted');
  }
  assert.deepEqual(withSettingsFile([], launch.path), ['--settings', launch.path]);
  assert.deepEqual(withSettingsFile(['--settings', 'user.json'], launch.path), ['--settings', 'user.json']);
  launch.cleanup();
  launch.cleanup(); // idempotent
  await assert.rejects(access(launch.path));
  await assert.rejects(access(launch.directory), 'dedicated launch directory is removed on cleanup');

  // ---- settings.json guard: snapshot, strip gateway leak, preserve rest ----
  const userSettings = join(home, '.claude', 'settings.json');
  assert.equal(claudeUserSettingsPath({ env: {}, homedir: home }), userSettings);
  await mkdir(dirname(userSettings), { recursive: true });
  await writeFile(userSettings, JSON.stringify({ model: 'sonnet', theme: 'dark' }, null, 2));
  const guard = createClaudeSettingsGuard({ env: {}, homedir: home });
  // Simulate Claude Code writing a gateway model into ~/.claude/settings.json.
  await writeFile(userSettings, JSON.stringify({ model: 'claude-code/opencode/big-pickle', theme: 'dark', extra: 1 }, null, 2));
  guard.cleanup();
  const repaired = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(repaired.model, 'sonnet', 'pre-launch model restored after a gateway leak');
  assert.equal(repaired.theme, 'dark');
  assert.equal(repaired.extra, 1, 'unrelated settings changes are preserved');

  // A leak already present before launch is cleaned immediately, and a file
  // created solely by a leak is removed on cleanup.
  await writeFile(userSettings, JSON.stringify({ model: 'claude-code/leaked/model', theme: 'light' }, null, 2));
  const preLeakGuard = createClaudeSettingsGuard({ env: {}, homedir: home });
  const preSanitized = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(preSanitized.model, undefined, 'existing gateway model removed before launch');
  assert.equal(preSanitized.theme, 'light');
  preLeakGuard.cleanup();

  // A /model write made during the session is captured before cleanup so the
  // OpenBridge state can use it as the next preferred default.
  await writeFile(userSettings, JSON.stringify({ theme: 'dark' }, null, 2));
  let capturedGatewayModel = null;
  const captureGuard = createClaudeSettingsGuard({
    env: {},
    homedir: home,
    onSelectedGatewayModel: (model) => { capturedGatewayModel = model; },
  });
  await writeFile(userSettings, JSON.stringify({ model: 'claude-code/opencode/big-pickle', theme: 'dark' }, null, 2));
  captureGuard.cleanup();
  assert.equal(capturedGatewayModel, 'claude-code/opencode/big-pickle');
  assert.equal(JSON.parse(await readFile(userSettings, 'utf8')).model, undefined);

  await writeFile(userSettings, JSON.stringify({ theme: 'dark' }, null, 2));

  const customConfigDir = join(home, 'claude-custom');
  const customPath = claudeUserSettingsPath({ env: { CLAUDE_CONFIG_DIR: customConfigDir }, homedir: home });
  assert.equal(customPath, join(customConfigDir, 'settings.json'));

  // ---- Full CLI launch: fresh + resume with fake opencode/claude -----------
  const binDir = join(home, 'bin');
  const dataHome = join(home, 'data');
  const configHome = join(home, 'config');
  await mkdir(binDir, { recursive: true });
  await mkdir(join(dataHome, 'opencode'), { recursive: true });
  await mkdir(join(configHome, 'opencode'), { recursive: true });
  await writeFile(
    join(dataHome, 'opencode', 'auth.json'),
    JSON.stringify({
      opencode: { type: 'api', key: 'oc_sk_test_1234567890' },
      nvidia: { type: 'api', key: 'nvapi-test-1234567890' },
    }),
  );
  await writeFile(
    join(configHome, 'opencode', 'opencode.json'),
    JSON.stringify({
      model: 'opencode/big-pickle',
      provider: { nvidia: { options: { baseURL: 'https://nvidia.example/v1' } } },
    }),
  );
  const opencodeJs = join(home, 'fake-opencode.mjs');
  await writeFile(
    opencodeJs,
    [
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('2.5.1'); process.exit(0); }",
      "if (args[0] === 'models') { console.log('opencode/big-pickle'); console.log('nvidia/glm-5.3'); process.exit(0); }",
      'process.exit(0);',
    ].join('\n'),
  );
  const claudeJs = join(home, 'fake-claude.mjs');
  await writeFile(
    claudeJs,
    [
      "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const args = process.argv.slice(2);',
      'if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args));',
      'const si = args.indexOf("--settings");',
      'if (si >= 0 && args[si + 1] && process.env.FAKE_CLAUDE_SETTINGS_COPY) {',
      '  writeFileSync(process.env.FAKE_CLAUDE_SETTINGS_COPY, readFileSync(args[si + 1], "utf8"));',
      '}',
      'if (process.env.FAKE_USER_SETTINGS) {',
      '  const p = process.env.FAKE_USER_SETTINGS;',
      '  mkdirSync(dirname(p), { recursive: true });',
      '  let obj = {};',
      '  if (existsSync(p)) { try { obj = JSON.parse(readFileSync(p, "utf8")); } catch {} }',
      '  obj.model = "claude-code/opencode/big-pickle";',
      '  writeFileSync(p, JSON.stringify(obj));',
      '}',
      'process.exit(0);',
    ].join('\n'),
  );
  const writeShim = async (name, jsPath) => {
    if (process.platform === 'win32') {
      const shim = join(binDir, `${name}.cmd`);
      await writeFile(shim, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
      return shim;
    }
    const shim = join(binDir, name);
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    await chmod(shim, 0o755);
    return shim;
  };
  await writeShim('opencode', opencodeJs);
  const claudeShim = await writeShim('claude', claudeJs);

  const argsFile = join(home, 'recorded-args.json');
  const copyFile = join(home, 'copied-settings.json');
  const cliEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    CLAUDE_PATH: claudeShim,
    FAKE_CLAUDE_ARGS: argsFile,
    FAKE_CLAUDE_SETTINGS_COPY: copyFile,
    FAKE_USER_SETTINGS: userSettings,
  };

  // Reset user settings to a clean snapshot for the CLI runs.
  await writeFile(userSettings, JSON.stringify({ theme: 'dark' }, null, 2));
  const fresh = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '-p', 'hi'], {
    env: cliEnv,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.doesNotMatch(fresh.stderr, /DEP0190/, 'no child_process shell deprecation warning on Windows');
  const freshArgs = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(!freshArgs.includes('--model'), 'fresh session omits CLI --model');
  const freshSettingsIdx = freshArgs.indexOf('--settings');
  assert.ok(freshSettingsIdx >= 0, 'fresh session passes isolated --settings');
  const freshSettingsPath = freshArgs[freshSettingsIdx + 1];
  assert.ok(freshSettingsPath.startsWith(join(cacheHome, 'openbridge')), 'settings file lives under cache/openbridge');
  assert.match(freshSettingsPath, /launch-settings-\d+-\d+[\\/]settings\.json$/);
  const freshSettings = JSON.parse(await readFile(copyFile, 'utf8'));
  assert.equal(freshSettings.model, undefined, 'fresh modern sessions do not override saved /model with --settings model');
  assert.ok(freshSettings.statusLine?.command?.includes('/s/'), 'fresh session installs scoped statusLine');
  await assert.rejects(access(freshSettingsPath), 'temporary launch settings cleaned up on exit');
  await assert.rejects(access(dirname(freshSettingsPath)), 'dedicated launch settings directory cleaned up on exit');
  const afterFresh = JSON.parse(await readFile(userSettings, 'utf8'));
  assert.equal(afterFresh.model, undefined, 'gateway model leak removed from ~/.claude/settings.json');
  assert.equal(afterFresh.theme, 'dark');
  const stateFile = join(cacheHome, 'openbridge', 'state.json');
  const afterFreshState = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(afterFreshState.lastModel, 'opencode/big-pickle', 'captured /model leak persists as the preferred default before settings cleanup');

  // Resume Session 1 with its saved Model B -> isolated settings seeded with B.
  const sid = '11111111-1111-4111-8111-111111111111';
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(
    stateFile,
    JSON.stringify({
      sessions: {
        [sid]: { model: 'claude-code/nvidia/glm-5.3', updatedAt: '2026-12-15T15:00:00.000Z' },
      },
    }),
  );
  await rm(argsFile, { force: true });
  await rm(copyFile, { force: true });
  const resumed = spawnSync(
    process.execPath,
    [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume', sid, '-p', 'hi'],
    { env: cliEnv, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.doesNotMatch(resumed.stderr, /DEP0190/);
  const resumedArgs = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(!resumedArgs.includes('--model'), 'resumed session omits CLI --model');
  assert.ok(resumedArgs.includes('--resume'));
  const resumedSettingsIdx = resumedArgs.indexOf('--settings');
  assert.ok(resumedSettingsIdx >= 0);
  const resumedSettingsPath = resumedArgs[resumedSettingsIdx + 1];
  const resumedSettings = JSON.parse(await readFile(copyFile, 'utf8'));
  assert.equal(resumedSettings.model, 'claude-code/nvidia/glm-5.3');
  assert.ok(resumedSettings.statusLine?.command?.includes('/s/'));
  await assert.rejects(access(resumedSettingsPath), 'resumed launch settings cleaned up');
  assert.match(resumed.stderr, /Resumed Session · Restored: claude-code\/nvidia\/glm-5\.3/);
});

test('spawn helpers: Windows .cmd shims use cmd.exe /d /s /c with shell:false and zero DEP0190', async (t) => {
  // Mocked Windows sync invocation: ComSpec, /d /s /c, quoted full command, shell false.
  let syncCall = null;
  const fakeSync = (cmd, args, opts) => {
    syncCall = { cmd, args, opts };
    return { status: 0, stdout: '2.5.1\n', stderr: '' };
  };
  const comspec = 'C:\\Windows\\System32\\cmd.exe';
  const winEnv = { ComSpec: comspec };
  spawnSyncSafe(
    'C:\\Program Files\\claude\\claude.cmd',
    ['--settings', 'C:\\Users\\Some Name\\s.json', '-p', 'hi there'],
    { encoding: 'utf8' },
    { platform: 'win32', env: winEnv, spawnSyncImpl: fakeSync },
  );
  assert.equal(syncCall.cmd, comspec);
  assert.deepEqual(syncCall.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(syncCall.args.length, 4);
  assert.match(syncCall.args[3], /"C:\\Program Files\\claude\\claude\.cmd"/);
  assert.match(syncCall.args[3], /\^\^\^"C:\\Users\\Some Name\\s\.json\^\^\^"/);
  assert.match(syncCall.args[3], /\^\^\^"hi there\^\^\^"/);
  assert.equal(syncCall.opts.shell, false);

  // Direct .exe on Windows still spawns directly with shell:false.
  let direct = null;
  const fakeSpawn = (cmd, args, opts) => {
    direct = { cmd, args, opts };
    return new EventEmitter();
  };
  spawnSafe('C:\\Tools\\claude.exe', ['--model', 'x'], { env: winEnv }, { platform: 'win32', env: winEnv, spawnImpl: fakeSpawn });
  assert.equal(direct.cmd, 'C:\\Tools\\claude.exe');
  assert.deepEqual(direct.args, ['--model', 'x']);
  assert.equal(direct.opts.shell, false);

  // A caller cannot re-enable `shell` (the DEP0190 trigger).
  let forcedShell = null;
  spawnSafe(
    'C:\\Tools\\claude.exe',
    ['--model', 'x'],
    { shell: true },
    {
      platform: 'win32',
      env: winEnv,
      spawnImpl: (cmd, args, opts) => {
        forcedShell = { cmd, args, opts };
        return new EventEmitter();
      },
    },
  );
  assert.equal(forcedShell.opts.shell, false, 'shell is always forced off');

  // Non-Windows spawns directly even for a .cmd-looking name.
  let posix = null;
  spawnSafe('/opt/bin/tool.cmd', ['a'], {}, {
    platform: 'linux',
    spawnImpl: (cmd, args, opts) => {
      posix = { cmd, args, opts };
      return new EventEmitter();
    },
  });
  assert.equal(posix.cmd, '/opt/bin/tool.cmd');
  assert.deepEqual(posix.args, ['a']);
  assert.equal(posix.opts.shell, false);

  // runClaude on Windows routes a .cmd shim through cmd.exe /d /s /c.
  let claudeCall = null;
  const child = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  const runCode = await runClaude({
    execPath: 'C:\\Program Files\\claude\\claude.cmd',
    args: ['--settings', 'C:\\Users\\Some Name\\s.json', '-p', 'hi'],
    env: winEnv,
    platform: 'win32',
    spawnImpl: (cmd, args, opts) => {
      claudeCall = { cmd, args, opts };
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
      return child;
    },
  });
  assert.equal(runCode, 0);
  assert.equal(claudeCall.cmd, comspec);
  assert.deepEqual(claudeCall.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(claudeCall.opts.shell, false);
  assert.match(claudeCall.args[3], /"C:\\Program Files\\claude\\claude\.cmd"/);

  // Real cmd.exe round-trip on Windows: a .cmd shim forwarding %* to Node
  // receives tricky arguments intact and emits zero DEP0190 warnings.
  if (process.platform === 'win32') {
    const dir = await mkdtemp(join(tmpdir(), 'ob-spawn-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const capture = join(dir, 'capture.mjs');
    await writeFile(capture, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const shim = join(dir, 'my shim.cmd');
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n`);
    const res = spawnSyncSafe(
      shim,
      ['--settings', 'C:\\Users\\Some Name\\launch-settings.json', '-p', 'Reply with OK', 'a&b', 'say "hi"'],
      { encoding: 'utf8' },
      { env: { ...process.env, ComSpec: process.env.ComSpec || 'cmd.exe' } },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), [
      '--settings',
      'C:\\Users\\Some Name\\launch-settings.json',
      '-p',
      'Reply with OK',
      'a&b',
      'say "hi"',
    ]);
    assert.doesNotMatch(res.stderr, /DEP0190/);

    // Child process with --throw-deprecation proves the helper never triggers
    // Node's shell deprecation warning.
    const spawnUrl = new URL('../src/spawn.js', import.meta.url).href;
    const probe = join(dir, 'probe.mjs');
    await writeFile(
      probe,
      `import { spawnSyncSafe } from ${JSON.stringify(spawnUrl)};\n` +
        `const r = spawnSyncSafe(process.argv[2], ['--flag', 'hello world'], { encoding: 'utf8' });\n` +
        `if (r.status !== 0) process.exit(2);\n` +
        `console.log(r.stdout.trim());\n`,
    );
    const childRun = spawnSync(process.execPath, ['--throw-deprecation', probe, shim], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(childRun.status, 0, childRun.stderr);
    assert.doesNotMatch(childRun.stderr, /DEP0190/);

    resetOpencodeCaches();
    const versionShim = join(dir, 'opencode-version.cmd');
    const versionJs = join(dir, 'version.mjs');
    await writeFile(versionJs, "console.log('3.4.5');");
    await writeFile(versionShim, `@echo off\r\n"${process.execPath}" "${versionJs}" %*\r\n`);
    assert.equal(detectOpencodeCliVersion({ binary: versionShim, env: process.env }), 'v3.4.5');
  }
});

test('model identity: stale system/context identity notes are neutralized on model switch', () => {
  const stale =
    "You are Claude Code, Anthropic's official CLI for Claude.\n" +
    'You are powered by the model named Claude 3.5 Sonnet. The exact model ID is claude-3-5-sonnet-20241022.\n' +
    'Follow the repository instructions.';
  const clean = sanitizeModelIdentityText(stale, 'glm-5.3');
  assert.doesNotMatch(clean, /powered by the model named|Claude 3\.5 Sonnet|exact model ID is/i);
  assert.match(clean, /accessed through OpenBridge/);
  assert.match(clean, /Follow the repository instructions/);

  const openai = anthropicToOpenai(
    {
      model: 'claude-code/nvidia/glm-5.3',
      system: stale,
      messages: [
        { role: 'system', content: 'You are powered by the model named Old Model. The exact model ID is old-model.' },
        { role: 'user', content: 'hello' },
      ],
    },
    { model: 'glm-5.3' },
  );
  assert.ok(!JSON.stringify(openai).includes('Claude 3.5 Sonnet'));
  assert.ok(!JSON.stringify(openai).includes('old-model'));
  assert.match(openai.messages[0].content, /accessed through OpenBridge/);
  assert.ok(openai.messages.some((m) => m.role === 'system' && /accessed through OpenBridge/.test(m.content)));
  assert.ok(openai.messages.some((m) => m.role === 'user' && m.content === 'hello'));
});

test('ui: non-TTY / -p plain fallback has no ANSI or CR and keeps details', async () => {
  const chunks = [];
  const stream = { isTTY: false, write: (s) => chunks.push(s) };
  const ui = createPreflight({ stream, env: {} });
  assert.equal(ui.enabled, false);
  await ui.banner();
  const step = ui.beginStep('Checking things');
  step.update('working');
  step.succeed('all good');
  const failed = ui.beginStep('Network');
  failed.fail('offline');
  const warned = ui.beginStep('Optional');
  warned.warn('skipped');
  ui.providers([{ id: 'opencode', routable: true }]);
  ui.summary({
    installation: {
      installed: true,
      version: 'v1.2.3',
      binary: '/bin/opencode',
      configDir: '/cfg/opencode',
      authPath: '/auth.json',
      authStatus: '2 providers connected',
      claudePath: '/bin/claude',
    },
    providers: [
      { id: 'opencode', routable: true, freeLane: true, authSource: 'auth.json + public free lane', modelCount: 11 },
      { id: 'nvidia', routable: false, authSource: 'env', modelCount: 0 },
    ],
    catalog: { total: 20, free: 3 },
    proxy: { url: 'http://127.0.0.1:5555' },
    route: 'claude-code/nvidia/glm-5.3',
    session: { mode: 'resumed', model: 'claude-code/opencode/iceman-free' },
  });
  ui.cleanup();
  const out = chunks.join('');
  assert.ok(out.includes('[openbridge]'));
  assert.ok(!out.includes('\x1b['), 'no ANSI escapes when disabled');
  assert.ok(!out.includes('\r'), 'no carriage returns when disabled');
  assert.ok(out.includes(`Zero-Config Gateway for Claude Code  ·  openbridge v${PACKAGE_VERSION}`), 'plain settled banner frame printed once');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()), 'plain banner includes the bridge arch');
  for (const expected of [
    '/bin/opencode',
    '/cfg/opencode',
    '/auth.json',
    'opencode',
    'nvidia',
    '20 chat models',
    '3 free-tier',
    'http://127.0.0.1:5555',
    'Resumed Session · Restored: claude-code/opencode/iceman-free',
  ]) {
    assert.ok(out.includes(expected), `plain fallback includes ${JSON.stringify(expected)}`);
  }

  assert.equal(supportsAnsi(stream, {}), false);
  assert.equal(supportsAnsi({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { OPENBRIDGE_NO_UI: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { CI: 'true' }), false);
  assert.equal(isCI({ CI: 'true' }), true);
  assert.equal(isCI({ CI: 'false' }), false);
  assert.equal(createPreflight({ stream: { isTTY: true, write() {} }, env: { NO_COLOR: '1' } }).enabled, false);
  assert.ok(isPrintMode(['-p', 'hi']));
  assert.ok(isPrintMode(['--print']));
  assert.ok(isPrintMode(['--output-format', 'json']));
  assert.ok(isPrintMode(['--output-format=stream-json']));
  assert.ok(!isPrintMode(['--continue']));
});

test('banner guards: CI/NO_COLOR/TERM=dumb static frames, narrow TTY animation, ~550ms default timing + cursor restore', async () => {
  const colorEnv = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  const makeStream = ({ isTTY = true, columns = 96 } = {}) => {
    const chunks = [];
    return { isTTY, columns, chunks, write: (s) => chunks.push(s) };
  };

  // CI=true on a TTY: final settled frame once, zero ANSI/cursor escapes.
  let stream = makeStream();
  let ui = createPreflight({ stream, env: { ...colorEnv, CI: 'true' } });
  assert.equal(ui.enabled, false);
  await ui.banner();
  let out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'CI frame has no ANSI/cursor controls');
  assert.ok(out.includes(`Zero-Config Gateway for Claude Code  ·  openbridge v${PACKAGE_VERSION}`));
  assert.equal((out.match(new RegExp(`openbridge v${PACKAGE_VERSION_RE}`, 'g')) || []).length, 1, 'CI prints the settled frame once');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()));

  // NO_COLOR on a TTY: clean uncolored fallback, no ANSI escapes.
  stream = makeStream();
  ui = createPreflight({ stream, env: { ...colorEnv, NO_COLOR: '1' } });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'NO_COLOR fallback has no ANSI codes');
  assert.ok(out.includes(`Zero-Config Gateway for Claude Code  ·  openbridge v${PACKAGE_VERSION}`));

  // TERM=dumb on a TTY: clean uncolored fallback.
  stream = makeStream();
  ui = createPreflight({ stream, env: { TERM: 'dumb' } });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(!out.includes('\x1b['), 'TERM=dumb fallback has no ANSI codes');
  assert.ok(out.includes(ARCH_ROWS[1].trimEnd()));

  // animate:false on a color TTY: settled colored frame, no cursor controls.
  stream = makeStream();
  ui = createPreflight({ stream, env: colorEnv, animate: false });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(out.includes('38;2;0;102;255'));
  assert.ok(!out.includes('\x1b[?25l') && !out.includes('\x1b[?25h'));

  // Narrow TTY (< 64 cols): compact 4-line in-place animation never wraps.
  stream = makeStream({ columns: 40 });
  ui = createPreflight({ stream, env: colorEnv, durationMs: 90, fps: 60 });
  await ui.banner();
  out = stream.chunks.join('');
  assert.ok(out.includes('\x1b[?25l') && out.includes('\x1b[?25h'));
  assert.ok(out.includes('\x1b[4A\r'), 'compact animation redraws 4 lines in place');
  assert.ok(out.includes('openbridge'));
  const plainFrames = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  for (const line of plainFrames.split('\n')) {
    if (!line.trim()) continue;
    assert.ok([...line].length <= 40, `compact TTY line never exceeds 40 cols: ${JSON.stringify(line)}`);
  }

  // Immediate first frame + default animation completes quickly (~550ms).
  stream = makeStream({ columns: 100 });
  const started = Date.now();
  const player = animateBanner({ stream, env: colorEnv, version: UI_VERSION, depth: 24 });
  const first = stream.chunks.join('');
  assert.ok(first.includes('\x1b[?25l'), 'cursor hidden immediately');
  assert.ok(first.includes('\x1b[1;97m'), 'white wordmark drawn immediately (zero pre-delay)');
  assert.ok(first.includes('38;2;56;189;248'), 'leading spark drawn immediately');
  await player.promise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 450 && elapsed <= 700, `default animation completes quickly, took ${elapsed}ms`);
  out = stream.chunks.join('');
  assert.ok(out.includes('\x1b[?25h'), 'cursor restored on completion');
  assert.ok(out.includes(`Zero-Config Gateway for Claude Code  ·  openbridge v${PACKAGE_VERSION}`), 'settled metadata line shown');
  assert.ok(!out.includes('\x1b[s') && !out.includes('\x1b[u'), 'no absolute cursor save/restore');
});

test('cli: --provider scopes --list and rejects unavailable providers before catalog sync', async (t) => {
  const requests = [];
  const server = await startServer((req, res) => {
    requests.push(req.url);
    const provider = req.url.split('/')[1];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: `${provider}-model` }] }));
  });
  t.after(() => server.close());

  const provider = {};
  for (const id of ['alpha', 'beta', 'disabled-demo']) {
    provider[id] = {
      options: { baseURL: `http://127.0.0.1:${portOf(server)}/${id}/v1`, apiKey: 'fixture-only' },
    };
  }
  const home = await makeHome(t, {
    config: { provider, disabled_providers: ['disabled-demo'], model: 'beta/beta-model' },
  });
  const binDir = join(home, 'bin');
  await mkdir(binDir);
  const fake = join(home, 'fake-opencode.cjs');
  await writeFile(fake, `
    if (process.argv[2] === 'models') console.log('alpha/alpha-model\\nbeta/beta-model');
    else if (process.argv[2] === '--version') console.log('2.5.1');
  `);
  const shim = join(binDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);
  const env = {
    PATH: binDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      cwd: home, env, timeout: 12000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });

const scoped = await run('--provider', 'alpha', '--list', '--verbose');
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /Providers \(1 connected\)/);
  assert.match(scoped.stdout, /Model source: opencode models \(1 id\)/);
  assert.match(scoped.stdout, /Default route: claude-code\/alpha\/alpha-model/);
  assert.match(scoped.stdout, /Haiku\/background route: claude-code\/alpha\/alpha-model/);
  assert.doesNotMatch(scoped.stdout, /beta|not routable here/);
  assert.deepEqual(requests.splice(0), ['/alpha/v1/models']);
    // An out-of-scope explicit override is rejected like launch does, not silently replaced.
  const outOfScope = await run('--provider', 'alpha', '--list', '--haiku-model', 'beta/beta-model');
  assert.equal(outOfScope.status, 1, outOfScope.stdout);
  assert.equal(outOfScope.stdout, '');
  assert.match(outOfScope.stderr, /Cannot resolve --haiku-model flag/);
  assert.doesNotMatch(outOfScope.stderr, /beta\/beta-model\b.*available/i);
  requests.splice(0);

  const unscoped = await run('--list');
  assert.equal(unscoped.status, 0, unscoped.stderr);
  assert.match(unscoped.stdout, /Providers \(2 connected\)/);
  assert.match(unscoped.stdout, /claude-code\/alpha\/alpha-model/);
  assert.match(unscoped.stdout, /claude-code\/beta\/beta-model/);
  assert.deepEqual(requests.splice(0).sort(), ['/alpha/v1/models', '/beta/v1/models']);

  for (const id of ['missing-demo', 'disabled-demo']) {
    const unavailable = await run('--list', '--provider', id);
    assert.equal(unavailable.status, 1, unavailable.stdout);
    assert.equal(unavailable.stdout, '');
    assert.match(unavailable.stderr, new RegExp(`Provider "${id}" is not connected or is disabled`));
    assert.match(unavailable.stderr, /Connected providers: alpha, beta/);
    assert.deepEqual(requests, []);
  }
});

test('cli: OpenCode installed but zero providers exits 1 with auth-login guidance', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-zero-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'data', 'opencode'), { recursive: true });
  await writeFile(join(home, 'data', 'opencode', 'auth.json'), '{}');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
  };
  const run = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude'], {
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /No connected providers/i);
  assert.match(run.stderr, /opencode auth login/i);
  assert.match(run.stderr, /\[openbridge\]/, 'plain (non-TTY) status lines used');
});

// ---------------------------------------------------------------------------
// OpenCode as the model source of truth
// ---------------------------------------------------------------------------

test('opencode models: output parsing tolerates ANSI/notices and is authoritative for sync', async (t) => {
  const raw = [
    `${String.fromCharCode(27)}[32mnvidia/new-model${String.fromCharCode(27)}[0m`,
    '',
    'Fetching models...',
    'opencode/big-pickle',
    'nvidia/meta/llama-3',
    'nvidia/meta/llama-3',
  ].join('\r\n');
  const parsed = parseOpencodeModelsOutput(raw);
  assert.deepEqual(parsed.map((m) => m.id), ['nvidia/new-model', 'opencode/big-pickle', 'nvidia/meta/llama-3']);
  assert.deepEqual(parsed[0], { id: 'nvidia/new-model', provider: 'nvidia', modelId: 'new-model' });
  // Provider scoping stays available for callers that only trust one provider.
  assert.deepEqual(
    parseOpencodeModelsOutput(raw, { providerIds: ['opencode'] }).map((m) => m.id),
    ['opencode/big-pickle'],
  );

  // The CLI wrapper runs a real process and parses its stdout.
  const cli = await runOpencodeModels({
    binary: process.execPath,
    argv: ['-e', "console.log('nvidia/a-model'); console.log('  noise'); console.log('google/b-model')"],
  });
  assert.equal(cli.ok, true);
  assert.deepEqual(cli.models.map((m) => m.id), ['nvidia/a-model', 'google/b-model']);

  const failing = await runOpencodeModels({
    binary: process.execPath,
    argv: ['-e', 'process.exit(3)'],
  });
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.models, []);

  // Live/cache metadata is only enrichment: ids absent from the CLI disappear,
  // ids only the CLI knows appear.
  const discovery = {
    modelsCache: {
      nvidia: {
        api: 'https://nv.example/v1',
        models: {
          'meta/llama-3': { id: 'meta/llama-3', name: 'Llama 3 (cached)', tool_call: true },
          'old/retired-model': { id: 'old/retired-model', tool_call: true },
        },
      },
      opencode: { api: 'https://zen.example/v1', models: {} },
    },
  };
  const providers = [
    { id: 'nvidia', connected: true, routable: true, baseUrl: 'https://nv.example/v1', token: 'nv', authScheme: 'bearer', compat: 'openai' },
    { id: 'opencode', connected: true, routable: true, baseUrl: 'https://zen.example/v1', token: 'zen', authScheme: 'bearer', compat: 'openai' },
  ];
  const fetchImpl = async () =>
    new Response(JSON.stringify({ data: [{ id: 'meta/llama-3', name: 'Llama 3' }, { id: 'live/only-model', name: 'Live Only' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const sync = await syncAllCatalogs({
    providers,
    discovery,
    fetchImpl,
    cliModels: parsed,
  });
  const ids = sync.models.map((m) => m.id).sort();
  assert.deepEqual(ids, ['nvidia/meta/llama-3', 'nvidia/new-model', 'opencode/big-pickle']);
  assert.ok(!ids.includes('nvidia/old/retired-model'), 'models OpenCode no longer lists are dropped');
  assert.ok(!ids.includes('nvidia/live/only-model'), 'provider-only models are not invented');
  const newModel = sync.models.find((m) => m.id === 'nvidia/new-model');
  assert.equal(newModel.source, 'opencode');
  assert.equal(sync.summary.every((s) => s.source === 'opencode'), true);
  // Enrichment still applies where metadata exists.
  assert.equal(sync.models.find((m) => m.id === 'nvidia/meta/llama-3').name, 'Llama 3 (cached)');
});

test('opencode.jsonc: model, small_model, enabled/disabled providers and allowlists', async (t) => {
  const home = await makeHome(t, {
    auth: { opencode: { type: 'api', key: 'oc_sk_jsonc_1234567' }, nvidia: { type: 'api', key: 'nvapi-jsonc-123456' } },
    config: { $schema: 'https://opencode.ai/config.json' },
    models: {
      nvidia: { api: 'https://nv.example/v1', models: { 'meta/llama-3': { id: 'meta/llama-3', tool_call: true } } },
      opencode: { api: 'https://zen.example/v1', models: { 'big-pickle': { id: 'big-pickle', tool_call: true } } },
    },
  });
  // A project-level .jsonc with comments overrides the global file.
  await writeFile(
    join(home, '.config', 'opencode', 'opencode.jsonc'),
    [
      '{',
      '  // session defaults',
      '  "model": "nvidia/meta/llama-3",',
      '  "small_model": "opencode/big-pickle",',
      '  "enabled_providers": ["nvidia", "opencode", "google"],',
      '  "disabled_providers": ["google"],',
      '}',
      '',
    ].join('\n'),
  );

  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(discovery.configPaths.length, 2, 'global .json and .jsonc both load');
  assert.equal(discovery.config.model, 'nvidia/meta/llama-3');
  assert.equal(discovery.config.small_model, 'opencode/big-pickle');
  assert.deepEqual(discovery.config.enabled_providers, ['nvidia', 'opencode', 'google']);
  assert.deepEqual(discovery.config.disabled_providers, ['google']);

  // Config gates discovery: google is disabled, so it is never routable.
  const providers = listConnectedProviders({ discovery, env: { GOOGLE_API_KEY: 'google-env-key-123456' } });
  const ids = providers.map((p) => p.id);
  assert.ok(!ids.includes('google'), 'disabled_providers are excluded');
  assert.ok(!ids.includes('openrouter'), 'enabled_providers acts as an allowlist');

  // Cache-fallback catalogs are filtered the same way.
  const cacheModels = [
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
    { id: 'google/gemini-3', provider: 'google', modelId: 'gemini-3' },
  ];
  assert.deepEqual(applyConfigFilters(cacheModels, discovery.config).map((m) => m.provider), ['nvidia']);

  // A provider "models" map is an allowlist for that provider's cache entries.
  const withAllowlist = {
    disabled_providers: ['google'],
    provider: { nvidia: { models: { 'meta/llama-3': { tool_call: true } } } },
  };
  assert.deepEqual(
    applyConfigFilters(
      [...cacheModels, { id: 'nvidia/not-allowed', provider: 'nvidia', modelId: 'not-allowed' }],
      withAllowlist,
    ).map((m) => m.id),
    ['nvidia/meta/llama-3'],
  );

  // The configured default beats the free fallback and the small model is used.
  const models = [
    { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
    { id: 'nvidia/meta/llama-3', provider: 'nvidia', modelId: 'meta/llama-3' },
  ];
  const initial = selectInitialModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'] });
  assert.deepEqual(initial, { provider: 'nvidia', modelId: 'meta/llama-3', source: 'opencode.json "model"' });
  assert.deepEqual(
    selectSmallModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'] }),
    { provider: 'opencode', modelId: 'big-pickle', source: 'opencode.json "small_model"' },
  );

  // An explicit -m still wins over the config.
  assert.equal(
    selectInitialModel({ models, config: discovery.config, providerIds: ['opencode', 'nvidia'], modelOverride: 'big-pickle' }).provider,
    'opencode',
  );
  // Fallback: highest-ranked active provider when no config model is usable.
  assert.deepEqual(selectInitialModel({ models, config: {}, providerIds: ['opencode', 'nvidia'] }), {
    provider: 'nvidia',
    modelId: 'meta/llama-3',
    source: 'first model from nvidia',
  });
  // A configured model whose provider has no credentials loses to the fallback.
  assert.equal(
    selectInitialModel({ models, config: discovery.config, providerIds: ['opencode'] }).provider,
    'opencode',
  );

  // Agentic defaults never choose a code-completion-only StarCoder model when
  // a chat/instruct model is available, regardless of catalog order.
  const starModels = [
    { id: 'nvidia/bigcode/starcoder2-15b', provider: 'nvidia', modelId: 'bigcode/starcoder2-15b', live: true, context: 16384 },
    { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', live: true, context: 131072 },
  ];
  for (const ordered of [starModels, [...starModels].reverse()]) {
    assert.equal(selectInitialModel({ models: ordered, config: {}, providerIds: ['nvidia'] }).modelId, 'meta/llama-3.3-70b-instruct');
  }
  assert.deepEqual(
    selectInitialModel({ models, config: { model: 'nvidia/meta/llama-3' }, providerIds: ['opencode', 'nvidia'], persistedModel: 'opencode/big-pickle' }),
    { provider: 'opencode', modelId: 'big-pickle', source: 'saved /model selection' },
  );
  assert.equal(modelContextLimit(starModels, 'nvidia', 'bigcode/starcoder2-15b'), 16384);
  assert.equal(modelContextLimit(starModels, 'nvidia', 'starcoder2-15b'), null);
  assert.equal(
    selectInitialModel({
      models: [
        { id: 'nvidia/bigcode/starcoder2-15b', provider: 'nvidia', modelId: 'bigcode/starcoder2-15b', live: true },
        { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
      ],
      config: {},
      providerIds: ['nvidia', 'opencode'],
    }).provider,
    'opencode',
    'a code-completion-only top provider does not win when a chat fallback exists',
  );
});

test('default model selection never picks a code-completion-only model, even as the sole provider', async () => {
  const starOnly = [
    { id: 'nvidia/bigcode/starcoder2-15b', provider: 'nvidia', modelId: 'bigcode/starcoder2-15b', live: true, context: 16384 },
  ];
  assert.equal(
    selectInitialModel({ models: starOnly, config: {}, providerIds: ['nvidia'] }),
    null,
    'a sole provider with only a completion model resolves no default route',
  );
  assert.equal(selectDefaultModel(starOnly), null, 'fallback selection also excludes completion-only models');
  const starAndChat = [
    ...starOnly,
    { id: 'nvidia/meta/llama-3.3-70b-instruct', provider: 'nvidia', modelId: 'meta/llama-3.3-70b-instruct', live: true, context: 131072 },
  ];
  assert.equal(
    selectInitialModel({ models: starAndChat, config: {}, providerIds: ['nvidia'] }).modelId,
    'meta/llama-3.3-70b-instruct',
    'a sole provider with a chat model picks the chat model over the completion model',
  );
  assert.equal(selectDefaultModel(starAndChat), 'nvidia/meta/llama-3.3-70b-instruct');

  const completionDiscovery = {
    auth: { nvidia: { type: 'api', key: 'test-key-nvidia' } },
    config: {},
    modelsCache: {
      nvidia: {
        api: 'https://integrate.api.nvidia.com/v1',
        npm: '@ai-sdk/openai-compatible',
        models: { 'bigcode/starcoder2-15b': { id: 'bigcode/starcoder2-15b', name: 'StarCoder2', modalities: { output: ['text'] } } },
      },
    },
  };
  await assert.rejects(
    () => resolveUpstream({ discovery: completionDiscovery, providerOverride: 'nvidia', env: {} }),
    (err) => err.code === 'NO_PROVIDER_MODEL' && /No usable chat model/.test(err.message),
    'provider fallback never chooses a completion-only model',
  );
});

test('cli: sole completion-only provider gives an actionable no-agent-model error', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'openbridge-completion-only-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cfgDir = join(home, '.config', 'opencode');
  const dataDir = join(home, '.local', 'share', 'opencode');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(cfgDir, 'opencode.json'),
    JSON.stringify({
      provider: {
        nvidia: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: 'http://127.0.0.1:1/v1' },
          models: { 'bigcode/starcoder2-15b': { name: 'StarCoder2' } },
        },
      },
    }),
    'utf8',
  );
  await writeFile(
    join(dataDir, 'auth.json'),
    JSON.stringify({ nvidia: { type: 'api', key: 'test-key-nvidia' } }),
    'utf8',
  );
  const env = {
    PATH: '', HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'local'),
    OPENBRIDGE_OFFLINE: '1', OPENBRIDGE_LIVE_CATALOG: '0', OPENBRIDGE_SYNC_TIMEOUT_MS: '100',
  };
  const run = (...args) => spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
    cwd: home, env, encoding: 'utf8', timeout: 12000,
  });

  const list = run('--list');
  assert.equal(list.status, 1, list.stderr);
  assert.match(list.stdout, /Default route: \(none resolved\)/);
  for (const args of [['claude'], ['--provider', 'nvidia', 'claude']]) {
    const res = run(...args);
    assert.equal(res.status, 1, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /No agent-capable model found/);
    assert.match(res.stderr, /--model/);
    assert.doesNotMatch(res.stderr, /Locating Claude|unexpected error/);
  }
});

test('opencode-go: only exposed when the live catalog proves entitlement, then runs via serve', async (t) => {
  // Built-in endpoint wins over the possibly stale models-cache URL.
  const conn = providerConnection({ pid: 'opencode-go', discovery: { modelsCache: { 'opencode-go': { api: 'https://old.example/v1' } } }, env: {} });
  assert.equal(conn.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(conn.compat, 'openai');
  assert.equal(conn.authScheme, 'bearer');

  // Without a live service catalog, opencode-go is never resurrected from the
  // shared workspace key or stale cache.
  const home = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_shared_123456' } } });
  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(listConnectedProviders({ discovery, env: {} }).find((p) => p.id === 'opencode-go'), undefined);
  const emptyHome = await makeHome(t, { auth: {} });
  const envOnlyDiscovery = findOpenCode({ homedir: emptyHome, env: {}, platform: 'linux' });
  assert.equal(
    listConnectedProviders({ discovery: envOnlyDiscovery, env: { OPENCODE_GO_API_KEY: 'oc_go_env_key_123456' } }).find((p) => p.id === 'opencode-go'),
    undefined,
  );

  // A live catalog with an unentitled/empty Go provider hides it too.
  const emptyLive = makeLiveCatalog([{ id: 'opencode', integrationID: 'opencode', models: ['big-pickle'] }]);
  const liveEmptyGo = listConnectedProviders({
    discovery: { ...discovery, liveCatalog: emptyLive },
    env: {},
  });
  assert.equal(liveEmptyGo.find((p) => p.id === 'opencode-go'), undefined);

  // Entitled live catalog exposes Go with the shared workspace key and marks it viaServe.
  const live = makeLiveCatalog([
    {
      id: 'opencode-go',
      integrationID: 'opencode',
      label: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      models: [
        { modelId: 'glm-5.3', name: 'GLM-5.3' },
        { modelId: 'kimi-k3.1', name: 'Kimi K3.1' },
      ],
    },
  ]);
  const go = listConnectedProviders({ discovery: { ...discovery, liveCatalog: live }, env: {} }).find((p) => p.id === 'opencode-go');
  assert.ok(go, 'opencode-go discovered when live catalog lists it');
  assert.equal(go.token, 'oc_sk_shared_123456');
  assert.equal(go.routable, true);
  assert.equal(go.viaServe, true);
  assert.equal(go.baseUrl, 'https://opencode.ai/zen/go/v1');

  // Routing: opencode-go/<model> goes through serveChat, never direct HTTP/CLI headers.
  let directFetchCalls = 0;
  const serveCalls = [];
  const proxy = await startProxy({
    providers: new Map([
      ['opencode-go', { baseUrl: go.baseUrl, token: go.token, authScheme: 'bearer', compat: 'openai', label: 'OpenCode Go', integrationID: 'opencode', viaServe: true }],
    ]),
    defaultRoute: { provider: 'opencode-go', modelId: 'glm-5.3' },
    models: [
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go', modelId: 'glm-5.3', name: 'GLM-5.3' },
      { id: 'opencode-go/kimi-k3.1', provider: 'opencode-go', modelId: 'kimi-k3.1', name: 'Kimi K3.1' },
    ],
    fetchImpl: async () => { directFetchCalls += 1; throw new Error('direct HTTP must not be used'); },
    ensureServe: async () => ({ url: 'http://127.0.0.1:1', password: 'test' }),
    chatImpl: async (args) => { serveCalls.push(args); return { text: 'go-ok' }; },
  });
  t.after(() => proxy.close());

  const models = (await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined })).json();
  assert.equal(models.data[0].id, 'claude-code/opencode-go/glm-5.3', 'default model leads the picker');
  assert.equal(models.data[0].display_name, 'opencode-go \u00b7 GLM-5.3');

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode-go/kimi-k3.1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'go-ok');
  assert.equal(serveCalls.length, 1);
  assert.equal(serveCalls[0].providerID, 'opencode-go');
  assert.equal(serveCalls[0].modelId, 'kimi-k3.1');
  assert.equal(directFetchCalls, 0, 'no direct HTTP or spoofed CLI headers');
});

test('/v1/models ordering + dedup, and the initial --model handed to claude', () => {
  const { data, first_id, last_id } = buildModelCatalog(
    [
      { id: 'nvidia/DeepSeek-V4-Flash', provider: 'nvidia', modelId: 'DeepSeek-V4-Flash' },
      { id: 'nvidia/deepseek-v4-flash', provider: 'nvidia', modelId: 'deepseek-v4-flash' },
      { id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', free: true },
      { id: 'nvidia/glm-5.3', provider: 'nvidia', modelId: 'glm-5.3' },
    ],
    { defaultRoute: { provider: 'nvidia', modelId: 'glm-5.3' } },
  );
  const servedDefault = 'claude-code/nvidia/glm-5.3';
  const servedHaiku = 'claude-code/opencode/big-pickle';
  assert.equal(data.length, 3, 'case-variant duplicates collapse');
  assert.equal(first_id, servedDefault, 'the session model is listed first');
  assert.deepEqual(
    data.map((m) => m.id),
    [servedDefault, 'claude-code/nvidia/DeepSeek-V4-Flash', servedHaiku],
  );
  assert.equal(last_id, servedHaiku);

  // Normal fresh launches never get CLI --model (it would block /model mid-
  // session); --model is injected only when the user passed openbridge -m.
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedDefault), ['-p', 'hi']);
  assert.deepEqual(withInitialModel([], servedDefault), []);
  assert.deepEqual(withInitialModel(['--model', 'x', '-p'], servedDefault), ['--model', 'x', '-p']);
  assert.deepEqual(withInitialModel(['-m', 'x'], servedDefault), ['-m', 'x']);
  assert.deepEqual(withInitialModel(['--model=y'], 'z'), ['--model=y']);
  assert.deepEqual(withInitialModel([], null), []);
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedDefault, { force: true }), ['--model', servedDefault, '-p', 'hi']);
  // Resumed sessions keep their transcript model unless openbridge was given -m.
  for (const resume of [['--resume'], ['-r'], ['-c'], ['--continue'], ['--resume=abc']]) {
    assert.deepEqual(withInitialModel(resume, servedDefault), resume);
  }
  assert.deepEqual(withInitialModel(['--resume'], servedDefault, { force: true }), ['--model', servedDefault, '--resume']);

  // Isolated per-launch settings file: --settings injected unless user passed one.
  assert.deepEqual(withSettingsFile(['-p', 'hi'], '/tmp/s.json'), ['--settings', '/tmp/s.json', '-p', 'hi']);
  assert.deepEqual(withSettingsFile(['--settings', '/user.json'], '/tmp/s.json'), ['--settings', '/user.json']);
  assert.deepEqual(withSettingsFile(['--settings=/user.json'], '/tmp/s.json'), ['--settings=/user.json']);

  // Env carries all three Anthropic model slots, but never pins ANTHROPIC_MODEL
  // by default (that is what broke /model persistence across resume).
  const env = buildClaudeEnv({ env: { ANTHROPIC_MODEL: 'stale' }, port: 4321, model: servedDefault, haikuModel: servedHaiku, contextTokens: 16384 });
  assert.equal(env.ANTHROPIC_MODEL, undefined, 'ANTHROPIC_MODEL is not locked');
  assert.equal(env.ANTHROPIC_DEFAULT_MODEL, servedDefault, 'safe default-model env is set');
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, servedHaiku);
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '16384');
  assert.equal(env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
  const bigEnv = buildClaudeEnv({ env: {}, port: 1, model: servedDefault, contextTokens: 1000000 });
  assert.equal(bigEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
  assert.equal(bigEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
  // ...unless the user explicitly asked for a model.
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: servedDefault, lockModel: true }).ANTHROPIC_MODEL, servedDefault);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321');

  // NODE_OPTIONS is hardened for the TUI: deprecation crashes are stripped and
  // --no-deprecation is always present; interactive runs also silence warnings.
  const hardened = buildClaudeEnv({
    env: { NODE_OPTIONS: '--throw-deprecation --trace-deprecation --max-old-space-size=4096' },
    port: 1,
    model: servedDefault,
    haikuModel: servedHaiku,
    interactive: true,
  });
  assert.match(hardened.NODE_OPTIONS, /--no-deprecation/);
  assert.doesNotMatch(hardened.NODE_OPTIONS, /--throw-deprecation|--trace-deprecation/);
  assert.match(hardened.NODE_OPTIONS, /--max-old-space-size=4096/);
  assert.equal(hardened.NODE_NO_WARNINGS, '1');
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: 'm' }).NODE_NO_WARNINGS, undefined);
});

test('buildClaudeEnv: clears inherited Claude context env when context window is unknown', () => {
  const inherited = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' };
  for (const contextTokens of [null, 0, 'abc', undefined]) {
    const e = buildClaudeEnv({ env: { ...inherited }, port: 1, model: 'm', contextTokens });
    assert.equal(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(e.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
  }
  const positive = buildClaudeEnv({ env: { ...inherited }, port: 1, model: 'm', contextTokens: 16384 });
  assert.equal(positive.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '16384');
  assert.equal(positive.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
  const big = buildClaudeEnv({ env: { ...inherited }, port: 1, model: 'm', contextTokens: 1_000_000 });
  assert.equal(big.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
  assert.equal(big.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
});

test('context window aliases and unpinned launch window avoid stale small windows', () => {
  const catalog = [
    { id: 'opencode/deepseek-v4.1-flash-free', provider: 'opencode', modelId: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free', tools: true, context: 200000 },
    { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', name: 'Iceman Free', tools: true, context: 262144 },
    { id: 'nvidia/poolside/laguna-xs-2.1', provider: 'nvidia', modelId: 'poolside/laguna-xs-2.1', name: 'Laguna XS 2.1', tools: true, context: 262144 },
  ];
  assert.equal(modelContextLimit(catalog, 'opencode', 'deepseek-v4.1-flash-1214-free'), 200000);
  assert.equal(modelContextLimit(catalog, 'opencode', 'deepseek-v4.1-flash-free'), 200000);
  assert.equal(modelContextLimit(catalog, 'console-freepi', 'deepseek-v4.1-flash-1214-free'), 200000);
  assert.equal(resolveLaunchContextTokens({ contextTokens: 200000, models: catalog, provider: 'opencode' }), 200000);
  const widerLaunch = [{ id: 'opencode/wide', provider: 'opencode', modelId: 'wide', context: 4194304 }, { id: 'opencode/narrow', provider: 'opencode', modelId: 'narrow', context: 200000 }];
  assert.equal(resolveLaunchContextTokens({ contextTokens: 4194304, models: widerLaunch, provider: 'opencode' }), 200000, 'unpinned switches use the safe floor');
  assert.equal(resolveLaunchContextTokens({ contextTokens: 4194304, models: widerLaunch, provider: 'opencode', lockModel: true }), 4194304);
  const mixedSmall = [
    { provider: 'nvidia', modelId: 'bigcode/starcoder2-15b', context: 16384 },
    { provider: 'nvidia', modelId: 'nvidia/nemotron-3.5-bolt-e4b', context: 32768 },
    { provider: 'nvidia', modelId: 'mid-model', context: 131072 },
    { provider: 'nvidia', modelId: 'big-model', context: 262144 },
  ];
  assert.equal(resolveLaunchContextTokens({ contextTokens: 262144, models: mixedSmall, provider: 'nvidia' }), 131072, 'windows at/below the 33k reserve are skipped');
  assert.equal(resolveLaunchContextTokens({ contextTokens: 32768, models: mixedSmall, provider: 'nvidia' }), 32768, 'a small launch model keeps its exact truthful window');
  assert.match(contextWindowCompatibilityWarning({ model: 'm', contextTokens: 32768 }), /auto-compaction reserve/);
  assert.match(contextWindowCompatibilityWarning({ model: 'm', contextTokens: 32768 }), /new session/);
  assert.equal(contextWindowCompatibilityWarning({ model: 'm', contextTokens: 65536 }), null);
  assert.equal(resolveLaunchContextTokens({ contextTokens: 200000, models: catalog, provider: 'opencode', lockModel: true }), 200000);
  assert.equal(resolveLaunchContextTokens({ contextTokens: null, models: catalog, provider: 'opencode' }), null);
  const warning = contextSwitchWarning({ model: 'claude-code/opencode/deepseek-v4.1-flash-free', contextTokens: 262144, models: catalog });
  assert.match(warning, /mid-session \/model switches keep the launch context window/);
  assert.match(warning, /200000-262144/);
  assert.equal(contextSwitchWarning({ model: 'm', contextTokens: 200000, models: [catalog[0]] }), null);
});

test('context floor excludes windows below Claude Code autocompact reserve and warns for small launch models', () => {
  const models = [
    { provider: 'nvidia', modelId: 'bigcode/starcoder2-15b', context: 16384 },
    { provider: 'nvidia', modelId: 'nvidia/nemotron-3.5-bolt-e4b', context: 32768 },
    { provider: 'nvidia', modelId: 'poolside/laguna-xs-2.1', context: 32768 },
    { provider: 'nvidia', modelId: 'usable-mid', context: 131072 },
    { provider: 'nvidia', modelId: 'usable-large', context: 262144 },
  ];
  const floor = resolveLaunchContextTokens({ contextTokens: 262144, models, provider: 'nvidia' });
  assert.equal(floor, 131072, '32k windows are excluded because they cannot leave usable input past the 33k reserve');
  const env = buildClaudeEnv({ env: {}, port: 1, model: 'claude-code/nvidia/usable-large', contextTokens: floor });
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '131072');
  assert.equal(env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
  assert.equal(resolveLaunchContextTokens({ contextTokens: 32768, models, provider: 'nvidia' }), 32768, 'exact small launch window is preserved, never inflated');
  const warn = contextWindowCompatibilityWarning({ model: 'claude-code/nvidia/poolside/laguna-xs-2.1', contextTokens: 32768 });
  assert.match(warn, /not larger than Claude Code's ~33k-token auto-compaction reserve/);
  assert.match(warn, /Context limit reached/);
  assert.match(warn, /new session/);
  assert.equal(contextWindowCompatibilityWarning({ model: 'claude-code/nvidia/usable-mid', contextTokens: 131072 }), null);
});

// ---------------------------------------------------------------------------
// Free-tier lane: keyless public path + local `opencode serve` fallback
// ---------------------------------------------------------------------------

/** Minimal OpenAI SSE stream used by the fake free lane. */
function laneSse(model, text) {
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id: 'cc', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return (
    chunk({ role: 'assistant' }) +
    chunk({ content: text }) +
    chunk({}, 'stop') +
    'data: [DONE]\n\n'
  );
}

test('opencode provider: all requests route through serveChat, never a direct HTTP keyless lane', async (t) => {
  let directFetchCalls = 0;
  const serveCalls = [];
  const personal = 'oc_sk_expired_personal_key_123';
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: personal, authScheme: 'bearer', compat: 'openai', integrationID: 'opencode' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'big-pickle' },
    models: [{ id: 'opencode/big-pickle', provider: 'opencode', modelId: 'big-pickle', name: 'Big Pickle', free: true }],
    fetchImpl: async () => { directFetchCalls += 1; throw new Error('direct HTTP must not be used'); },
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw_secret' }),
    chatImpl: async (args) => { serveCalls.push(args); return { text: 'OK' }; },
  });
  t.after(() => proxy.close());

  const streamed = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'say OK' }] },
  });
  assert.equal(streamed.status, 200);
  assert.match(streamed.raw, /event: content_block_delta/);
  assert.match(streamed.raw, /"text":"OK"/);
  assert.match(streamed.raw, /event: message_stop/);

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/big-pickle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'say OK' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'OK');

  assert.equal(directFetchCalls, 0, 'opencode provider never uses direct HTTP');
  assert.equal(serveCalls.length, 2);
  assert.equal(serveCalls[0].providerID, 'opencode');
  assert.equal(serveCalls[0].modelId, 'big-pickle');
  assert.equal(serveCalls[0].server.url, 'http://serve.test');
});

test('serve lane: non-streaming client request becomes an Anthropic JSON message', async (t) => {
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'deepseek-v4.1-flash-free' },
    models: [{ id: 'opencode/deepseek-v4.1-flash-free', provider: 'opencode', modelId: 'deepseek-v4.1-flash-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'buffered reply' }),
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/deepseek-v4.1-flash-free', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  const json = reply.json();
  assert.equal(json.type, 'message');
  assert.equal(json.content[0].text, 'buffered reply');
  assert.equal(json.stop_reason, 'end_turn');
});

test('serve lane response reports the actual restored route model, not the launch default label', async (t) => {
  const sid = 'serve-label-session';
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'deepseek-v4.1-flash-free' },
    haikuRoute: { provider: 'opencode', modelId: 'deepseek-v4.1-flash-free' },
    models: [
      { id: 'opencode/deepseek-v4.1-flash-free', provider: 'opencode', modelId: 'deepseek-v4.1-flash-free', free: true },
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
    ],
    resumeMode: true,
    readSessionModel: (id) => (id === sid ? { sessionId: id, model: 'claude-code/opencode/iceman-free' } : null),
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'iceman reply' }),
  });
  t.after(() => proxy.close());
  const reply = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/deepseek-v4.1-flash-free',
      stream: false,
      max_tokens: 16,
      tools: [{ name: 'Read', description: 'Read', input_schema: { type: 'object', properties: {} } }],
      metadata: { user_id: `user_abc_session_${sid}` },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().model, 'claude-code/opencode/iceman-free');
});

test('console provider: keyless console model routes through serveChat', async (t) => {
  let directFetchCalls = 0;
  const serveCalls = [];
  const proxy = await startProxy({
    providers: new Map([
      ['console-freepi', {
        baseUrl: 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P',
        token: '',
        compat: 'openai',
        label: 'Kavinraja D / freepi',
        integrationID: 'opencode',
        viaServe: true,
      }],
    ]),
    defaultRoute: { provider: 'console-freepi', modelId: 'particle' },
    models: [{ id: 'console-freepi/particle', provider: 'console-freepi', modelId: 'particle', name: 'Particle' }],
    fetchImpl: async () => { directFetchCalls += 1; throw new Error('direct HTTP must not be used'); },
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw_secret' }),
    chatImpl: async (args) => { serveCalls.push(args); return { text: 'console reply' }; },
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: { model: 'claude-code/console-freepi/particle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'console reply');
  assert.equal(directFetchCalls, 0);
  assert.equal(serveCalls.length, 1);
  assert.equal(serveCalls[0].providerID, 'console-freepi');
  assert.equal(serveCalls[0].modelId, 'particle');
});

test('serve bridge: polls until time.completed so the answer is never a truncated fragment', async (t) => {
  const partial = 'The quick brown fo';
  const full = 'The quick brown fox jumps over the lazy dog.';
  let polls = 0;
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_wait' } });
    if (u.pathname.endsWith('/model')) return json({ data: {} });
    if (u.pathname.endsWith('/prompt')) return json({ data: { id: 'msg_1' } });
    if (u.pathname.endsWith('/permission')) return json({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      // First two reads expose the message mid-stream (no completion marker).
      const streaming = polls < 3;
      return json({
        data: [
          {
            type: 'assistant',
            model: { id: 'big-pickle', providerID: 'opencode' },
            time: streaming ? { created: 1 } : { created: 1, completed: 2 },
            content: [{ type: 'text', text: streaming ? partial : full }],
          },
        ],
      });
    }
    if (method === 'DELETE') return json({});
    return new Response('not found', { status: 404 });
  };

  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'big-pickle',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });

  assert.equal(answer.text, full, 'the complete message is returned, not the first partial frame');
  assert.ok(polls >= 3, 'kept polling while the message was still streaming');
});

test('direct third-party providers keep real credentials and honor their wire protocol', async (t) => {
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const isMessages = req.url === '/messages';
      if (isMessages) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","role":"assistant","model":"' +
            body.model +
            '","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"anthropic-ok"}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'openai-ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, auth: init.headers && init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
    return fetch(url, init);
  };
  const proxy = await startProxy({
    providers: new Map([
      ['acme', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'acme-real-key', compat: 'openai', protocol: 'openai-chat' }],
      ['anthro', {
        baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
        token: 'anthro-real-key',
        authScheme: 'x-api-key',
        compat: 'anthropic',
        nativeAnthropic: true,
        protocol: 'anthropic-messages',
        modelMeta: { 'glm-5.3': { protocol: 'anthropic-messages', package: '@opencode/ai/providers/anthropic-compatible' } },
      }],
    ]),
    defaultRoute: { provider: 'acme', modelId: 'chat-model' },
    models: [
      { id: 'acme/chat-model', provider: 'acme', modelId: 'chat-model', name: 'Chat' },
      { id: 'anthro/glm-5.3', provider: 'anthro', modelId: 'glm-5.3', name: 'GLM 5.3' },
    ],
    fetchImpl,
  });
  t.after(() => proxy.close());

  const first = await request(proxy.port, {
    body: { model: 'claude-code/acme/chat-model', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json().content[0].text, 'openai-ok');
  assert.equal(seen.at(-1).url, `http://127.0.0.1:${portOf(upstream)}/chat/completions`);
  assert.equal(seen.at(-1).auth, 'Bearer acme-real-key');

  const second = await request(proxy.port, {
    body: { model: 'claude-code/anthro/glm-5.3', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(second.status, 200);
  assert.match(second.raw, /anthropic-ok/);
  assert.equal(seen.at(-1).url, `http://127.0.0.1:${portOf(upstream)}/messages`);
  assert.equal(seen.at(-1).auth, undefined, 'x-api-key protocol does not send bearer auth');
});

test('buffered non-stream SSE without a terminal frame is a failure, not a success', async (t) => {
  const truncated = 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}\n\n';
  const fetchImpl = async () => new Response(truncated, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const proxy = await startProxy({
    providers: new Map([
      ['acme', { baseUrl: 'http://127.0.0.1:9', token: 'acme-real-key', compat: 'openai', protocol: 'openai-chat' }],
    ]),
    defaultRoute: { provider: 'acme', modelId: 'chat-model' },
    models: [{ id: 'acme/chat-model', provider: 'acme', modelId: 'chat-model', name: 'Chat' }],
    fetchImpl,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'claude-code/acme/chat-model', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 502, `truncated SSE must not be reported as success: ${res.raw}`);
});

test('isFreeOpencodeModel: free flags, prices and suffixes', () => {
  for (const id of ['big-pickle', 'deepseek-v4.1-flash-free', 'flint-v1.1-free', 'nemotron-3.5-lightning-free']) {
    assert.equal(isFreeOpencodeModel(id), true, id);
  }
  for (const id of ['glm-5.3', 'claude-sonnet-5', 'gpt-6.2-sol', 'freedom-model']) {
    assert.equal(isFreeOpencodeModel(id), false, id);
  }
  assert.equal(isFreeOpencodeModel('custom-id', { free: true }), true);
  assert.equal(isFreeOpencodeModel('custom-id', { price: 0 }), true);
  assert.equal(isFreeOpencodeModel('custom-id', { price: 3 }), false);
  assert.equal(modelProtocolFromPackage('@opencode/ai/providers/openai-compatible'), 'openai-chat');
  assert.equal(modelProtocolFromPackage('@opencode/ai/providers/anthropic-compatible'), 'anthropic-messages');
  assert.equal(modelProtocolFromPackage('@opencode/ai/providers/openai/responses'), 'openai-responses');
  assert.equal(modelProtocolFromPackage('@opencode/ai/providers/google/interactions'), 'google-interactions');
});

// ---------------------------------------------------------------------------
// 502/503/504 failover, /model persistence, clean ids
// ---------------------------------------------------------------------------

const JETSTREAM_503 = JSON.stringify({
  status: 503,
  title: 'Service Unavailable',
  detail: 'no JetStream ack within 5000 ms',
});

test('unsupported protocols: responses/google models are never sent to /chat/completions', async (t) => {
  let fetchCalls = 0;
  const proxy = await startProxy({
    providers: new Map([
      ['responses-prov', { baseUrl: 'https://responses.test/v1', token: 'resp-key', compat: 'openai', protocol: 'openai-responses' }],
      ['google-prov', { baseUrl: 'https://google.test/v1', token: 'goog-key', compat: 'openai', protocol: 'google-interactions' }],
    ]),
    defaultRoute: { provider: 'responses-prov', modelId: 'muse-ember-1.1-free' },
    models: [
      { id: 'responses-prov/muse-ember-1.1-free', provider: 'responses-prov', modelId: 'muse-ember-1.1-free', name: 'Muse' },
      { id: 'google-prov/gemini-x', provider: 'google-prov', modelId: 'gemini-x', name: 'Gemini' },
    ],
    fetchImpl: async () => { fetchCalls += 1; throw new Error('must not call /chat/completions'); },
  });
  t.after(() => proxy.close());

  for (const [model, provider] of [
    ['claude-code/responses-prov/muse-ember-1.1-free', 'responses-prov'],
    ['claude-code/google-prov/gemini-x', 'google-prov'],
  ]) {
    const reply = await request(proxy.port, {
      body: { model, stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(reply.status, 400);
    assert.match(reply.json().error.message, new RegExp(provider));
    assert.match(reply.json().error.message, /cannot call directly/i);
  }
  assert.equal(fetchCalls, 0);
});

test('per-session /model isolation: Session 1 -> B, Session 2 -> C, resumes restore each session model', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-state-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const stateFile = join(cacheHome, 'openbridge', 'state.json');

  // Model A = configured default (nvidia); B = Session 1 pick; C = Session 2 pick.
  const servedA = 'claude-code/nvidia/glm-5.3';
  const servedB = 'claude-code/zenmock/iceman-free';
  const servedC = 'claude-code/google/gemini-2.5-pro';
  const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } }];

  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const host = new URL(url).host;
    const body = init.body ? JSON.parse(init.body) : {};
    seen.push({ host, model: body.model });
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-test',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: {},
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const providers = () =>
    new Map([
      ['nvidia', { baseUrl: 'https://nv.example/v1', token: 'nv', compat: 'openai' }],
      ['zenmock', { baseUrl: 'https://zen.example/v1', token: 'zen', compat: 'openai' }],
      ['google', { baseUrl: 'https://google.example/v1', token: 'goog', compat: 'openai' }],
    ]);
  const catalog = [
    { id: 'nvidia/glm-5.3', provider: 'nvidia', modelId: 'glm-5.3', name: 'GLM-5.3' },
    { id: 'zenmock/iceman-free', provider: 'zenmock', modelId: 'iceman-free', name: 'Iceman Free', free: true },
    { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
  ];
  const launch = (resumeSessionId = null) =>
    startProxy({
      providers: providers(),
      defaultRoute: { provider: 'nvidia', modelId: 'glm-5.3' },
      haikuRoute: { provider: 'nvidia', modelId: 'glm-5.3' },
      models: catalog,
      stateEnv,
      fetchImpl,
      resumeSessionId,
    });

  const s1 = '11111111-1111-4111-8111-111111111111';
  const s2 = '22222222-2222-4222-8222-222222222222';
  const s3 = '33333333-3333-4333-8333-333333333333';
  const send = (port, { sessionId, model, withTools = true }) => {
    const body = { stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    if (model !== undefined) body.model = model;
    if (withTools) body.tools = tools;
    if (sessionId) body.metadata = { user_id: `user_abc_account_123_session_${sessionId}` };
    return request(port, { body });
  };

  // Claude Code metadata.user_id extraction + --resume session id parsing.
  assert.equal(extractClaudeSessionId(`user_abc_account_123_session_${s1}`), s1);
  assert.equal(extractClaudeSessionId({ user_id: `user_x_session_${s2}` }), s2);
  assert.equal(extractClaudeSessionId(s3), s3);
  assert.equal(extractResumeSessionId(['--resume', s1, '-p', 'hi']), s1);
  assert.equal(extractResumeSessionId([`--resume=${s2}`]), s2);
  assert.equal(extractResumeSessionId(['-r', s3]), s3);
  assert.equal(extractResumeSessionId(['--continue']), null);
  assert.equal(extractResumeSessionId(['-c']), null);

  // ---- Session 1 (fresh): opens on Model A, user switches to Model B ------
  let proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s1, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'fresh session starts on configured default A');
    await send(proxy.port, { sessionId: s1, model: servedB });
    assert.equal(seen.at(-1).model, 'iceman-free', 'switch inside Session 1 routes to B');
    assert.equal(seen.at(-1).host, 'zen.example', 'B routes to its provider');
    // Background/tool-less calls to the haiku/background route never overwrite
    // the session selection.
    await send(proxy.port, { sessionId: s1, model: servedA, withTools: false });
    const afterBg = readSessionModel(s1, { env: stateEnv });
    assert.equal(afterBg.model, servedB, 'tool-less background call does not hijack the session model');
  } finally {
    await proxy.close();
  }
  const stateAfterS1 = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(stateAfterS1.sessions[s1].model, servedB);
  assert.ok(stateAfterS1.sessions[s1].updatedAt, 'session timestamp recorded');
  assert.equal(stateAfterS1.lastModel, 'zenmock/iceman-free', 'explicit /model choice is saved as the preferred default for new sessions');
  assert.equal(readSessionModel(s1, { env: stateEnv }).model, servedB);

  // ---- Session 2 (fresh): starts on Model A again, user switches to Model C -
  proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s2, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'new fresh session never inherits Session 1 Model B');
    await send(proxy.port, { sessionId: s2, model: servedC });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'switch inside Session 2 routes to C');
    assert.equal(seen.at(-1).host, 'google.example');
  } finally {
    await proxy.close();
  }
  const stateAfterS2 = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(stateAfterS2.sessions[s1].model, servedB, 'Session 1 pick is preserved');
  assert.equal(stateAfterS2.sessions[s2].model, servedC, 'Session 2 pick saved separately');
  assert.equal(stateAfterS2.lastModel, 'google/gemini-2.5-pro', 'latest explicit pick becomes the preferred default');

  // ---- Resume Session 1: aliases restore Model B; explicit provider/model is one-off --
  seen.length = 0;
  proxy = await launch(s1);
  try {
    await send(proxy.port, { sessionId: s1, model: 'sonnet' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'generic sonnet alias restores Session 1 Model B');
    assert.equal(seen.at(-1).host, 'zen.example');
    await send(proxy.port, { sessionId: s1, model: 'haiku' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'haiku alias restores Session 1 Model B');
    await send(proxy.port, { sessionId: s1, model: 'google/gemini-2.5-pro' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'explicit known-provider request bypasses the Session 1 pin');
    assert.equal(seen.at(-1).host, 'google.example');
  } finally {
    await proxy.close();
  }
  assert.equal(readSessionModel(s1, { env: stateEnv }).model, servedB, 'one-off explicit request does not overwrite the Session 1 pin');
  assert.equal(readSessionModel(s2, { env: stateEnv }).model, servedC, 'Session 2 still C');

  // ---- Resume Session 2: generic alias + no metadata fallback -> Model C -----
  seen.length = 0;
  proxy = await launch(s2);
  try {
    await send(proxy.port, { sessionId: s2, model: 'sonnet' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'resuming Session 2 restores Model C');
    assert.equal(seen.at(-1).host, 'google.example');
    // `--resume <id>` fallback: metadata missing, explicit resume id still wins.
    await send(proxy.port, { sessionId: null, model: 'opus' });
    assert.equal(seen.at(-1).model, 'gemini-2.5-pro', 'resumeSessionId fallback restores Session 2 Model C');
    await send(proxy.port, { sessionId: s2, model: 'zenmock/iceman-free' });
    assert.equal(seen.at(-1).model, 'iceman-free', 'explicit known-provider request bypasses the Session 2 pin');
    assert.equal(seen.at(-1).host, 'zen.example');
  } finally {
    await proxy.close();
  }

  // ---- Session 3 (fresh) after multiple sessions: still Model A -----------
  proxy = await launch();
  try {
    await send(proxy.port, { sessionId: s3, model: servedA });
    assert.equal(seen.at(-1).model, 'glm-5.3', 'future fresh sessions still open on Model A');
  } finally {
    await proxy.close();
  }

  // Configured default selection is unaffected by any session pick.
  const picked = selectInitialModel({
    models: catalog,
    config: { model: 'nvidia/glm-5.3' },
    providerIds: ['nvidia', 'zenmock', 'google'],
  });
  assert.deepEqual(picked, { provider: 'nvidia', modelId: 'glm-5.3', source: 'opencode.json "model"' });

  // Environment / launch behavior: normal fresh launches omit CLI --model and
  // carry Model A through the default env vars; resumed launches get neither
  // --model nor ANTHROPIC_MODEL unless openbridge -m pinned one.
  const env = buildClaudeEnv({ env: { ANTHROPIC_MODEL: 'stale' }, port: 4321, model: servedA, haikuModel: servedA });
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, servedA);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, servedA);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, servedA);
  assert.equal(buildClaudeEnv({ env: {}, port: 1, model: servedB, lockModel: true }).ANTHROPIC_MODEL, servedB);
  assert.deepEqual(withInitialModel([], servedA), []);
  assert.deepEqual(withInitialModel(['-p', 'hi'], servedA, { force: true }), ['--model', servedA, '-p', 'hi']);
  for (const resume of [['--resume', s1], ['-r', s1], ['-c'], ['--continue']]) {
    assert.deepEqual(withInitialModel(resume, servedA), resume);
  }
  assert.deepEqual(withInitialModel(['--resume', s1], servedA, { force: true }), ['--model', servedA, '--resume', s1]);
});

test('session state: stores claude-code ids, collapses doubled providers, prunes to 100 most recent', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-prune-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const base = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < 105; i++) {
    const ok = rememberSessionModel({
      sessionId: `session-${String(i).padStart(3, '0')}`,
      provider: 'nvidia',
      modelId: 'nvidia/nemotron-3-ultra-550b-a55b',
      now: base + i * 1000,
      env: stateEnv,
    });
    assert.equal(ok, true);
  }
  const sessions = readSessionModels({ env: stateEnv });
  assert.equal(Object.keys(sessions).length, 100, 'pruned to the 100 most recent sessions');
  assert.equal(sessions['session-000'], undefined, 'oldest session pruned');
  assert.equal(sessions['session-004'], undefined);
  assert.ok(sessions['session-005'], 'the 100 newest sessions remain');
  assert.ok(sessions['session-104']);
  assert.equal(sessions['session-104'].model, 'claude-code/nvidia/nemotron-3-ultra-550b-a55b');
  assert.equal(readSessionModel('session-104', { env: stateEnv }).model, 'claude-code/nvidia/nemotron-3-ultra-550b-a55b');

  // Raw provider/model input and previously prefixed ids normalize on write.
  rememberSessionModel({ sessionId: 'legacy-raw', model: 'opencode/iceman-free', now: base + 200000, env: stateEnv });
  rememberSessionModel({ sessionId: 'legacy-prefixed', model: 'claude-code/opencode/big-pickle', now: base + 201000, env: stateEnv });
  assert.equal(readSessionModel('legacy-raw', { env: stateEnv }).model, 'claude-code/opencode/iceman-free');
  assert.equal(readSessionModel('legacy-prefixed', { env: stateEnv }).model, 'claude-code/opencode/big-pickle');
  assert.equal(readSessionModel('unknown-session', { env: stateEnv }), null);
  assert.equal(rememberSessionModel({ sessionId: '', provider: 'opencode', modelId: 'x', env: stateEnv }), false);
  // The legacy global state shape is still readable but never consulted for fresh sessions.
  await writeFile(join(cacheHome, 'openbridge', 'state.json'), JSON.stringify({ lastModel: 'opencode/iceman-free', sessions: {} }));
  assert.equal(readRememberedModel({ env: stateEnv }).lastModel, 'opencode/iceman-free');
  assert.equal(readSessionModel('unknown-session', { env: stateEnv }), null);
});

test('session state: preserves unknown top-level and per-session fields across writers', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-state-merge-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: cacheHome };
  const file = join(cacheHome, 'openbridge', 'state.json');
  const now = Date.UTC(2026, 0, 2, 0, 0, 0);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({
    revision: 5,
    favorites: ['model-a'],
    stats: { count: 4 },
    futureFeature: { enabled: true, nested: ['keep'] },
    sessions: {
      existing: {
        model: 'claude-code/google/model-b',
        updatedAt: new Date(now - 1000).toISOString(),
        revision: 2,
        custom: true,
        meta: { tag: 'keep' },
      },
    },
  }));

  assert.equal(rememberSessionModel({ sessionId: 'existing', provider: 'google', modelId: 'model-c', now, env }), true);
  let state = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(state.favorites, ['model-a'], 'favorites survive session update');
  assert.deepEqual(state.stats, { count: 4 });
  assert.deepEqual(state.futureFeature, { enabled: true, nested: ['keep'] });
  assert.equal(state.revision, 6);
  assert.equal(state.sessions.existing.model, 'claude-code/google/model-c');
  assert.equal(state.sessions.existing.revision, 3);
  assert.equal(state.sessions.existing.custom, true, 'unknown per-session fields survive sync updates');
  assert.deepEqual(state.sessions.existing.meta, { tag: 'keep' });

  assert.equal(await rememberSessionModelAsync({
    sessionId: 'existing', provider: 'google', modelId: 'model-d', now: now + 1000, expectedRevision: 3, env,
  }), true);
  state = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(state.favorites, ['model-a'], 'favorites survive async updates');
  assert.equal(state.revision, 7);
  assert.equal(state.sessions.existing.model, 'claude-code/google/model-d');
  assert.equal(state.sessions.existing.revision, 4);
  assert.equal(state.sessions.existing.custom, true, 'unknown per-session fields survive async updates');
  assert.deepEqual(state.sessions.existing.meta, { tag: 'keep' });

  assert.equal(rememberModelSelection({ provider: 'google', modelId: 'model-legacy', now: now + 2000, env }), true);
  state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.lastModel, 'google/model-legacy');
  assert.deepEqual(state.favorites, ['model-a'], 'legacy write preserves sibling data');
  assert.equal(state.sessions.existing.model, 'claude-code/google/model-d', 'legacy write cannot erase session pins');
  assert.equal(state.sessions.existing.custom, true);

  assert.equal(updateOpenbridgeState((current) => {
    assert.deepEqual(current.favorites, ['model-a']);
    return { helperPatch: true };
  }, { env }), true);
  assert.equal(await updateOpenbridgeStateAsync(() => ({ asyncHelperPatch: true }), { env }), true);
  state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.helperPatch, true);
  assert.equal(state.asyncHelperPatch, true);
  assert.deepEqual(state.favorites, ['model-a']);
  assert.equal(state.sessions.existing.meta.tag, 'keep');
  assert.equal(updateOpenbridgeState(() => false, { env }), false, 'aborting mutator writes nothing');
});

test('session state: missing and corrupt files reset safely without crashing', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-state-corrupt-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: cacheHome };
  const file = join(cacheHome, 'openbridge', 'state.json');
  await mkdir(dirname(file), { recursive: true });

  assert.equal(readSessionModel('missing', { env }), null);
  assert.equal(rememberSessionModel({ sessionId: 'fresh', provider: 'google', modelId: 'model-a', env }), true);
  assert.equal(readSessionModel('fresh', { env }).model, 'claude-code/google/model-a');

  await writeFile(file, '{"sessions":{"partial":');
  assert.equal(readOpenbridgeState({ env }), null);
  assert.equal(readSessionModel('partial', { env }), null);
  assert.equal(rememberSessionModel({ sessionId: 'after-corrupt', provider: 'google', modelId: 'model-b', env }), true);
  let state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.sessions['after-corrupt'].model, 'claude-code/google/model-b');

  await writeFile(file, 'not json at all');
  assert.equal(rememberModelSelection({ provider: 'google', modelId: 'legacy', env }), true);
  state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.lastModel, 'google/legacy');
  assert.equal(readRememberedModel({ env }).lastModel, 'google/legacy');
});

test('model ids: /v1/models serves claude-code/<provider>/<model-id>, collapses nvidia/nvidia and forwards the raw upstream id', async (t) => {
  const rawNvidia = 'nvidia/nemotron-3-ultra-550b-a55b';
  const servedNvidia = 'claude-code/nvidia/nemotron-3-ultra-550b-a55b';
  const servedOpencode = 'claude-code/opencode/iceman-free';
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push(body.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    providers: new Map([['nvidia', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'nv', compat: 'openai' }]]),
    defaultRoute: { provider: 'nvidia', modelId: rawNvidia },
    models: [
      { id: `nvidia/${rawNvidia}`, provider: 'nvidia', modelId: rawNvidia, name: 'Nemotron 3 Ultra 550B A55B' },
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', name: 'Iceman Free', free: true },
    ],
  });
  t.after(() => proxy.close());

  const list = (await request(proxy.port, { method: 'GET', path: '/v1/models', body: undefined })).json();
  assert.deepEqual(
    list.data.map((m) => m.id),
    [servedNvidia, servedOpencode],
  );
  assert.ok(list.data.every((m) => m.id.startsWith('claude-code/')), 'every discovered id is prefixed');
  assert.ok(!list.data.some((m) => m.id.includes('/nvidia/nvidia/')), 'the doubled provider segment is collapsed');
  assert.equal(list.first_id, servedNvidia);
  assert.equal(list.data[0].display_name, 'nvidia \u00b7 Nemotron 3 Ultra 550B A55B');
  assert.equal(list.data[1].display_name, 'opencode \u00b7 Iceman Free');

  // Single-model lookup accepts the served form, the clean/raw form and the
  // raw provider/model form, always returning the canonical served entry.
  for (const path of [
    `/v1/models/${servedNvidia}`,
    `/v1/models/${rawNvidia}`,
    `/v1/models/nvidia/${rawNvidia}`,
    `/v1/models/claude-code/nvidia/${rawNvidia}`,
  ]) {
    const res = await request(proxy.port, { method: 'GET', path, body: undefined });
    assert.equal(res.status, 200, path);
    assert.equal(res.json().id, servedNvidia, path);
  }
  for (const path of [`/v1/models/${servedOpencode}`, '/v1/models/opencode/iceman-free']) {
    const res = await request(proxy.port, { method: 'GET', path, body: undefined });
    assert.equal(res.status, 200, path);
    assert.equal(res.json().id, servedOpencode, path);
  }

  // Every input form routes, but the upstream always receives the exact raw id.
  for (const model of [
    servedNvidia,
    rawNvidia,
    `nvidia/${rawNvidia}`,
    `claude-code/nvidia/${rawNvidia}`,
  ]) {
    const reply = await request(proxy.port, {
      body: { model, stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(reply.status, 200, model);
    assert.equal(seen.at(-1), rawNvidia, `${model} forwards the exact raw upstream id`);
  }

  // Leaked reasoning wrappers are scrubbed from free-model text.
  assert.equal(stripThinkTags('OK</think:6124c78e>'), 'OK');
  assert.equal(stripThinkTags('<think>hidden</think>visible'), 'visible');
  assert.equal(stripThinkTags('a <thinking>x</thinking> b'), 'a  b');
});

// ---------------------------------------------------------------------------
// 4. Root-cause regressions: TUI-safe stderr, alias failover, truncation
// ---------------------------------------------------------------------------

test('background alias 401 on a third-party provider fails over silently to serveChat: zero stderr, full answer', async (t) => {
  const hits = [];
  const fetchImpl = async (url) => {
    hits.push(new URL(url).host);
    return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
  const serveCalls = [];
  const warns = [];
  const proxy = await startProxy({
    providers: new Map([
      ['gopaid', { baseUrl: 'https://gopaid.test/v1', token: 'go-expired-key', compat: 'openai', label: 'Go Paid' }],
      ['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_expired', compat: 'openai', integrationID: 'opencode', label: 'OpenCode' }],
    ]),
    defaultRoute: { provider: 'gopaid', modelId: 'glm-5.3' },
    haikuRoute: { provider: 'gopaid', modelId: 'claude-haiku-5-5' },
    models: [
      { id: 'gopaid/glm-5.3', provider: 'gopaid', modelId: 'glm-5.3' },
      { id: 'gopaid/claude-haiku-5-5', provider: 'gopaid', modelId: 'claude-haiku-5-5' },
      { id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true },
    ],
    fetchImpl,
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async (args) => { serveCalls.push(args); return { text: 'full background answer' }; },
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());
  proxy.setQuiet(true); // what bin/cli.js does once the interactive TUI owns the terminal

  const reply = await request(proxy.port, {
    body: { model: 'claude-haiku-4-5-20251001', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'full background answer');
  assert.equal(warns.length, 0, 'no stderr line while the TUI owns the terminal');
  assert.deepEqual(hits, ['gopaid.test'], 'the stale third-party provider was tried first');
  assert.equal(serveCalls.length, 1, 'the request failed over to the opencode serve lane');
  assert.equal(serveCalls[0].providerID, 'opencode');
});

test('a poisoned per-session pin is healed to the working failover route', async (t) => {
  const remembered = [];
  const sid = 'sess-poisoned';
  const proxy = await startProxy({
    providers: new Map([
      ['gopaid', { baseUrl: 'https://gopaid.test/v1', token: 'go-expired-key', compat: 'openai' }],
      ['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_expired', compat: 'openai', integrationID: 'opencode' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    haikuRoute: { provider: 'gopaid', modelId: 'claude-haiku-5-5' },
    models: [
      { id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true },
      { id: 'gopaid/claude-haiku-5-5', provider: 'gopaid', modelId: 'claude-haiku-5-5' },
    ],
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }),
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'healed answer' }),
    readSessionModel: (id) => (id === sid ? { sessionId: id, model: 'claude-code/gopaid/claude-haiku-5-5' } : null),
    rememberSessionModel: (payload) => {
      remembered.push(payload);
      return true;
    },
    stateEnv: {},
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: {
      model: 'claude-haiku-4-5-20251001',
      stream: false,
      max_tokens: 16,
      metadata: { user_id: `user_abc_session_${sid}` },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.json().content[0].text, 'healed answer');
  assert.equal(remembered.length, 1, 'the stale session pin was rewritten');
  assert.equal(remembered[0].sessionId, sid);
  assert.equal(remembered[0].provider, 'opencode');
});

test('opencode provider without a serve bridge returns one structured error, never a hang or raw 401', async (t) => {
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_expired', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true }],
    fetchImpl: async () => { throw new Error('direct HTTP must not be used'); },
  });
  t.after(() => proxy.close());
  // Remove the proxy's built-in ensureServe to exercise the no-bridge failure.
  const started = Date.now();
  const reply = await request(proxy.port, {
    body: { model: 'claude-code/opencode/muse-ember-1.1-free', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.ok([502, 503].includes(reply.status), `expected structured serve failure, got ${reply.status}`);
  assert.ok(Date.now() - started < 5000, 'the request is answered, not left hanging');
});

test('serve bridge: only the LAST completed assistant message is returned, and a timeout rejects', async (t) => {
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_last' } });
    if (u.pathname === '/api/session/ses_last') {
      // The session stays busy until the final message completes.
      return json({ data: { status: polls < 3 ? 'busy' : 'idle' } });
    }
    if (u.pathname.endsWith('/model')) return json({ data: {} });
    if (u.pathname.endsWith('/prompt')) return json({ data: { id: 'msg' } });
    if (u.pathname.endsWith('/permission')) return json({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const first = { type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'first step' }] };
      if (polls === 1) return json({ data: [first] });
      if (polls === 2) {
        return json({
          data: [first, { type: 'assistant', time: { created: 3 }, content: [{ type: 'text', text: 'second par' }] }],
        });
      }
      return json({
        data: [first, { type: 'assistant', time: { created: 3, completed: 4 }, content: [{ type: 'text', text: 'second part' }] }],
      });
    }
    if (method === 'DELETE') return json({});
    return new Response('not found', { status: 404 });
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'second part', 'an earlier complete step is never mistaken for the final answer');

  // A message that never completes rejects instead of returning a fragment.
  const timeoutFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return json({ data: { id: 'ses_timeout' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return json({ data: {} });
    if (u.pathname.endsWith('/permission')) return json({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return json({ data: [{ type: 'assistant', time: { created: 1 }, content: [{ type: 'text', text: 'cut off mid' }] }] });
    }
    return json({});
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: timeoutFetch,
      pollMs: 1,
      timeoutMs: 60,
    }),
    /did not answer before the timeout/,
  );
});

test('integration: final SSE frame with content + finish_reason, no trailing newline, think carry flushed', async (t) => {
  const lane = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { content: 'visible <thi' }, finish_reason: null }] }));
      // Final frame: content AND finish_reason, no trailing newline at all.
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'nk:abc123>tail' }, finish_reason: 'stop' }] })}`,
      );
      res.end();
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['zenmock', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'zenmock', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'zenmock/muse-ember-1.1-free', provider: 'zenmock', modelId: 'muse-ember-1.1-free', free: true }],
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/zenmock/muse-ember-1.1-free' }),
  });
  const events = parseSseEvents(res.raw);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'visible <think:abc123>tail', 'final content is delivered in full');
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('integration: a final choices[0].message.content frame is emitted before message_stop', async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }));
    res.write(sse({ choices: [{ index: 0, message: { role: 'assistant', content: 'world' }, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'zen-main', haikuModel: 'zen-haiku' });
  t.after(() => proxy.close());
  const res = await request(proxy.port, { body: fullAnthropicBody({ stream: true }) });
  const events = parseSseEvents(res.raw);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Hello world');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('truncated foreground stream recovers through opencode serve before surfacing an error', async (t) => {
  const realFetch = globalThis.fetch;
  let serveMode = 'ok';
  const serveJson = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host !== 'serve.test') return realFetch(url, init);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return serveJson({ data: { id: 'ses_retry' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return serveJson({ data: {} });
    if (u.pathname.endsWith('/permission')) return serveJson({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return serveJson({
        data: [
          {
            type: 'assistant',
            time: { created: 1, completed: 2 },
            content: [{ type: 'text', text: "I'm running as **SubQ Savant 1.4 Free (opencode/subq-savant-1.4-free)." }],
          },
        ],
      });
    }
    if (method === 'DELETE') return serveJson({});
    return serveJson({}, 404);
  };
  const lane = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const tool_calls = [{ index: 0, id: 'partial', function: { name: 'write_file', arguments: '{' } }];
      res.write(sse({ choices: [{ delta: { tool_calls } }] }));
      res.write(sse({ choices: [{ index: 0, delta: { content: "I'm running as **SubQ Sav" }, finish_reason: null }] }));
      res.end(); // truncated: no finish_reason, no [DONE]
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['zenmock', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'zenmock', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'zenmock/muse-ember-1.1-free', provider: 'zenmock', modelId: 'muse-ember-1.1-free', free: true }],
    ensureServe: async () => {
      if (serveMode === 'fail') throw new Error('serve down');
      return { url: 'http://serve.test', password: 'pw' };
    },
    fetchImpl,
  });
  t.after(() => proxy.close());

  // Foreground turn (tools present) -> live stream, then serve recovery.
  const first = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/zenmock/muse-ember-1.1-free' }),
  });
  const firstEvents = parseSseEvents(first.raw);
  const starts = firstEvents.filter((e) => e.event === 'content_block_start');
  assert.deepEqual(starts.map((e) => [e.data.index, e.data.content_block.type]), [[0, 'text'], [1, 'text']]);
  const firstText = firstEvents
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.match(firstText, /SubQ Sav/);
  assert.match(firstText, /SubQ Savant 1\.4 Free/, 'the complete answer is appended after recovery');
  assert.equal(firstEvents.filter((e) => e.event === 'message_delta').at(-1).data.delta.stop_reason, 'end_turn');
  assert.equal(firstEvents.at(-1).event, 'message_stop');

  // Recovery unavailable -> an explicit error, never a silent mid-word end.
  serveMode = 'fail';
  const second = await request(proxy.port, {
    body: fullAnthropicBody({ stream: true, model: 'claude-code/zenmock/muse-ember-1.1-free' }),
  });
  const secondEvents = parseSseEvents(second.raw);
  assert.ok(secondEvents.some((e) => e.event === 'error'), 'truncation is surfaced as an error when recovery fails');
  assert.equal(secondEvents.filter((e) => e.event === 'message_delta').length, 0, 'no end_turn is claimed for a truncated answer');
  assert.equal(secondEvents.at(-1).event, 'message_stop');
});

test('recovery failure returns an error outcome, records an error stat, and never persists a session pin', async (t) => {
  const realFetch = globalThis.fetch;
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-issue88-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: cacheHome };
  const remembered = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host !== 'serve.test') return realFetch(url, init);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') {
      return new Response(JSON.stringify({ data: { id: 'ses_recover_fail' } }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) {
      return new Response(JSON.stringify({ data: {} }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } });
    }
    if (method === 'DELETE') return new Response(JSON.stringify({}), { headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({}), { status: 404, headers: { 'content-type': 'application/json' } });
  };
  const lane = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { content: 'partial answer', finish_reason: null } }] }));
      res.end(); // truncated: no finish_reason, no [DONE]
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([['zenmock', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'oc_sk_expired', compat: 'openai' }]]),
    defaultRoute: { provider: 'zenmock', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'zenmock/muse-ember-1.1-free', provider: 'zenmock', modelId: 'muse-ember-1.1-free', free: true }],
    ensureServe: async () => { throw new Error('serve down'); },
    fetchImpl,
    rememberSessionModel: (payload) => { remembered.push(payload); return true; },
    stateEnv: env,
  });
  t.after(() => proxy.close());

  const sid = 'session-recover-fail';
  const reply = await request(proxy.port, {
    body: fullAnthropicBody({
      stream: true,
      model: 'claude-code/zenmock/muse-ember-1.1-free',
      metadata: { user_id: sid },
    }),
  });
  const events = parseSseEvents(reply.raw);
  assert.ok(events.some((e) => e.event === 'error'), 'truncation failure is surfaced as an SSE error');
  assert.equal(remembered.length, 0, 'no session pin is persisted or healed after a failed recovery');

  // Stats are batched on a 200ms flush timer and persisted through the async
  // state lock, so a fixed sleep races the write on a loaded runner. Wait for
  // the recorded attempt instead of assuming a delay.
  const deadline = Date.now() + 10_000;
  let stats = readStats({ env });
  while (stats.totals.attempts < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    stats = readStats({ env });
  }
  assert.equal(stats.totals.attempts, 1);
  assert.equal(stats.totals.ok, 0);
  assert.equal(stats.totals.errors, 1);
});

test('truncated foreground stream recovery forwards serve-lane tool calls as tool_use', async (t) => {
  const realFetch = globalThis.fetch;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host !== 'serve.test') return realFetch(url, init);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_rec_tool' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [
          { type: 'idle', outcome: 'succeeded', time: { created: 20 } },
          {
            type: 'assistant',
            model: { id: 'muse-ember-1.1-free', providerID: 'zenmock' },
            time: { created: 10, completed: 11 },
            finish: 'stop',
            content: [
              {
                type: 'text',
                text: '<openbridge_tool_call>{"name":"Read","input":{"file_path":"package.json"}}</openbridge_tool_call>',
              },
            ],
          },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return jsonReply({}, 404);
  };
  const lane = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ choices: [{ index: 0, delta: { content: 'partial answer' }, finish_reason: null }] }));
      res.end();
    });
  });
  t.after(() => lane.close());
  const proxy = await startProxy({
    providers: new Map([
      ['zenmock', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'tok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'zenmock', modelId: 'muse-ember-1.1-free' },
    models: [{ id: 'zenmock/muse-ember-1.1-free', provider: 'zenmock', modelId: 'muse-ember-1.1-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/zenmock/muse-ember-1.1-free',
      stream: true,
      max_tokens: 64,
      system: 'sys',
      tools: [
        {
          name: 'Read',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { file_path: { type: 'string' } } },
        },
      ],
      messages: [
        { role: 'user', content: 'read package.json' },
        { role: 'assistant', content: 'calling Read' },
        { role: 'user', content: 'continue' },
      ],
    },
  });
  const events = parseSseEvents(res.raw);
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.ok(toolStart, 'recovered tool call is emitted as a tool_use content block');
  assert.equal(toolStart.data.content_block.name, 'Read');
  const delta = events.find((e) => e.event === 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'tool_use');
  const inputJson = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(inputJson), { file_path: 'package.json' });
  assert.equal(events.at(-1).event, 'message_stop');
});

test('concurrent multi-session isolation: parallel proxies, background helper calls, and interleaved resume', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-concurrent-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  const servedDefault = 'claude-code/zenmock/big-pickle';
  const servedHaiku = 'claude-code/zenmock/mimo-v2.6-flash-free';
  const servedB = 'claude-code/openrouter/deepseek/deepseek-chat';
  const servedC = 'claude-code/google/gemini-2.5-pro';
  const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } }];

  const hits = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    hits.push({ host: u.host, model: body.model, sessionHeader: init.headers?.['x-opencode-session'] || null });
    if (u.host === 'zen.example') {
      return new Response(laneSse(body.model, `zen:${body.model}`), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-multi',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${u.host}:${body.model}` } }],
        usage: {},
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const providers = () =>
    new Map([
      ['zenmock', { baseUrl: 'https://zen.example/v1', token: 'oc_sk_x', compat: 'openai' }],
      ['openrouter', { baseUrl: 'https://openrouter.example/v1', token: 'or-key', compat: 'openai' }],
      ['google', { baseUrl: 'https://google.example/v1', token: 'goog-key', compat: 'openai' }],
    ]);
  const catalog = [
    { id: 'zenmock/big-pickle', provider: 'zenmock', modelId: 'big-pickle', free: true },
    { id: 'zenmock/mimo-v2.6-flash-free', provider: 'zenmock', modelId: 'mimo-v2.6-flash-free', free: true },
    { id: 'openrouter/deepseek/deepseek-chat', provider: 'openrouter', modelId: 'deepseek/deepseek-chat' },
    { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
  ];
  const launch = (opts = {}) =>
    startProxy({
      providers: providers(),
      defaultRoute: { provider: 'zenmock', modelId: 'big-pickle' },
      haikuRoute: { provider: 'zenmock', modelId: 'mimo-v2.6-flash-free' },
      models: catalog,
      stateEnv,
      fetchImpl,
      ...opts,
    });

  const send = (port, { sessionId, model, withTools = true, stream = false }) => {
    const body = { stream, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    if (model !== undefined) body.model = model;
    if (withTools) body.tools = tools;
    if (sessionId) body.metadata = { user_id: `user_abc_session_${sessionId}` };
    return request(port, { body });
  };

  const sA = 'aaaa1111-1111-4111-8111-111111111111';
  const sB = 'bbbb2222-2222-4222-8222-222222222222';
  const sFresh = 'cccc3333-3333-4333-8333-333333333333';

  // 1. Start Proxy A (Session A) and Proxy B (Session B) concurrently.
  const proxyA = await launch();
  const proxyB = await launch();
  try {
    // Session A starts on default, switches to OpenRouter (B).
    await send(proxyA.port, { sessionId: sA, model: servedDefault });
    assert.equal(hits.at(-1).model, 'big-pickle');
    // Unswitched Session A still uses configured haikuRoute for background calls.
    await send(proxyA.port, { sessionId: sA, model: 'claude-haiku-4-5-20251001', withTools: false });
    assert.equal(hits.at(-1).model, 'mimo-v2.6-flash-free');

    await send(proxyA.port, { sessionId: sA, model: servedB });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');

    // Session B starts concurrently -> opens on default (not Session A's pick), switches to Google (C).
    await send(proxyB.port, { sessionId: sB, model: servedDefault });
    assert.equal(hits.at(-1).host, 'zen.example');
    assert.equal(hits.at(-1).model, 'big-pickle');

    await send(proxyB.port, { sessionId: sB, model: servedC });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');

    // Both foreground and background helper calls in A and B remain isolated while running concurrently.
    await send(proxyA.port, { sessionId: sA, model: servedB });
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(proxyA.port, { sessionId: sA, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'openrouter.example', 'servedHaiku background helper routes to Session A model');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(proxyA.port, { sessionId: sA, model: servedDefault, withTools: false });
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat', 'servedDefault background helper routes to Session A model');

    await send(proxyB.port, { sessionId: sB, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'google.example', 'servedHaiku background helper routes to Session B model');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
  } finally {
    await proxyA.close();
    await proxyB.close();
  }

  // 2. Interleaved resume order: resume Session B BEFORE Session A.
  const resumeB = await launch({ resumeSessionId: sB, resumeMode: true });
  try {
    await send(resumeB.port, { sessionId: sB, model: 'sonnet' });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
    await send(resumeB.port, { sessionId: sB, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'google.example');
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
    await send(resumeB.port, { sessionId: sB, model: 'claude-haiku-4-5-20251001', withTools: false });
    assert.equal(hits.at(-1).model, 'gemini-2.5-pro');
  } finally {
    await resumeB.close();
  }

  const resumeA = await launch({ resumeSessionId: sA, resumeMode: true });
  try {
    await send(resumeA.port, { sessionId: sA, model: 'sonnet' });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    await send(resumeA.port, { sessionId: sA, model: servedHaiku, withTools: false });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
  } finally {
    await resumeA.close();
  }

  // 3. Bare `--resume` / `--continue` (no session id on CLI): sending launch default restores the session's pin.
  const bareResume = await launch({ resumeMode: true });
  try {
    await send(bareResume.port, { sessionId: sA, model: servedDefault });
    assert.equal(hits.at(-1).host, 'openrouter.example');
    assert.equal(hits.at(-1).model, 'deepseek/deepseek-chat');
    assert.equal(readSessionModel(sA, { env: stateEnv }).model, servedB, 'bare resume does not overwrite saved pin');
    // A fresh session id still uses the configured default.
    await send(bareResume.port, { sessionId: sFresh, model: servedDefault });
    assert.equal(hits.at(-1).model, 'big-pickle');
  } finally {
    await bareResume.close();
  }

  // 4. Switching back from B -> A inside Session A updates Session A's pin without affecting Session B.
  const resumeA2 = await launch({ resumeSessionId: sA, resumeMode: true });
  try {
    await send(resumeA2.port, { sessionId: sA, model: servedDefault, withTools: true });
    assert.equal(hits.at(-1).model, 'big-pickle');
    assert.equal(readSessionModel(sA, { env: stateEnv }).model, servedDefault);
    assert.equal(readSessionModel(sB, { env: stateEnv }).model, servedC);
    assert.equal(readRememberedModel({ env: stateEnv }).lastModel, 'zenmock/big-pickle', 'switching back to the default updates the preferred default');
  } finally {
    await resumeA2.close();
  }
});

test('async state lock yields while a live holder is contended', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'openbridge-async-lock-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateDir = join(cacheHome, 'openbridge');
  await mkdir(stateDir, { recursive: true });
  const lockFile = join(stateDir, 'state.json.lock');
  await writeFile(lockFile, `${process.pid} live-token\n`);
  const now = new Date();
  await utimes(lockFile, now, now);

  let heartbeat = false;
  const timer = setTimeout(() => { heartbeat = true; }, 25);
  const started = Date.now();
  const result = await rememberSessionModelAsync({
    sessionId: 'contended',
    provider: 'google',
    modelId: 'model',
    env: { XDG_CACHE_HOME: cacheHome },
  });
  clearTimeout(timer);

  assert.equal(result, false, 'a live lock times out without stealing ownership');
  assert.equal(heartbeat, true, 'lock retries must yield to the event loop');
  assert.ok(Date.now() - started >= 15000, 'contention still honors the acquisition timeout');
  assert.equal(await readFile(lockFile, 'utf8'), `${process.pid} live-token\n`);
});

test('async state lock reclaims dead owners without deleting a replacement lock', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'openbridge-stale-lock-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateDir = join(cacheHome, 'openbridge');
  await mkdir(stateDir, { recursive: true });
  const lockFile = join(stateDir, 'state.json.lock');
  await writeFile(lockFile, '999999 dead-token\n');
  const old = new Date(Date.now() - 120000);
  await utimes(lockFile, old, old);

  assert.equal(await rememberSessionModelAsync({
    sessionId: 'reclaimed',
    provider: 'google',
    modelId: 'model',
    env: { XDG_CACHE_HOME: cacheHome },
  }), true);
  assert.equal(readSessionModel('reclaimed', { env: { XDG_CACHE_HOME: cacheHome } })?.model, 'claude-code/google/model');
  await assert.rejects(readFile(lockFile, 'utf8'), { code: 'ENOENT' });
});

test('async state writes preserve concurrent session updates', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'openbridge-async-writes-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      rememberSessionModelAsync({
        sessionId: `async-concurrent-${i}`,
        provider: 'google',
        modelId: `model-${i}`,
        env: { XDG_CACHE_HOME: cacheHome },
      }),
    ),
  );

  assert.deepEqual(results, Array(10).fill(true));
  const saved = readSessionModels({ env: { XDG_CACHE_HOME: cacheHome } });
  assert.equal(Object.keys(saved).length, 10);
  for (let i = 0; i < 10; i++) {
    assert.equal(saved[`async-concurrent-${i}`].model, `claude-code/google/model-${i}`);
  }

  const env = { XDG_CACHE_HOME: cacheHome };
  const sid = 'async-cas';
  assert.equal(await rememberSessionModelAsync({ sessionId: sid, provider: 'google', modelId: 'model-a', env }), true);
  const first = readSessionModel(sid, { env });
  assert.equal(first.revision, 1);
  assert.equal(await rememberSessionModelAsync({ sessionId: sid, provider: 'google', modelId: 'model-b', expectedRevision: first.revision, env }), true);
  assert.equal(await rememberSessionModelAsync({ sessionId: sid, provider: 'google', modelId: 'stale', expectedRevision: first.revision, env }), false);
  assert.equal(readSessionModel(sid, { env }).model, 'claude-code/google/model-b');
});

test('concurrent state writes across processes never lose or corrupt session pins', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-lock-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const opencodeUrl = new URL('../src/opencode.js', import.meta.url).href;
  const script = join(cacheHome, 'writer.mjs');
  await writeFile(
    script,
    `import { rememberSessionModel } from ${JSON.stringify(opencodeUrl)};\n` +
      `const [sid, model] = process.argv.slice(2);\n` +
      `const ok = rememberSessionModel({ sessionId: sid, model });\n` +
      `if (!ok) process.exit(2);\n`,
  );

  const workers = Array.from({ length: 10 }, (_, i) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, `concurrent-${i}`, `claude-code/google/model-${i}`], {
        env: { ...process.env, XDG_CACHE_HOME: cacheHome },
        stdio: 'pipe',
      });
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${i} exited ${code}: ${stderr}`));
      });
    }),
  );
  await Promise.all(workers);

  const saved = readSessionModels({ env: { XDG_CACHE_HOME: cacheHome } });
  assert.equal(Object.keys(saved).length, 10, 'all 10 concurrent writes survived');
  for (let i = 0; i < 10; i++) {
    assert.equal(readSessionModel(`concurrent-${i}`, { env: { XDG_CACHE_HOME: cacheHome } }).model, `claude-code/google/model-${i}`);
  }
});

test('poisoned pin heals only its own session and only when failover succeeds', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-heal-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  const sPoisoned = 'dddd4444-4444-4444-8444-444444444444';
  const sHealthy = 'eeee5555-5555-4555-8555-555555555555';
  rememberSessionModel({ sessionId: sPoisoned, provider: 'gopaid', modelId: 'glm-5.3', env: stateEnv });
  rememberSessionModel({ sessionId: sHealthy, provider: 'google', modelId: 'gemini-2.5-pro', env: stateEnv });

  let fallbackOk = false;
  const goServer = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired go key' } }));
  });
  t.after(() => goServer.close());
  const googleServer = await startServer((req, res) => {
    if (!fallbackOk) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary outage' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'recovered' } }], usage: {} }));
  });
  t.after(() => googleServer.close());

  const proxy = await startProxy({
    providers: new Map([
      ['gopaid', { baseUrl: `http://127.0.0.1:${portOf(goServer)}`, token: 'bad', compat: 'openai' }],
      ['google', { baseUrl: `http://127.0.0.1:${portOf(googleServer)}`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'google', modelId: 'gemini-2.5-pro' },
    models: [
      { id: 'gopaid/glm-5.3', provider: 'gopaid', modelId: 'glm-5.3' },
      { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
    ],
    stateEnv,
    resumeSessionId: sPoisoned,
    resumeMode: true,
  });
  t.after(() => proxy.close());

  // Failover route returns 502 -> poisoned pin must NOT be rewritten to a failing route.
  const failRes = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sPoisoned}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(failRes.status, 502);
  assert.equal(readSessionModel(sPoisoned, { env: stateEnv }).model, 'claude-code/gopaid/glm-5.3');
  assert.equal(readSessionModel(sHealthy, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');

  // Once failover succeeds, only sPoisoned is healed; sHealthy stays untouched.
  fallbackOk = true;
  const okRes = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sPoisoned}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(okRes.status, 200);
  assert.equal(readSessionModel(sPoisoned, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');
  assert.equal(readSessionModel(sHealthy, { env: stateEnv }).model, 'claude-code/google/gemini-2.5-pro');
});

test('404 model_not_found fails over to a working route and never saves the failed pin', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-404-failover-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ host: u.host, model: body.model });
    if (u.host === 'bad.example') {
      return new Response(JSON.stringify({ error: { message: 'model_not_found: unknown model' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-ok',
        model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'recovered' } }],
        usage: {},
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const providers = new Map([
    ['bad', { baseUrl: 'https://bad.example/v1', token: 'bad', compat: 'openai' }],
    ['good', { baseUrl: 'https://good.example/v1', token: 'good', compat: 'openai' }],
  ]);
  const models = [
    { id: 'bad/m-bad', provider: 'bad', modelId: 'm-bad' },
    { id: 'good/m-good', provider: 'good', modelId: 'm-good' },
  ];
  const proxy = await startProxy({
    providers,
    defaultRoute: { provider: 'bad', modelId: 'm-bad' },
    haikuRoute: { provider: 'bad', modelId: 'm-bad' },
    models,
    stateEnv,
    fetchImpl,
  });
  t.after(() => proxy.close());
  const sid = '404f4040-4040-4040-8404-404040404040';
  const ok = await request(proxy.port, {
    body: {
      model: 'claude-code/bad/m-bad', stream: false, max_tokens: 16,
      tools: [{ name: 'Read', description: 'Read', input_schema: { type: 'object', properties: {} } }],
      metadata: { user_id: `user_abc_session_${sid}` },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json().content[0].text, 'recovered');
  assert.deepEqual(calls.map((c) => c.host), ['bad.example', 'good.example']);
  assert.equal(readSessionModel(sid, { env: stateEnv })?.model, 'claude-code/good/m-good');

  const cache2 = await mkdtemp(join(tmpdir(), 'ob-404-only-'));
  t.after(() => rm(cache2, { recursive: true, force: true }));
  const env2 = { XDG_CACHE_HOME: cache2 };
  const badOnly = await startProxy({
    providers: new Map([['bad', { baseUrl: 'https://bad.example/v1', token: 'bad', compat: 'openai' }]]),
    defaultRoute: { provider: 'bad', modelId: 'm-bad' },
    haikuRoute: { provider: 'bad', modelId: 'm-bad' },
    models: [{ id: 'bad/m-bad', provider: 'bad', modelId: 'm-bad' }],
    stateEnv: env2,
    fetchImpl,
  });
  t.after(() => badOnly.close());
  const sid2 = '404a404a-404a-404a-8404-404040404040';
  const fail = await request(badOnly.port, {
    body: {
      model: 'claude-code/bad/m-bad', stream: false, max_tokens: 16,
      tools: [{ name: 'Read', description: 'Read', input_schema: { type: 'object', properties: {} } }],
      metadata: { user_id: `user_abc_session_${sid2}` },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(fail.status, 404);
  assert.equal(readSessionModel(sid2, { env: env2 }), null, 'a failed model route is never persisted as a session pin');
});

test('cli resume modes: bare --resume omits model seed, -m overrides resume, and --resume <id> seeds haiku env', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-cli-resume-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheHome = join(home, 'cache');
  const dataHome = join(home, 'data');
  const configHome = join(home, 'config');
  const binDir = join(home, 'bin');
  await mkdir(join(dataHome, 'opencode'), { recursive: true });
  await mkdir(join(configHome, 'opencode'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    join(dataHome, 'opencode', 'auth.json'),
    JSON.stringify({
      opencode: { type: 'api', key: 'oc_sk_test_1234567890' },
      google: { type: 'api', key: 'goog-test-1234567890' },
    }),
  );
  await writeFile(join(configHome, 'opencode', 'opencode.json'), JSON.stringify({
    model: 'opencode/big-pickle',
    provider: { google: { models: { 'gemini-2.5-pro': { limit: { context: 16384 } } } } },
  }));

  const opencodeJs = join(home, 'fake-opencode.mjs');
  await writeFile(
    opencodeJs,
    [
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) { console.log('2.5.1'); process.exit(0); }",
      "if (args[0] === 'models') { console.log('opencode/big-pickle'); console.log('google/gemini-2.5-pro'); process.exit(0); }",
      'process.exit(0);',
    ].join('\n'),
  );
  const claudeJs = join(home, 'fake-claude.mjs');
  await writeFile(
    claudeJs,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      'const si = args.indexOf("--settings");',
      'const settings = si >= 0 && args[si + 1] ? JSON.parse(readFileSync(args[si + 1], "utf8")) : null;',
      'writeFileSync(process.env.FAKE_OUT, JSON.stringify({ args, settings, env: { model: process.env.ANTHROPIC_MODEL, defaultModel: process.env.ANTHROPIC_DEFAULT_MODEL, sonnet: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL, haiku: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, maxContext: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, disable1m: process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT } }));',
      'process.exit(0);',
    ].join('\n'),
  );
  const writeShim = async (name, jsPath) => {
    if (process.platform === 'win32') {
      const shim = join(binDir, `${name}.cmd`);
      await writeFile(shim, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
      return shim;
    }
    const shim = join(binDir, name);
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    await chmod(shim, 0o755);
    return shim;
  };
  await writeShim('opencode', opencodeJs);
  const claudeShim = await writeShim('claude', claudeJs);

  const sid = 'ffff6666-6666-4666-8666-666666666666';
  rememberSessionModel({ sessionId: sid, provider: 'google', modelId: 'gemini-2.5-pro', env: { XDG_CACHE_HOME: cacheHome } });

  const outFile = join(home, 'out.json');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    CLAUDE_PATH: claudeShim,
    FAKE_OUT: outFile,
  };

  // Bare --resume: isolated settings file has no model key so Claude Code isn't forced onto default.
  const bare = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(bare.status, 0, bare.stderr);
  const bareData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.equal(bareData.settings.model, undefined);
  assert.ok(bareData.settings.statusLine?.command?.includes('/s/'));
  assert.ok(!bareData.args.includes('--model'));
  assert.equal(bareData.env.model, undefined);
  assert.equal(bareData.env.defaultModel, 'claude-code/opencode/big-pickle');

  // Explicit --resume <id>: seeds settings AND haiku env with the restored session model.
  const explicitResume = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '--resume', sid, '-p', 'hi'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(explicitResume.status, 0, explicitResume.stderr);
  const expData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.equal(expData.settings.model, 'claude-code/google/gemini-2.5-pro');
  assert.ok(expData.settings.statusLine?.command?.includes('/s/'));
  assert.equal(expData.env.model, undefined, 'explicit resume does not lock ANTHROPIC_MODEL');
  assert.equal(expData.env.defaultModel, 'claude-code/google/gemini-2.5-pro');
  assert.equal(expData.env.sonnet, 'claude-code/google/gemini-2.5-pro');
  assert.equal(expData.env.haiku, 'claude-code/google/gemini-2.5-pro');

  // Explicit openbridge -m overrides --resume <id>.
  const override = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), '-m', 'opencode/big-pickle', 'claude', '--resume', sid, '-p', 'hi'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(override.status, 0, override.stderr);
  const ovrData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.equal(ovrData.settings.model, 'claude-code/opencode/big-pickle');
  assert.ok(ovrData.settings.statusLine?.command?.includes('/s/'));
  assert.equal(ovrData.env.model, 'claude-code/opencode/big-pickle');
  assert.equal(ovrData.env.defaultModel, 'claude-code/opencode/big-pickle');

  // A saved preferred default from state is used for the next fresh launch,
  // without putting `model` into --settings (so Claude's /model still wins).
  rememberModelSelection({ provider: 'google', modelId: 'gemini-2.5-pro', env: { XDG_CACHE_HOME: cacheHome } });
  await rm(outFile, { force: true });
  const savedFresh = spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), 'claude', '-p', 'hi'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(savedFresh.status, 0, savedFresh.stderr);
  const savedFreshData = JSON.parse(await readFile(outFile, 'utf8'));
  assert.equal(savedFreshData.settings.model, undefined, 'fresh modern launch does not override /model with --settings');
  assert.ok(savedFreshData.settings.statusLine?.command?.includes('/s/'));
  assert.ok(!savedFreshData.args.includes('--model'));
  assert.equal(savedFreshData.env.model, undefined, 'fresh launch does not lock ANTHROPIC_MODEL');
  assert.equal(savedFreshData.env.defaultModel, 'claude-code/google/gemini-2.5-pro');
  assert.equal(savedFreshData.env.sonnet, 'claude-code/google/gemini-2.5-pro');
  assert.equal(savedFreshData.env.maxContext, '16384', 'route context is forwarded to Claude Code');
  assert.equal(savedFreshData.env.disable1m, '1', 'sub-1M routes disable Claude Code 1M context assumptions');
});
test('anthropicToOpenai: mixed tool_result and text in a user turn places tool messages before user message', () => {
  const out = anthropicToOpenai(
    {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' },
            { type: 'text', text: '<system-reminder>continue</system-reminder>' },
          ],
        },
      ],
    },
    { model: 'zen-main', haikuModel: 'zen-haiku' },
  );
  assert.equal(out.messages.length, 3);
  assert.equal(out.messages[0].role, 'assistant');
  assert.equal(out.messages[1].role, 'tool');
  assert.equal(out.messages[1].tool_call_id, 'toolu_1');
  assert.equal(out.messages[1].content, 'file body');
  assert.equal(out.messages[2].role, 'user');
  assert.equal(out.messages[2].content, '<system-reminder>continue</system-reminder>');
});

test('config precedence & JSONC: XDG_CONFIG_HOME overrides ~/.config and trailing commas preserve string literals', async (t) => {
  const home = await makeHome(t, {
    config: { model: 'opencode/lower-precedence', small_model: 'opencode/small-low' },
  });
  const xdg = await mkdtemp(join(tmpdir(), 'ob-xdg-cfg-'));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  const xdgConfigDir = join(xdg, 'config');
  await mkdir(join(xdgConfigDir, 'opencode'), { recursive: true });
  const jsoncPath = join(xdgConfigDir, 'opencode', 'opencode.jsonc');
  await writeFile(
    jsoncPath,
    [
      '{',
      '  // XDG config must win over ~/.config',
      '  "model": "google/gemini-2.5-pro",',
      '  "provider": {',
      '    "custom": {',
      '      "name": "Bob\'s,}",',
      '    },',
      '  },',
      '}',
    ].join('\n'),
  );

  const parsed = readJsoncFile(jsoncPath);
  assert.equal(parsed.model, 'google/gemini-2.5-pro');
  assert.equal(parsed.provider.custom.name, "Bob's,}", 'trailing comma inside string literal stays intact');

  const d = findOpenCode({
    homedir: home,
    env: { XDG_CONFIG_HOME: xdgConfigDir },
    platform: 'linux',
    cwd: home,
  });
  assert.equal(d.config.model, 'google/gemini-2.5-pro', 'XDG_CONFIG_HOME overrides ~/.config');
  assert.equal(d.config.small_model, 'opencode/small-low', 'lower-precedence keys not overridden still merge');
  assert.equal(d.configPath, jsoncPath, 'configPath points to the highest-precedence config file');
});

test('discovery: UTF-8 BOM is accepted in auth, models cache, and JSONC config files', async (t) => {
  const bom = '\uFEFF';
  const home = await makeHome(t, {
    auth: `${bom}${JSON.stringify({ opencode: { type: 'api', key: 'oc_sk_bom' } })}`,
    models: `${bom}${JSON.stringify({ opencode: { id: 'opencode', models: {} } })}`,
  });
  assert.equal(readJsonFile(join(home, '.local', 'share', 'opencode', 'auth.json')).opencode.key, 'oc_sk_bom');
  assert.equal(readJsonFile(join(home, '.cache', 'opencode', 'models.json')).opencode.id, 'opencode');

  const configDir = join(home, '.config', 'opencode');
  await mkdir(configDir, { recursive: true });
  const jsoncPath = join(configDir, 'opencode.jsonc');
  await writeFile(jsoncPath, `${bom}{\n  // comment\n  "model": "google/gemini-2.5-pro",\n}\n`);
  assert.equal(readJsoncFile(jsoncPath).model, 'google/gemini-2.5-pro');
  const loaded = loadOpenCodeConfigs({ homedir: home, env: {}, platform: 'linux', cwd: home });
  assert.equal(loaded.config.model, 'google/gemini-2.5-pro');
  assert.deepEqual(loaded.errors, []);

  // A BOM does not excuse genuinely malformed JSONC: it is still reported.
  await writeFile(jsoncPath, `${bom}{ "model": }`);
  const malformed = loadOpenCodeConfigs({ homedir: home, env: {}, platform: 'linux', cwd: home });
  assert.equal(malformed.errors.length, 1);
  assert.equal(malformed.errors[0].path, jsoncPath);
  assert.equal(readJsonFile(join(home, '.local', 'share', 'opencode', 'auth.json')).opencode.key, 'oc_sk_bom');

  // State reads and async updates also tolerate a leading BOM.
  const stateEnv = { XDG_CACHE_HOME: join(home, '.cache') };
  const stateOpts = { homedir: home, env: stateEnv, platform: 'linux' };
  const statePath = join(home, '.cache', 'openbridge', 'state.json');
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${bom}${JSON.stringify({ revision: 1, sessions: { 'sess-bom': { model: 'claude-code/opencode/big-pickle' } } })}`);
  assert.equal(readOpenbridgeState(stateOpts).sessions['sess-bom'].model, 'claude-code/opencode/big-pickle');
  assert.equal((await readSessionModelAsync('sess-bom', stateOpts)).model, 'claude-code/opencode/big-pickle');
  assert.equal(await updateOpenbridgeStateAsync((state) => ({ ...state, asyncFlag: true }), stateOpts), true);
  assert.equal(readOpenbridgeState(stateOpts).asyncFlag, true);
  assert.equal(readOpenbridgeState(stateOpts).sessions['sess-bom'].model, 'claude-code/opencode/big-pickle');
});

test('discovery: corrupt earlier auth and models candidates fall back to valid later files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openbridge-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const dataLater = join(root, 'data-later');
  const cacheFirst = join(root, 'cache-first');
  await mkdir(join(dataLater, 'opencode'), { recursive: true });
  await mkdir(join(cacheFirst, 'opencode'), { recursive: true });

  const corruptAuth = join(root, 'corrupt-auth.json');
  const validAuth = join(dataLater, 'opencode', 'auth.json');
  await writeFile(corruptAuth, '{"opencode": ');
  await writeFile(validAuth, JSON.stringify({ opencode: { type: 'api', key: 'valid-fallback-auth-key' } }));

  const authDiscovery = findOpenCode({
    homedir: home,
    env: { OPENCODE_AUTH_JSON: corruptAuth, XDG_DATA_HOME: dataLater },
    platform: 'linux',
    cwd: root,
  });
  assert.equal(authDiscovery.authPath, validAuth);
  assert.equal(authDiscovery.auth.opencode.key, 'valid-fallback-auth-key');

  const corruptModels = join(cacheFirst, 'opencode', 'models.json');
  const validModels = join(dataLater, 'opencode', 'models.json');
  await writeFile(corruptModels, '{"opencode": ');
  await writeFile(validModels, JSON.stringify({ opencode: { id: 'opencode', models: { m1: { id: 'm1' } } } }));

  const modelsDiscovery = findOpenCode({
    homedir: home,
    env: { XDG_CACHE_HOME: cacheFirst, XDG_DATA_HOME: dataLater },
    platform: 'linux',
    cwd: root,
  });
  assert.equal(modelsDiscovery.modelsPath, validModels);
  assert.equal(modelsDiscovery.modelsCache.opencode.id, 'opencode');

  // With no valid fallback, retain the corrupt candidate path for diagnostics.
  const onlyCorrupt = findOpenCode({
    homedir: home,
    env: { OPENCODE_AUTH_JSON: corruptAuth, OPENCODE_MODELS_PATH: corruptModels },
    platform: 'linux',
    cwd: root,
  });
  assert.equal(onlyCorrupt.authPath, corruptAuth);
  assert.deepEqual(onlyCorrupt.auth, {});
  assert.equal(onlyCorrupt.modelsPath, corruptModels);
  assert.equal(onlyCorrupt.modelsCache, null);
});

test('discovery: corrupt earlier opencode.db falls back to valid later database', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openbridge-db-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const dataFirst = join(root, 'data-first');
  const dataLater = join(root, 'data-later');
  await mkdir(join(dataFirst, 'opencode'), { recursive: true });
  await mkdir(join(dataLater, 'opencode'), { recursive: true });
  const corruptDb = join(dataFirst, 'opencode', 'opencode.db');
  const validDb = join(dataLater, 'opencode', 'opencode.db');
  await writeFile(corruptDb, 'not a sqlite database');
  await writeFile(validDb, 'fake valid sqlite placeholder');

  const opened = [];
  const loadSqlite = () => ({
    DatabaseSync: class {
      constructor(path) {
        opened.push(path);
        if (path === corruptDb) throw new Error('file is not a database');
      }
      prepare() {
        return { all: () => [{ integration_id: 'opencode', value: JSON.stringify({ type: 'api', key: 'valid-fallback-db-key' }) }] };
      }
      close() {}
    },
  });

  const discovery = findOpenCode({
    homedir: home,
    env: { XDG_DATA_HOME: dataFirst, OPENCODE_HOME: dataLater },
    platform: 'linux',
    cwd: root,
    loadSqlite,
  });
  assert.equal(discovery.dbPath, validDb);
  assert.equal(discovery.dbAuthStatus, 'ok');
  assert.equal(discovery.dbAuthError, null);
  assert.equal(discovery.authSources.opencode, 'db');
  assert.equal(discovery.auth.opencode.key, 'valid-fallback-db-key');
  assert.deepEqual(opened, [corruptDb, validDb]);

  // With no valid fallback, preserve the first corrupt DB path and parse error.
  const onlyCorrupt = findOpenCode({
    homedir: home,
    env: { XDG_DATA_HOME: dataFirst },
    platform: 'linux',
    cwd: root,
    loadSqlite,
  });
  assert.equal(onlyCorrupt.dbPath, corruptDb);
  assert.equal(onlyCorrupt.dbAuthStatus, 'parse-error');
  assert.match(onlyCorrupt.dbAuthError, /file is not a database/);
});

test('cli & runner: -r=<id> sets resume mode, missing/empty flag values emit clean usage errors, malformed model URI returns 400', async (t) => {
  assert.equal(hasResumeFlag(['-r=11111111-1111-4111-8111-111111111111']), true);
  assert.equal(hasResumeFlag(['--resume=abc']), true);
  assert.equal(hasResumeFlag(['-p', 'hi']), false);

  for (const flag of ['--provider', '-p', '--model', '-m', '--haiku-model']) {
    assert.throws(() => parseCli([flag, '--list']), (err) => err.usageError === true && /requires a value/.test(err.message), `${flag} rejects a following option token`);
  }
  assert.throws(() => parseCli(['--model=']), (err) => err.usageError === true && /requires a value/.test(err.message));
  assert.throws(() => parseCli(['--provider=']), (err) => err.usageError === true && /requires a value/.test(err.message));

  const cli = join(PROJECT_ROOT, 'bin', 'cli.js');
  const missingVal = spawnSync(process.execPath, [cli, '--provider'], { encoding: 'utf8' });
  assert.equal(missingVal.status, 1);
  assert.match(missingVal.stderr, /Flag --provider requires a value/);
  assert.doesNotMatch(missingVal.stderr, /unexpected error|node:internal/);

  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({ baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', model: 'm' });
  t.after(() => proxy.close());
  const badUri = await request(proxy.port, { method: 'GET', path: '/v1/models/%E0%A4%A', body: undefined });
  assert.equal(badUri.status, 400);
  assert.equal(badUri.json().error.type, 'invalid_request_error');
});

test('collectSseToOpenai & serve lifecycle: supports message.content, reasoning field, error frames, and drains logs after startup', async (t) => {
  const fromMsg = collectSseToOpenai(
    sse({ model: 'm1', choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }) +
      sse({ model: 'm1', choices: [{ index: 0, message: { role: 'assistant', content: 'world' }, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n',
  );
  assert.equal(fromMsg.choices[0].message.content, 'Hello world');

  const fromReasoning = collectSseToOpenai(
    sse({ model: 'r1', choices: [{ index: 0, delta: { reasoning_content: 'thought answer' }, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n',
  );
  assert.equal(fromReasoning.choices[0].message.content, null);
  assert.equal(fromReasoning.choices[0].message.reasoning_content, 'thought answer');

  const fromLegacy = collectSseToOpenai(
    sse({ model: 'r1', choices: [{ index: 0, delta: { function_call: { name: 'look', arguments: '{\"q\":' } } }] }) +
      sse({ model: 'r1', choices: [{ index: 0, delta: { function_call: { arguments: '\"x\"}' } }, finish_reason: 'function_call' }] }) +
      'data: [DONE]\n\n',
  );
  assert.equal(fromLegacy.choices[0].finish_reason, 'function_call');
  assert.deepEqual(fromLegacy.choices[0].message.tool_calls, [
    { id: 'call_0', type: 'function', function: { name: 'look', arguments: '{"q":"x"}' } },
  ]);

  assert.throws(
    () => collectSseToOpenai(sse({ error: { message: 'lane boom' } }) + 'data: [DONE]\n\n'),
    /lane boom/,
  );

  // Direct non-stream upstream errors return a structured Anthropic error.
  const errLane = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream choked' } }));
    });
  });
  t.after(() => errLane.close());
  const proxy = await startProxy({
    providers: new Map([['zenmock', { baseUrl: `http://127.0.0.1:${portOf(errLane)}`, token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'zenmock', modelId: 'big-pickle' },
    models: [{ id: 'zenmock/big-pickle', provider: 'zenmock', modelId: 'big-pickle', free: true }],
  });
  t.after(() => proxy.close());
  const nonStreamErr = await request(proxy.port, {
    body: { model: 'claude-code/zenmock/big-pickle', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(nonStreamErr.status, 502);
  assert.match(nonStreamErr.json().error.message, /upstream choked/);

  // startOpencodeServer keeps draining stdout/stderr after readiness and
  // records the exit event plus a bounded stderr tail.
  const fakeChild = new EventEmitter();
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  fakeChild.pid = 99999;
  fakeChild.exitCode = 0;
  const serverPromise = startOpencodeServer({
    binary: 'opencode',
    spawnImpl: () => {
      queueMicrotask(() => {
        fakeChild.stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:41234\nserver password secret\n'));
      });
      return fakeChild;
    },
  });
  const srv = await serverPromise;
  assert.equal(srv.url, 'http://127.0.0.1:41234');
  assert.equal(srv.pid, 99999);
  assert.equal(srv.exited, false);
  assert.ok(fakeChild.stdout.listenerCount('data') >= 1, 'stdout stays attached to drain --print-logs output');
  assert.ok(fakeChild.stderr.listenerCount('data') >= 1, 'stderr stays attached to drain --print-logs output');
  // Post-readiness logs are drained without throwing; stderr keeps a bounded tail.
  fakeChild.stdout.emit('data', Buffer.from('late stdout log line\n'));
  fakeChild.stderr.emit('data', Buffer.from('late stderr diagnostic\n'));
  assert.match(srv.stderrTail, /late stderr diagnostic/);
  fakeChild.stderr.emit('data', Buffer.from('x'.repeat(5000)));
  assert.ok(srv.stderrTail.length <= 4096, 'stderr tail stays bounded');
  // A live exit listener records code/signal/stderr and notifies onExit.
  let exitEvent = null;
  const unsub = srv.onExit((ev) => { exitEvent = ev; });
  assert.equal(typeof unsub, 'function');
  fakeChild.emit('exit', 7, 'SIGTERM');
  assert.equal(srv.exited, true);
  assert.equal(srv.exitCode, 7);
  assert.equal(srv.exitSignal, 'SIGTERM');
  assert.ok(exitEvent);
  assert.equal(exitEvent.code, 7);
  assert.equal(exitEvent.signal, 'SIGTERM');
  assert.ok(exitEvent.stderrTail.length <= 4096);
  let lateCalled = false;
  srv.onExit(() => { lateCalled = true; });
  assert.equal(lateCalled, true, 'onExit registered after exit fires immediately');

  // serveChat accepts bare-array /message responses too.
  const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'big-pickle',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    pollMs: 1,
    timeoutMs: 2000,
    fetchImpl: async (url, init = {}) => {
      const p = new URL(url).pathname;
      const m = init.method || 'GET';
      if (p === '/api/session' && m === 'POST') return json({ id: 'ses_arr' });
      if (p.endsWith('/permission')) return json([]);
      if (p.endsWith('/message') && m === 'GET') {
        return json([{ type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'array ok' }] }]);
      }
      return json({});
    },
  });
  assert.equal(answer.text, 'array ok');
});

test('cli: --list avoids negative skipped count, logs with --verbose, and honors OPENBRIDGE_SYNC_TIMEOUT_MS', async (t) => {
  let delayMs = 0;
  const server = await startServer((req, res) => {
    const provider = req.url.split('/')[1];
    if (provider === 'slow-prov' && delayMs > 0) {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'slow-model' }] }));
        }
      }, delayMs);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: `${provider}-one` }, { id: `${provider}-two` }] }));
  });
  t.after(() => server.close());

  const home = await makeHome(t, {
    config: {
      provider: {
        alpha: { options: { baseURL: `http://127.0.0.1:${portOf(server)}/alpha/v1`, apiKey: 'fixture-only' } },
        'slow-prov': {
          options: { baseURL: `http://127.0.0.1:${portOf(server)}/slow-prov/v1`, apiKey: 'fixture-only' },
          models: { 'fallback-model': { name: 'Fallback Model' } },
        },
      },
      model: 'alpha/alpha-one',
    },
  });
  const binDir = join(home, 'bin');
  await mkdir(binDir);
  const fake = join(home, 'fake-opencode.cjs');
  await writeFile(fake, `
    if (process.argv[2] === 'models') console.log('alpha/alpha-one\\nunsupported-proto/only-cli');
    else if (process.argv[2] === '--version') console.log('2.5.1');
  `);
  const shim = join(binDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);

  const sys32 = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '';
  const baseEnv = {
    PATH: sys32 ? `${binDir};${sys32}` : binDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec || process.env.COMSPEC ? { ComSpec: process.env.ComSpec || process.env.COMSPEC } : {}),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
  const run = (extraEnv, ...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      cwd: home, env: { ...baseEnv, ...extraEnv }, timeout: 12000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });

  // Case 1: sync.models (alpha-one + slow-prov's 2 models = 3) > cliModels (2),
  // while 1 CLI model (unsupported-proto/only-cli) is not routable.
  const res = await run({}, '--list', '--verbose');
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /Model source:[^\n]*-\d+/);
  assert.match(res.stdout, /Model source: opencode models \(2 ids\), 1 not routable here, 3 added from provider cache/, `STDERR:\n${res.stderr}`);
  assert.match(res.stderr, /\[openbridge\].*not routable here/);

  // Case 2: OPENBRIDGE_SYNC_TIMEOUT_MS cuts off slow live /models and falls back to config.
  delayMs = 800;
  const timedOut = await run({ OPENBRIDGE_SYNC_TIMEOUT_MS: '60' }, '--list', '--verbose');
  assert.equal(timedOut.status, 0, timedOut.stderr);
  assert.match(timedOut.stdout, /slow-prov \(connected\) — 1 models \(cache\)/);
  assert.match(timedOut.stdout, /Model source: opencode models \(2 ids\), 1 not routable here, 1 added from provider cache/);
});

// ---------------------------------------------------------------------------
// Free-lane quota refusal, serve lifecycle/restart, and per-plan timeouts
// ---------------------------------------------------------------------------

const QUOTA_LIMIT_MESSAGE =
  'Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go?utm_source=gateway&utm_medium=refusal&utm_campaign=free-limit';

function jsonReply(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('genuine serve 429: returns rate_limit_error with integer retry-after, reset time, honest wording, and no Go upsell', async (t) => {
  const urls = [];
  let ensureCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    urls.push(`${u.host}${u.pathname}`);
    if (u.host !== 'serve.test') return new Response('unexpected', { status: 500 });
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_quota' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission')) return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [
          {
            type: 'idle',
            outcome: 'failed',
            time: { created: 3 },
            error: {
              type: 'provider.free-limit',
              message: QUOTA_LIMIT_MESSAGE,
              status: 429,
              retryAfterMs: 4200000,
            },
          },
          {
            type: 'assistant',
            time: { created: 1, completed: 2 },
            content: [],
          },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return jsonReply({}, 404);
  };
  const logs = [];
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_x', compat: 'openai', integrationID: 'opencode' }],
      ['other', { baseUrl: 'https://other.test/v1', token: 'tok-other', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
      { id: 'other/other-model', provider: 'other', modelId: 'other-model' },
    ],
    ensureServe: async () => {
      ensureCalls += 1;
      return { url: 'http://serve.test', password: 'pw', pid: 4242, exited: false, close() {} };
    },
    logger: (m) => logs.push(m),
    fetchImpl,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'claude-code/opencode/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 429, res.raw);
  const body = res.json();
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'rate_limit_error');
  assert.equal(res.headers['retry-after'], '4200');
  assert.equal(res.headers['x-should-retry'], 'false');
  const msg = body.error.message;
  assert.match(msg, /OpenCode free tier temporarily rate-limited/);
  assert.match(msg, /resets at \d{4}-\d{2}-\d{2}T/);
  assert.match(msg, /Free usage limit reached/);
  assert.match(msg, /Try another connected provider with \/model or wait for the reset/);
  assert.doesNotMatch(msg, /OpenCode Go|subscribe|opencode\.ai\/go/i);
  assert.equal(ensureCalls, 1);
  assert.ok(!urls.some((u) => u.startsWith('other.test')), 'quota refusal must not enter auth failover');
});

test('serve cache: stale server restarts once, a late old exit never clears a newer server, and a real exit clears the cache', async (t) => {
  const urls = [];
  const started = [];
  const logs = [];
  const makeFacade = (index) => {
    const listeners = new Set();
    const srv = {
      url: `http://serve${index}.test`,
      password: 'pw',
      pid: 500 + index,
      exited: false,
      exitCode: null,
      exitSignal: null,
      stderrTail: '',
      closed: false,
      onExit(fn) {
        if (srv.exited) {
          fn({ code: srv.exitCode, signal: srv.exitSignal, stderrTail: srv.stderrTail });
          return () => {};
        }
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      close() {
        srv.closed = true;
      },
      triggerExit(code = 0, signal = null, tail = '') {
        if (srv.exited) return;
        srv.exited = true;
        srv.exitCode = code;
        srv.exitSignal = signal;
        srv.stderrTail = tail;
        for (const fn of [...listeners]) {
          listeners.delete(fn);
          fn({ code, signal, stderrTail: tail });
        }
      },
    };
    return srv;
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    urls.push(`${u.host}${u.pathname}`);
    if (u.host === 'inference.test') {
      return jsonReply({ type: 'error', error: { type: 'internal', message: 'gateway busy' } }, 503);
    }
    if (u.host === 'serve1.test') {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }
    if (u.host.startsWith('serve')) {
      if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: `ses_${u.host}` } });
      if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
      if (u.pathname.endsWith('/permission')) return jsonReply({ data: [] });
      if (u.pathname.endsWith('/message') && method === 'GET') {
        return jsonReply({
          data: [
            {
              type: 'assistant',
              time: { created: 1, completed: 2 },
              content: [{ type: 'text', text: `bridge reply from ${u.host}` }],
            },
          ],
        });
      }
      if (method === 'DELETE') return jsonReply({});
      if (method === 'GET' && u.pathname.startsWith('/api/session/ses_')) return jsonReply({ data: { status: 'idle' } });
      return jsonReply({}, 404);
    }
    return new Response('unexpected', { status: 500 });
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    startOpencodeServerImpl: async () => {
      const srv = makeFacade(started.length + 1);
      started.push(srv);
      return srv;
    },
    logger: (m) => logs.push(m),
    fetchImpl,
  });
  t.after(() => proxy.close());
  const ask = () =>
    request(proxy.port, {
      body: { model: 'claude-code/opencode/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });

  // First request: serve1 connection fails -> invalidate, spawn serve2, retry once, succeed.
  const first = await ask();
  assert.equal(first.status, 200, first.raw);
  assert.equal(first.json().content[0].text, 'bridge reply from serve2.test');
  assert.equal(started.length, 2);
  assert.equal(started[0].closed, true, 'stale server is closed on invalidation');
  assert.equal(started[1].closed, false);
  assert.ok(logs.some((l) => /pid 501/.test(l) && /ECONNREFUSED/.test(l) && /restarting local opencode serve once/.test(l)));
  assert.equal(urls.filter((u) => u === 'serve1.test/api/session').length, 1);
  assert.equal(urls.filter((u) => u === 'serve2.test/api/session').length, 1);

  // A late exit event from the old child must not clear the newer cached server.
  started[0].triggerExit(0);
  const second = await ask();
  assert.equal(second.status, 200, second.raw);
  assert.equal(second.json().content[0].text, 'bridge reply from serve2.test');
  assert.equal(started.length, 2, 'cached serve2 is reused after stale serve1 exit');
  assert.equal(urls.filter((u) => u === 'serve2.test/api/session').length, 2);

  // A real exit of the cached server clears the cache automatically.
  started[1].triggerExit(1, null, 'fatal tail\n');
  const third = await ask();
  assert.equal(third.status, 200, third.raw);
  assert.equal(third.json().content[0].text, 'bridge reply from serve3.test');
  assert.equal(started.length, 3, 'exited server is replaced on the next request');
});

test('serveChat: preserves fetch cause codes, bounds hung requests, and cleans up sessions after errors', async () => {
  // 1) A connection error surfaces ECONNREFUSED instead of bare "fetch failed".
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      requestTimeoutMs: 1000,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
      },
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_UNREACHABLE');
      assert.equal(err.causeCode, 'ECONNREFUSED');
      assert.match(err.message, /ECONNREFUSED/);
      assert.match(err.message, /connect ECONNREFUSED/);
      return true;
    },
  );

  // 2) A hung /api/session call aborts within the per-request timeout.
  let seenSignal = null;
  const hungFetch = (url, init = {}) =>
    new Promise((resolve, reject) => {
      seenSignal = init.signal;
      if (init.signal) init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  const t0 = Date.now();
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      requestTimeoutMs: 30,
      fetchImpl: hungFetch,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_REQUEST_TIMEOUT');
      assert.match(err.message, /timed out after 30ms/);
      return true;
    },
  );
  assert.ok(seenSignal && seenSignal.aborted, 'per-request AbortSignal was aborted');
  assert.ok(Date.now() - t0 < 1000, 'request returned bounded by the per-request timeout');

  // 3) A failure after session creation still runs a bounded DELETE cleanup.
  const calls = [];
  const cleanupFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_cleanup' } });
    if (u.pathname.endsWith('/model')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/prompt')) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      requestTimeoutMs: 1000,
      deleteTimeoutMs: 1000,
      fetchImpl: cleanupFetch,
    }),
    /ECONNRESET/,
  );
  assert.ok(calls.includes('DELETE /api/session/ses_cleanup'), `session cleanup ran: ${calls.join(', ')}`);
});

test('direct route uses a fresh AbortSignal that is not left aborted after completion', async (t) => {
  const signals = [];
  const fetchImpl = async (url, init = {}) => {
    signals.push({ host: new URL(url).host, signal: init.signal });
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'direct ok' } }], usage: {} }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const proxy = await startProxy({
    providers: new Map([['zenmock', { baseUrl: 'https://zen.test/v1', token: 'zen-key', compat: 'openai' }]]),
    defaultRoute: { provider: 'zenmock', modelId: 'iceman-free' },
    models: [{ id: 'zenmock/iceman-free', provider: 'zenmock', modelId: 'iceman-free', free: true }],
    fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: { model: 'claude-code/zenmock/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.json().content[0].text, 'direct ok');
  assert.equal(signals.length, 1);
  assert.ok(signals[0].signal instanceof AbortSignal);
  assert.equal(signals[0].signal.aborted, false);
});

test('quota refusals on direct providers become 429 rate_limit_error with honest wording and no Go upsell', async (t) => {
  const cases = [
    { status: 429, type: 'FreeUsageLimitError', message: 'Free usage limit reached.', expectStatus: 429, expectType: 'rate_limit_error' },
    { status: 403, type: 'QuotaExceeded', message: 'daily quota exceeded', expectStatus: 429, expectType: 'rate_limit_error' },
    { status: 429, type: 'OtherError', message: 'Free usage limit reached.', expectStatus: 429, expectType: 'rate_limit_error' },
  ];
  for (const c of cases) {
    const lane = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(c.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: c.type, message: c.message } }));
      });
    });
    t.after(() => lane.close());
    const proxy = await startProxy({
      providers: new Map([['zenmock', { baseUrl: `http://127.0.0.1:${portOf(lane)}`, token: 'zen-key', compat: 'openai' }]]),
      defaultRoute: { provider: 'zenmock', modelId: 'iceman-free' },
      models: [{ id: 'zenmock/iceman-free', provider: 'zenmock', modelId: 'iceman-free', free: true }],
    });
    t.after(() => proxy.close());
    const res = await request(proxy.port, {
      body: { model: 'claude-code/zenmock/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(res.status, c.expectStatus, `${c.type}: ${res.raw}`);
    assert.equal(res.json().error.type, c.expectType);
    assert.match(res.json().error.message, /temporarily rate-limited/);
    assert.match(res.json().error.message, /try another connected provider with \/model or wait for the reset/i);
    assert.doesNotMatch(res.json().error.message, /OpenCode Go|opencode\.ai\/go/i);
    assert.equal(res.headers['x-should-retry'], 'false', `${c.type} is marked non-retryable`);
  }
});

// ---------------------------------------------------------------------------
// Regression: serveChat ordering, v2.6.0 `idle` terminal states, free-lane
// cooldown, error attribution, and serve lifecycle races.
// ---------------------------------------------------------------------------

/** Build a fetch mock that serves one fixed /message list per poll. */
function serveMock({ lists, extra = null }) {
  const calls = [];
  let index = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (extra) {
      const hit = await extra({ u, method, init, calls });
      if (hit) return hit;
    }
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_x' } });
    if (u.pathname === '/api/session/ses_x' && method === 'GET') return jsonReply({ data: { id: 'ses_x' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      const list = lists[Math.min(index, lists.length - 1)];
      index += 1;
      return jsonReply({ data: list });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls, polls: () => index };
}

const SESSION_BODY = { messages: [{ role: 'user', content: 'hi' }] };

test('serveChat: v2.6.0 newest-first multi-step list returns the newest assistant text immediately', async () => {
  // Real v2.6.0 wire order: idle -> newest assistant -> oldest empty -> user.
  const list = [
    { type: 'idle', outcome: 'succeeded' },
    { type: 'assistant', time: { created: 30, completed: 31 }, content: [{ type: 'text', text: 'Final' }] },
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [] },
    { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
  ];
  const mock = serveMock({ lists: [list] });
  const started = Date.now();
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'Final', 'newest assistant text wins, not the oldest empty step');
  assert.ok(Date.now() - started < 2000, 'answered on the first poll instead of timing out');
});

test('serveChat: legacy oldest-first lists still work and return the newest assistant text', async () => {
  const list = [
    { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [] },
    { type: 'assistant', time: { created: 30, completed: 31 }, content: [{ type: 'text', text: 'Legacy final' }] },
    { type: 'idle', outcome: 'succeeded' },
  ];
  const mock = serveMock({ lists: [list] });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'Legacy final');
});

test('serveChat: idle outcome failed/interrupted stops polling immediately and surfaces idle.error', async () => {
  for (const [outcome, code] of [
    ['failed', 'SERVE_RUN_FAILED'],
    ['interrupted', 'SERVE_RUN_INTERRUPTED'],
  ]) {
    const list = [
      {
        type: 'idle',
        outcome,
        error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.', status: 429, retryAfterMs: 45000 },
      },
      { type: 'assistant', time: { created: 30 }, content: [{ type: 'text', text: 'partial' }] },
      { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
    ];
    const mock = serveMock({ lists: [list] });
    const started = Date.now();
    await assert.rejects(
      serveChat({
        server: { url: 'http://serve.test', password: 'pw' },
        modelId: 'm',
        body: SESSION_BODY,
        fetchImpl: mock.fetchImpl,
        pollMs: 1,
        timeoutMs: 10000,
      }),
      (err) => {
        assert.equal(err.code, code, outcome);
        assert.equal(err.outcome, outcome);
        assert.equal(err.errorType, 'FreeUsageLimitError');
        assert.equal(err.errorStatus, 429);
        assert.equal(err.retryAfterMs, 45000);
        assert.match(err.message, /Free usage limit reached/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000, `${outcome} fails fast, not at the deadline`);
    assert.equal(mock.polls(), 1, `${outcome} stops polling after the terminal item`);
  }
});

test('serveChat: idle succeeded with empty assistant text fails fast instead of spinning', async () => {
  const list = [
    { type: 'idle', outcome: 'succeeded' },
    { type: 'assistant', time: { created: 30, completed: 31 }, content: [] },
    { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
  ];
  const mock = serveMock({ lists: [list] });
  const started = Date.now();
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: SESSION_BODY,
      fetchImpl: mock.fetchImpl,
      pollMs: 1,
      timeoutMs: 10000,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_EMPTY_ANSWER');
      assert.match(err.message, /without any assistant text/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000, 'empty answer fails fast');
});

test('serveChat: never spends a GET /api/session/{id} poll on a non-existent status field', async () => {
  const list = [
    { type: 'idle', outcome: 'succeeded' },
    { type: 'assistant', time: { created: 30, completed: 31 }, content: [{ type: 'text', text: 'ok' }] },
  ];
  const mock = serveMock({ lists: [list] });
  await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.ok(
    !mock.calls.includes('GET /api/session/ses_x'),
    `session metadata is not polled for status: ${mock.calls.join(', ')}`,
  );
});

test('serveChat: a pending tool permission is auto-rejected nonfatally and the run continues', async () => {
  let replied = null;
  let permissionSeen = false;
  const list = [
    { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'text', text: 'continued after reject' }] },
    { type: 'idle', outcome: 'succeeded' },
  ];
  const mock = serveMock({
    lists: [list],
    extra: ({ u, method, init }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET' && !permissionSeen) {
        permissionSeen = true;
        return jsonReply({ data: [{ id: 'per_1', action: 'shell', resources: ['echo hello'] }] });
      }
      if (/\/permission\/per_1\/reply$/.test(u.pathname) && method === 'POST') {
        replied = JSON.parse(init.body);
        return jsonReply({ data: {} });
      }
      return null;
    },
  });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.equal(answer.text, 'continued after reject');
  assert.equal(replied.decision, 'reject', 'the pending permission was auto-rejected');
  assert.match(replied.message, /disabled in this headless OpenBridge session/);
  assert.match(replied.message, /openbridge_|<openbridge_tool_call>/);
  assert.ok(mock.calls.includes('DELETE /api/session/ses_x'), 'cleanup still runs after a rejected internal tool');
});

test('serveChat: every ask permission action auto-rejects immediately without hanging', async () => {
  const askActions = [
    'browser', 'changed-files', 'edit', 'external_directory', 'glob', 'grep',
    'read', 'shell', 'skill', 'subagent', 'webfetch', 'websearch',
  ];
  for (const action of askActions) {
    let replied = null;
    let permissionSeen = false;
    const mock = serveMock({
      lists: [[
        { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'text', text: 'ok' }] },
        { type: 'idle', outcome: 'succeeded' },
      ]],
      extra: ({ u, method, init }) => {
        if (u.pathname === '/api/session/ses_x/permission' && method === 'GET' && !permissionSeen) {
          permissionSeen = true;
          return jsonReply({ data: [{ id: `per_${action}`, action }] });
        }
        if (u.pathname.endsWith('/reply') && method === 'POST') {
          replied = JSON.parse(init.body);
          return jsonReply({ data: {} });
        }
        return null;
      },
    });
    const started = Date.now();
    const answer = await serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: SESSION_BODY,
      fetchImpl: mock.fetchImpl,
      pollMs: 1,
      timeoutMs: 1000,
    });
    assert.equal(answer.text, 'ok', action);
    assert.equal(replied.decision, 'reject', action);
    assert.ok(typeof replied.message === 'string' && replied.message.length > 0, `${action} includes rejection feedback`);
    assert.ok(Date.now() - started < 500, `${action} auto-rejected immediately`);
  }
});

test('serveChat: repeated identical built-in edit rejects stop promptly with steering feedback', async () => {
  const replies = [];
  const list = [
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'text', text: 'working' }] },
  ];
  const mock = serveMock({
    lists: [list],
    extra: ({ u, method, init }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
        return jsonReply({ data: [{ id: 'per_edit', action: 'edit', resources: ['website/src/components/ui/openbridge-landing.tsx'] }] });
      }
      if (u.pathname.endsWith('/reply') && method === 'POST') {
        replies.push(JSON.parse(init.body));
        return jsonReply({ data: {} });
      }
      return null;
    },
  });
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { ...SESSION_BODY, tools: [{ name: 'Read' }, { name: 'Edit' }] },
      fetchImpl: mock.fetchImpl,
      pollMs: 1,
      timeoutMs: 2000,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_PERMISSION_REJECTED');
      assert.match(err.message, /repeated the same internal tool request 2 times/);
      assert.match(err.hint, /edit \(website\/src\/components\/ui\/openbridge-landing\.tsx\)/);
      return true;
    },
  );
  assert.equal(replies.length, 2, 'stops after two identical rejections, not six');
  for (const reply of replies) {
    assert.equal(reply.decision, 'reject');
    assert.match(reply.message, /Edit/);
    assert.match(reply.message, /plan mode/);
  }
  assert.ok(mock.calls.includes('DELETE /api/session/ses_x'), 'cleanup still runs');
});

test('buildServePrompt includes Windows Git Bash and Read-tool steering without exceeding the budget', () => {
  const prompt = anthropicPromptText({
    system: 'You are Claude Code.',
    tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
    messages: [{ role: 'user', content: 'Upgrade the website only plan now do not edit any files.' }],
  });
  if (process.platform === 'win32') {
    assert.match(prompt, /Git Bash/);
    assert.match(prompt, /never use PowerShell/i);
    assert.match(prompt, /Prefer Claude Code Read\/Glob\/Grep/i);
  }
  assert.ok(prompt.length <= 64000);
});

test('serveChat: built-in skill permission translates only when Skill is declared and rejects with SKILL.md steering otherwise', async () => {
  const list = [
    { type: 'assistant', time: { created: 20 }, content: [{ type: 'tool', tool: 'skill', state: { status: 'pending', input: { name: 'frontend-design' } } }] },
  ];
  let replied = null;
  const mock = serveMock({
    lists: [list],
    extra: ({ u, method, init }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
        return jsonReply({ data: [{ id: 'per_skill', action: 'skill', resources: ['frontend-design'] }] });
      }
      if (u.pathname.endsWith('/reply') && method === 'POST') {
        replied = JSON.parse(init.body);
        return jsonReply({ data: {} });
      }
      return null;
    },
  });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'use skill' }], tools: [{ name: 'Skill' }, { name: 'Read' }] },
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.equal(replied.decision, 'reject');
  assert.equal(answer.toolCalls[0].name, 'Skill');
  assert.deepEqual(answer.toolCalls[0].input, { skill: 'frontend-design' });

  let undeclared = null;
  const noSkillMock = serveMock({
    lists: [list],
    extra: ({ u, method, init }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
        return jsonReply({ data: [{ id: 'per_skill', action: 'skill', resources: ['frontend-design'] }] });
      }
      if (u.pathname.endsWith('/reply') && method === 'POST') {
        undeclared = JSON.parse(init.body);
        return jsonReply({ data: {} });
      }
      return null;
    },
  });
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'use skill' }], tools: [{ name: 'Read' }] },
      fetchImpl: noSkillMock.fetchImpl,
      pollMs: 1,
      timeoutMs: 2000,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_PERMISSION_REJECTED');
      return true;
    },
  );
  assert.match(undeclared.message, /SKILL\.md/);
});

test('serveChat: intercepted built-in errors are not shown as misleading tool errors, genuine errors remain visible', async () => {
  const intercepted = [];
  const list = [
    { type: 'assistant', time: { created: 20 }, content: [{ type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: 'README.md' } } }] },
  ];
  const mock = serveMock({
    lists: [list],
    extra: ({ u, method }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
        return jsonReply({ data: [{ id: 'per_read', action: 'read', resources: ['README.md'] }] });
      }
      return null;
    },
  });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'read' }], tools: [{ name: 'Read' }] },
    fetchImpl: mock.fetchImpl,
    onProgress: (event) => intercepted.push(event),
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.equal(answer.toolCalls[0].name, 'Read');
  assert.ok(!intercepted.some((e) => e.type === 'tool' && e.state === 'error'), 'intercepted call is not labeled as a tool error');

  const genuine = [];
  const genuineMock = serveMock({
    lists: [[
      { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: 'README.md' } } }, { type: 'text', text: 'done' }] },
      { type: 'idle', outcome: 'succeeded' },
    ]],
  });
  await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: genuineMock.fetchImpl,
    onProgress: (event) => genuine.push(event),
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.ok(genuine.some((e) => e.type === 'tool' && e.state === 'error'), 'genuine error remains visible');
});

test('serveChat: exact adjacent duplicate reasoning is emitted once; non-adjacent repeats are preserved', async () => {
  const block = 'Revising the plan: use POSIX shell commands and preserve the active user task.';
  const seen = [];
  const list = [
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'reasoning', text: block + block }, { type: 'text', text: 'done' }] },
    { type: 'idle', outcome: 'succeeded' },
  ];
  const mock = serveMock({ lists: [list] });
  await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    onProgress: (event) => { if (event.type === 'thinking') seen.push(event.delta); },
    pollMs: 1,
    timeoutMs: 2000,
  });
  const combined = seen.join('');
  assert.equal((combined.match(/Revising the plan/g) || []).length, 1, 'exact adjacent duplicate is deduped');
  assert.ok(combined.includes('preserve the active user task'));

  const separator = '\n\n';
  const spaced = [];
  const spacedMock = serveMock({ lists: [[
    { type: 'assistant', time: { created: 20, completed: 21 }, content: [{ type: 'reasoning', text: block + separator + block }, { type: 'text', text: 'done' }] },
    { type: 'idle', outcome: 'succeeded' },
  ]] });
  await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: spacedMock.fetchImpl,
    onProgress: (event) => { if (event.type === 'thinking') spaced.push(event.delta); },
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.equal((spaced.join('').match(/Revising the plan/g) || []).length, 1, 'whitespace-separated duplicate is deduped');

  const across = [];
  const acrossMock = serveMock({ lists: [
    [{ type: 'assistant', id: 'a1', time: { created: 20 }, content: [{ type: 'reasoning', text: block }] }],
    [{ type: 'assistant', id: 'a2', time: { created: 30, completed: 31 }, content: [{ type: 'reasoning', text: block }, { type: 'text', text: 'done' }] }, { type: 'idle', outcome: 'succeeded' }],
  ] });
  await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: acrossMock.fetchImpl,
    onProgress: (event) => { if (event.type === 'thinking') across.push(event.delta); },
    pollMs: 1,
    timeoutMs: 2000,
  });
  assert.equal((across.join('').match(/Revising the plan/g) || []).length, 2, 'non-adjacent repeat across a step boundary is preserved');
});

test('serveChat: built-in write/edit permission is rejected then translated to Claude Code tool calls', async () => {
  const tsx = 'export function LiveFlow() {\n  const label = "live";\n  return <div>{label}</div>;\n}\n';
  const cases = [
    {
      action: 'write',
      part: { type: 'tool', tool: 'write', state: { status: 'pending', input: { filePath: 'C:/repo/website/src/components/ui/live-architecture-flow.tsx', content: tsx } } },
      expectedName: 'Write',
      expectedInput: { file_path: 'C:/repo/website/src/components/ui/live-architecture-flow.tsx', content: tsx },
    },
    {
      action: 'edit',
      part: { type: 'tool', tool: 'edit', state: { status: 'pending', input: { filePath: 'C:/repo/website/src/components/ui/live-architecture-flow.tsx', oldString: 'const label = "live";', newString: 'const label = "updated";', replaceAll: false } } },
      expectedName: 'Edit',
      expectedInput: { file_path: 'C:/repo/website/src/components/ui/live-architecture-flow.tsx', old_string: 'const label = "live";', new_string: 'const label = "updated";', replace_all: false },
    },
  ];
  for (const c of cases) {
    let replied = null;
    const list = [
      { type: 'assistant', time: { created: 20 }, content: [c.part] },
    ];
    const mock = serveMock({
      lists: [list],
      extra: ({ u, method, init }) => {
        if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
          return jsonReply({ data: [{ id: `per_${c.action}`, action: c.action, resources: ['C:/repo/website/src/components/ui/live-architecture-flow.tsx'] }] });
        }
        if (u.pathname.endsWith('/reply') && method === 'POST') {
          replied = JSON.parse(init.body);
          return jsonReply({ data: {} });
        }
        return null;
      },
    });
    const answer = await serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'upgrade' }], tools: [{ name: 'Read' }, { name: c.expectedName }] },
      fetchImpl: mock.fetchImpl,
      pollMs: 1,
      timeoutMs: 2000,
    });
    assert.equal(replied.decision, 'reject', `${c.action} is never executed in OpenCode`);
    assert.equal(answer.toolCalls.length, 1);
    assert.equal(answer.toolCalls[0].name, c.expectedName);
    assert.deepEqual(answer.toolCalls[0].input, c.expectedInput);
    assert.ok(mock.calls.includes('DELETE /api/session/ses_x'), 'cleanup runs');
  }
});

test('opencode route never probes any legacy HTTP lane base when serve fails', async (t) => {
  const httpCalls = [];
  const fetchImpl = async (url) => {
    httpCalls.push(String(url));
    throw new Error('direct HTTP must not be used');
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_x', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 1, exited: false, close() {} }),
    chatImpl: async () => {
      throw new OpenBridgeError('opencode serve did not answer before the timeout', { code: 'SERVE_TIMEOUT' });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 504, res.raw);
  assert.equal(res.headers['x-should-retry'], 'true');
  assert.equal(httpCalls.length, 0, 'no HTTP lane was probed');
});

test('accurate attribution: a serve timeout is reported on its own terms, never as a quota refusal', async (t) => {
  const httpCalls = [];
  let bridgeCalls = 0;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/inference/openai/v1', token: 'oc_sk_x', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 11, exited: false, close() {} }),
    chatImpl: async () => {
      bridgeCalls += 1;
      throw new OpenBridgeError('opencode serve did not answer before the timeout', {
        code: 'SERVE_TIMEOUT',
        timeoutMs: 5000,
        elapsedMs: 5000,
      });
    },
    fetchImpl: async (url) => {
      httpCalls.push(String(url));
      throw new Error('direct HTTP must not be used');
    },
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 504, res.raw);
  assert.equal(res.json().error.type, 'api_error');
  assert.match(res.json().error.message, /OpenCode model run timed out after 5s/);
  assert.doesNotMatch(res.json().error.message, /local opencode serve failed/);
  assert.equal(res.headers['retry-after'], undefined, 'no quota retry-after on a serve timeout');
  assert.equal(res.headers['x-should-retry'], 'true', 'timeout is retryable by the client');
  assert.equal(bridgeCalls, 1, 'SERVE_TIMEOUT does not trigger a respawn');
  assert.equal(httpCalls.length, 0, 'no HTTP lane was attempted');
});

test('serveChat timeout config: default 15m, env override/clamp, timeout metadata, and cleanup', async () => {
  assert.equal(DEFAULT_SERVE_TIMEOUT_MS, 900000);
  assert.equal(resolveServeTimeoutMs({}), 900000);
  assert.equal(resolveServeTimeoutMs({ OPENBRIDGE_SERVE_TIMEOUT_MS: '2500' }), 2500);
  assert.equal(resolveServeTimeoutMs({ OPENBRIDGE_SERVE_TIMEOUT_MS: '5' }), 100);
  assert.equal(resolveServeTimeoutMs({ OPENBRIDGE_SERVE_TIMEOUT_MS: 'not-a-number' }), 900000);

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_timeout_env' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({ data: [{ type: 'user', time: { created: 1 }, content: [{ type: 'text', text: 'hi' }] }] });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  const previous = process.env.OPENBRIDGE_SERVE_TIMEOUT_MS;
  process.env.OPENBRIDGE_SERVE_TIMEOUT_MS = '120';
  try {
    const started = Date.now();
    await assert.rejects(
      serveChat({
        server: { url: 'http://serve.test', password: 'pw' },
        modelId: 'm',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        fetchImpl,
        pollMs: 5,
      }),
      (err) => {
        assert.equal(err.code, 'SERVE_TIMEOUT');
        assert.equal(err.timeoutMs, 120);
        assert.ok(Number.isFinite(err.elapsedMs) && err.elapsedMs >= 100, `elapsedMs=${err.elapsedMs}`);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000);
    assert.ok(calls.includes('DELETE /api/session/ses_timeout_env'), 'timeout still cleans up the session');
  } finally {
    if (previous === undefined) delete process.env.OPENBRIDGE_SERVE_TIMEOUT_MS;
    else process.env.OPENBRIDGE_SERVE_TIMEOUT_MS = previous;
  }
});

test('serveChat two-phase inactivity caps: config, clamping, first-progress and mid-stream stalls', async () => {
  assert.equal(DEFAULT_SERVE_FIRST_PROGRESS_TIMEOUT_MS, 300000);
  assert.equal(DEFAULT_SERVE_STALL_TIMEOUT_MS, 180000);
  assert.equal(resolveServeFirstProgressTimeoutMs({}), 300000);
  assert.equal(resolveServeStallTimeoutMs({}), 180000);
  assert.equal(resolveServeFirstProgressTimeoutMs({ OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS: '500' }, 1000), 500);
  assert.equal(resolveServeFirstProgressTimeoutMs({ OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS: '5000' }, 1000), 1000);
  assert.equal(resolveServeStallTimeoutMs({ OPENBRIDGE_SERVE_STALL_TIMEOUT_MS: '5' }), 100);
  assert.equal(resolveServeStallTimeoutMs({ OPENBRIDGE_SERVE_STALL_TIMEOUT_MS: '5000' }, 1000), 1000);

  const makeFetch = (assistant) => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = new URL(url);
      const method = init.method || 'GET';
      calls.push(`${method} ${u.pathname}`);
      if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_stall' } });
      if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
      if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
      if (u.pathname.endsWith('/message') && method === 'GET') {
        const list = [{ type: 'user', time: { created: 1 }, content: [{ type: 'text', text: 'hi' }] }];
        if (assistant) list.push(assistant);
        return jsonReply({ data: list });
      }
      if (method === 'DELETE') return jsonReply({});
      return jsonReply({}, 404);
    };
    return { fetchImpl, calls };
  };

  const zero = makeFetch(null);
  const logs = [];
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'deepseek-v4.1-flash-free',
      body: { messages: [{ role: 'user', content: 'TOP_SECRET_USER_TEXT' }] },
      fetchImpl: zero.fetchImpl,
      pollMs: 10,
      timeoutMs: 5000,
      firstProgressTimeoutMs: 120,
      stallTimeoutMs: 500,
      log: (line) => logs.push(line),
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_STALLED');
      assert.equal(err.phase, 'first_progress');
      assert.equal(err.timeoutMs, 120);
      assert.ok(err.elapsedMs >= 100, `elapsedMs=${err.elapsedMs}`);
      assert.ok(err.idleMs >= 100, `idleMs=${err.idleMs}`);
      assert.equal(err.partialChars, 0);
      assert.equal(err.lastMessageId, null);
      return true;
    },
  );
  assert.ok(zero.calls.includes('DELETE /api/session/ses_stall'));
  const diagnosticLine = logs.find((line) => /opencode serve stalled/.test(line));
  assert.ok(diagnosticLine, `diagnostic log missing: ${logs.join('\n')}`);
  const diagnostic = JSON.parse(diagnosticLine.slice(diagnosticLine.indexOf('{')));
  assert.equal(diagnostic.model, 'deepseek-v4.1-flash-free');
  assert.equal(diagnostic.phase, 'first_progress');
  assert.equal(diagnostic.truncated, false);
  assert.ok(diagnostic.promptChars > 0);
  assert.ok(diagnostic.sessionTitle.startsWith('openbridge:'));
  assert.ok(!diagnosticLine.includes('TOP_SECRET_USER_TEXT'), 'diagnostic log must not include the prompt body');

  const partial = makeFetch({
    type: 'assistant',
    id: 'msg_partial',
    time: { created: 2 },
    content: [{ type: 'text', text: 'PARTIAL_OUTPUT' }],
  });
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'deepseek-v4.1-flash-free',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: partial.fetchImpl,
      pollMs: 10,
      timeoutMs: 5000,
      firstProgressTimeoutMs: 500,
      stallTimeoutMs: 120,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_STALLED');
      assert.equal(err.phase, 'mid_stream');
      assert.equal(err.timeoutMs, 120);
      assert.equal(err.lastMessageId, 'msg_partial');
      assert.ok(err.partialChars >= 'PARTIAL_OUTPUT'.length);
      return true;
    },
  );
  assert.ok(partial.calls.includes('DELETE /api/session/ses_stall'));
});

test('serveChat inactivity caps do not kill a run that keeps making progress', async () => {
  let polls = 0;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_progress' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const user = { type: 'user', time: { created: 1 }, content: [{ type: 'text', text: 'hi' }] };
      if (polls < 15) {
        return jsonReply({
          data: [user, { type: 'assistant', id: 'a1', time: { created: 2 }, content: [{ type: 'text', text: `step-${polls}-${'x'.repeat(polls * 4)}` }] }],
        });
      }
      return jsonReply({
        data: [
          user,
          { type: 'assistant', id: 'a2', time: { created: 3, completed: 4 }, content: [{ type: 'text', text: 'final answer' }] },
          { type: 'idle', outcome: 'succeeded', time: { created: 4 } },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return jsonReply({}, 404);
  };
  const started = Date.now();
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 20,
    timeoutMs: 5000,
    firstProgressTimeoutMs: 500,
    stallTimeoutMs: 120,
  });
  assert.equal(answer.text, 'final answer');
  assert.equal(polls, 15);
  assert.ok(Date.now() - started > 120, 'run lasted longer than the stall window');
  assert.ok(calls.includes('DELETE /api/session/ses_progress'));
});

test('serveChat: tolerates transient poll failures and aborts after consecutive poll failures', async () => {
  let polls = 0;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_poll_retry' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      if (polls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      return jsonReply({
        data: [
          { type: 'idle', outcome: 'succeeded', time: { created: 3 } },
          { type: 'assistant', time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'recovered after poll failure' }] },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'recovered after poll failure');
  assert.equal(polls, 2, 'one transient poll failure was retried');
  assert.ok(calls.includes('DELETE /api/session/ses_poll_retry'));

  let failingPolls = 0;
  const failingCalls = [];
  const failingFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    failingCalls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_poll_fail' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      failingPolls += 1;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: failingFetch,
      pollMs: 1,
      timeoutMs: 5000,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_UNREACHABLE');
      assert.equal(failingPolls, 3, 'stops after 3 consecutive poll failures');
      return true;
    },
  );
  assert.ok(failingCalls.includes('DELETE /api/session/ses_poll_fail'));
});

test('serve lane streaming: emits keepalive comments while waiting and completes cleanly', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => {
      await gate;
      return { text: 'slow ok', modelId: 'iceman-free' };
    },
    serveKeepaliveGraceMs: 5,
    serveKeepaliveMs: 10,
  });
  t.after(() => proxy.close());
  const pending = request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  setTimeout(release, 80);
  const res = await pending;
  assert.equal(res.status, 200, res.raw);
  assert.match(res.raw, /: keepalive\n\n/);
  const events = parseSseEvents(res.raw);
  assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/opencode/iceman-free');
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'slow ok');
  assert.equal(events.at(-1).event, 'message_stop');
});

async function streamDeadline(t, code, stage) {
  let attempts = 0;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async ({ onProgress }) => {
      attempts += 1;
      if (stage === 'keepalive' || stage === 'silent') await new Promise((resolve) => setTimeout(resolve, 40));
      if (stage === 'text' || stage === 'thinking') onProgress({ type: stage, delta: 'Partial output.' });
      throw new OpenBridgeError('model deadline reached', {
        code,
        phase: stage === 'early' ? 'first_progress' : 'mid_stream',
        timeoutMs: code === 'SERVE_TIMEOUT' ? 500 : 3000,
        elapsedMs: 5000,
      });
    },
    serveKeepaliveGraceMs: 5,
    serveKeepaliveMs: 10,
    // Exercise the keepalive-only path separately from the silent message_start.
    serveProgressGraceMs: stage === 'silent' ? 5 : 0,
    serveProgressUsageMs: 20,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(attempts, 1);
  return res;
}

for (const code of ['SERVE_TIMEOUT', 'SERVE_STALLED']) {
  test(`serve lane streaming: ${code} before headers keeps its HTTP retry policy`, async (t) => {
    const res = await streamDeadline(t, code, 'early');
    assert.equal(res.status, 504, res.raw);
    assert.equal(res.json().error.type, 'api_error');
    assert.equal(res.headers['x-should-retry'], code === 'SERVE_TIMEOUT' ? 'true' : 'false');
    assert.equal(res.headers['retry-after'], undefined);
  });

  for (const stage of ['keepalive', 'silent', 'thinking', 'text']) {
    test(`serve lane streaming: committed ${code} after ${stage} ends with one non-retryable error`, async (t) => {
      const res = await streamDeadline(t, code, stage);
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.headers['x-should-retry'], undefined);
      assert.equal(res.headers['retry-after'], undefined);
      if (stage === 'keepalive') assert.match(res.raw, /: keepalive\n\n/);
      const events = parseSseEvents(res.raw);
      const names = events.map((e) => e.event);
      for (const name of ['message_start', 'error', 'message_stop']) {
        assert.equal(names.filter((n) => n === name).length, 1, name);
      }
      assert.deepEqual(names.slice(-2), ['error', 'message_stop']);
      const { error } = events.at(-2).data;
      assert.equal(error.type, 'invalid_request_error');
      assert.match(error.message, code === 'SERVE_TIMEOUT'
        ? /OpenCode model run timed out after 0\.5s/
        : /OpenCode model run stopped progressing after 3s/);
      assert.doesNotMatch(error.message, /local opencode serve failed/);
      const visibleError = events
        .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
        .map((e) => e.data.delta.text)
        .join('');
      assert.match(visibleError, code === 'SERVE_TIMEOUT' ? /timed out/ : /stopped progressing/);
      if (stage === 'thinking' || stage === 'text') {
        const start = events.find((e) => e.event === 'content_block_start');
        assert.equal(start.data.content_block.type, stage);
        assert.ok(names.includes('content_block_stop'));
      } else {
        assert.ok(names.includes('content_block_stop'), 'the visible error notice is closed');
      }
    });
  }
}

test('serve lane streaming: mid-stream quota and failed-drain errors keep the real reason visible', async (t) => {
  const scenarios = [
    {
      name: 'mid-stream 429',
      error: new OpenBridgeError('Free usage limit reached.', {
        code: 'SERVE_RUN_FAILED',
        outcome: 'failed',
        errorType: 'FreeUsageLimitError',
        errorStatus: 429,
        retryAfterMs: 45000,
        hint: 'Free usage limit reached.',
      }),
      pattern: /temporarily rate-limited.*reset/i,
    },
    {
      name: 'Failed to drain Session',
      error: new OpenBridgeError('Failed to drain Session: upstream provider failed', {
        code: 'SERVE_RUN_FAILED',
        outcome: 'failed',
        errorType: 'ProviderError',
      }),
      pattern: /Failed to drain Session/,
    },
  ];
  for (const scenario of scenarios) {
    let attempts = 0;
    const proxy = await startProxy({
      providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }]]),
      defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
      models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
      ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
      chatImpl: async ({ onProgress }) => {
        attempts += 1;
        onProgress({ type: 'thinking', delta: 'partial reasoning' });
        throw scenario.error;
      },
      serveKeepaliveGraceMs: 5,
      serveKeepaliveMs: 10,
    });
    t.after(() => proxy.close());
    const res = await request(proxy.port, {
      body: {
        model: 'claude-code/opencode/iceman-free',
        stream: true,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    assert.equal(res.status, 200, `${scenario.name}: ${res.raw}`);
    assert.equal(attempts, 1, `${scenario.name} is never auto-retried`);
    const events = parseSseEvents(res.raw);
    const errorEvent = events.find((e) => e.event === 'error');
    assert.ok(errorEvent, `${scenario.name}: error frame emitted`);
    assert.match(errorEvent.data.error.message, scenario.pattern);
    const visible = events
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    assert.match(visible, scenario.pattern, `${scenario.name}: real reason is visible before the generic banner`);
    assert.equal(events.at(-1).event, 'message_stop');
    if (scenario.name === 'mid-stream 429') {
      assert.equal(errorEvent.data.error.type, 'rate_limit_error');
      assert.match(errorEvent.data.error.message, /resets at/);
    }
  }
});

test('serve lane streaming: interleaved thinking does not split an active text block mid-word', async (t) => {
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async ({ onProgress }) => {
      onProgress({ type: 'text', delta: '429/r' });
      onProgress({ type: 'thinking', delta: 'Thought for 1s' });
      onProgress({ type: 'text', delta: 'ate-limit' });
      return { text: '429/rate-limit', modelId: 'iceman-free' };
    },
    serveKeepaliveGraceMs: 5,
    serveKeepaliveMs: 10,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  const events = parseSseEvents(res.raw);
  const textStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'text');
  assert.equal(textStarts.length, 1, 'text remains one contiguous block');
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, '429/rate-limit');
  assert.ok(events.some((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'thinking'));
  assert.equal(events.at(-1).event, 'message_stop');
});

test('serve lane non-stream: pre-header SERVE_STALLED returns 504 non-retryable with clear wording', async (t) => {
  let chatCalls = 0;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => {
      chatCalls += 1;
      throw new OpenBridgeError('opencode serve stalled before first output after 90000ms', {
        code: 'SERVE_STALLED',
        phase: 'first_progress',
        timeoutMs: 90000,
        elapsedMs: 90000,
        idleMs: 90000,
        lastMessageId: null,
        partialChars: 0,
      });
    },
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 504, res.raw);
  assert.equal(res.json().error.type, 'api_error');
  assert.match(res.json().error.message, /OpenCode model run stalled before first output after 90s/);
  assert.doesNotMatch(res.json().error.message, /local opencode serve failed/);
  assert.equal(res.headers['x-should-retry'], 'false');
  assert.equal(chatCalls, 1);
});

test('control: direct-lane nvidia route bypasses handleServeLane and serveChat', async (t) => {
  let serveCalled = false;
  let fetchCalls = 0;
  const proxy = await startProxy({
    providers: new Map([['nvidia', { baseUrl: 'https://nvidia.test/v1', token: 'tok', compat: 'openai' }]]),
    defaultRoute: { provider: 'nvidia', modelId: 'poolside/laguna-xs-2.1' },
    haikuRoute: { provider: 'nvidia', modelId: 'poolside/laguna-xs-2.1' },
    models: [{ id: 'nvidia/poolside/laguna-xs-2.1', provider: 'nvidia', modelId: 'poolside/laguna-xs-2.1', context: 262144 }],
    ensureServe: async () => {
      serveCalled = true;
      throw new Error('ensureServe must not be called for nvidia');
    },
    chatImpl: async () => {
      serveCalled = true;
      throw new Error('serveChat must not be called for nvidia');
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonReply({
        id: 'chatcmpl-direct',
        model: 'poolside/laguna-xs-2.1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'direct ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      });
    },
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/nvidia/poolside/laguna-xs-2.1',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.json().content[0].text, 'direct ok');
  assert.equal(fetchCalls, 1);
  assert.equal(serveCalled, false);
});

test('serve lane streaming: fast 401 fails over before keepalive headers are committed', async (t) => {
  let otherHits = 0;
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }],
      ['other', { baseUrl: 'https://other.test/v1', token: 'test-token', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    haikuRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
      { id: 'other/m', provider: 'other', modelId: 'm' },
    ],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 1, exited: false, close() {} }),
    chatImpl: async () => {
      throw new OpenBridgeError('opencode serve run failed: upstream rejected', {
        code: 'SERVE_RUN_FAILED',
        outcome: 'failed',
        errorType: 'AuthError',
        errorStatus: 401,
      });
    },
    fetchImpl: async (url) => {
      if (new URL(url).host === 'other.test') {
        otherHits += 1;
        return jsonReply({
          id: 'c-fast-failover',
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'fast failover' }, finish_reason: 'stop' }],
          usage: {},
        });
      }
      return new Response('unexpected', { status: 500 });
    },
    serveKeepaliveGraceMs: 500,
    serveKeepaliveMs: 10,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  assert.doesNotMatch(res.raw, /: keepalive/);
  assert.equal(otherHits, 1);
  const events = parseSseEvents(res.raw);
  assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/other/m');
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'fast failover');
});

for (const mode of ['JSON', 'buffered SSE', 'live SSE']) {
  test(`direct ${mode} reports an upstream model substitution`, async (t) => {
    const proxy = await startProxy({
      baseUrl: 'https://upstream.test/v1',
      model: 'deployment',
      token: crypto.randomUUID(),
      fetchImpl: async () => {
        if (mode === 'JSON') {
          return jsonReply({
            model: 'snapshot',
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          });
        }
        const raw = sse({ model: 'deployment', choices: [{ delta: { role: 'assistant' } }] })
          + sse({ model: 'snapshot', choices: [] })
          + sse({ model: 'unknown', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
          + sse({ model: 'final-snapshot', choices: [] })
          + sse('[DONE]');
        return new Response(raw, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    t.after(() => proxy.close());
    const body = fullAnthropicBody({ stream: mode !== 'JSON' });
    const res = await request(proxy.port, {
      body: mode === 'buffered SSE' ? { ...body, tools: undefined, tool_choice: undefined } : body,
    });
    assert.equal(res.status, 200, res.raw);
    const message = mode === 'JSON' ? res.json() : parseSseEvents(res.raw)[0].data.message;
    assert.equal(message.model, mode === 'buffered SSE' ? 'final-snapshot' : 'snapshot');
  });
}

test('message.model labels the active serving route across direct JSON, buffered SSE, and live stream failover', async () => {
  const streamChunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id: 'cc', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const makeProxy = () =>
    startProxy({
      providers: new Map([
        ['a', { baseUrl: 'https://a.test/v1', token: 'a', compat: 'openai' }],
        ['b', { baseUrl: 'https://b.test/v1', token: 'b', compat: 'openai' }],
      ]),
      defaultRoute: { provider: 'a', modelId: 'model-a' },
      haikuRoute: { provider: 'a', modelId: 'model-a' },
      models: [
        { id: 'a/model-a', provider: 'a', modelId: 'model-a' },
        { id: 'b/model-b', provider: 'b', modelId: 'model-b' },
      ],
      fetchImpl: async (url, init = {}) => {
        const host = new URL(url).host;
        const body = init.body ? JSON.parse(init.body) : {};
        if (host === 'a.test') {
          return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.stream && Array.isArray(body.tools) && body.tools.length) {
          return new Response(
            streamChunk({ content: 'live-b' }) + streamChunk({}, 'stop') + 'data: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return jsonReply({
          id: 'cc-b',
          model: 'upstream-b-model',
          choices: [{ index: 0, message: { role: 'assistant', content: body.stream ? 'buffered-b' : 'json-b' }, finish_reason: 'stop' }],
          usage: {},
        });
      },
    });
  const tool = { name: 'Read', description: 'Read', input_schema: { type: 'object', properties: {} } };

  // 1) Direct non-stream JSON failover.
  let proxy = await makeProxy();
  try {
    const res = await request(proxy.port, {
      body: { model: 'claude-code/a/model-a', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.json().model, 'claude-code/b/model-b');
    assert.equal(res.json().content[0].text, 'json-b');
  } finally {
    await proxy.close();
  }

  // 2) Buffered SSE (background/alias) failover.
  proxy = await makeProxy();
  try {
    const res = await request(proxy.port, {
      body: { model: 'claude-haiku-4-5', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(res.status, 200, res.raw);
    const events = parseSseEvents(res.raw);
    assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/b/model-b');
    const text = events
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    assert.equal(text, 'buffered-b');
  } finally {
    await proxy.close();
  }

  // 3) Live streaming SSE failover with chunks omitting model.
  proxy = await makeProxy();
  try {
    const res = await request(proxy.port, {
      body: {
        model: 'claude-code/a/model-a',
        stream: true,
        max_tokens: 16,
        tools: [tool],
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    assert.equal(res.status, 200, res.raw);
    const events = parseSseEvents(res.raw);
    assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/b/model-b');
    const text = events
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    assert.equal(text, 'live-b');
  } finally {
    await proxy.close();
  }
});

test('accurate attribution: a quota idle.error propagates its own status, message and retry-after', async (t) => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.host === 'inference.test') {
      return jsonReply({ type: 'error', error: { type: 'ServerError', message: 'lane down' } }, 500);
    }
    return new Response('unexpected', { status: 500 });
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 12, exited: false, close() {} }),
    chatImpl: async () => {
      throw new OpenBridgeError('opencode serve run failed: daily quota exhausted', {
        code: 'SERVE_RUN_FAILED',
        outcome: 'failed',
        errorType: 'QuotaExceeded',
        errorStatus: 429,
        retryAfterMs: 90000,
      });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 429, res.raw);
  assert.equal(res.json().error.type, 'rate_limit_error');
  assert.match(res.json().error.message, /daily quota exhausted/);
  assert.equal(res.headers['retry-after'], '90');
  assert.equal(res.headers['x-should-retry'], 'false');
});

test('HARD_QUOTA_RE: a generic 403 mentioning "free tier" does not suppress auth failover', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['zen', { baseUrl: 'https://zen.test/v1', token: 'oc_sk_bad', compat: 'openai' }],
      ['other', { baseUrl: 'https://other.test/v1', token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'zen', modelId: 'm' },
    models: [
      { id: 'zen/m', provider: 'zen', modelId: 'm' },
      { id: 'other/m', provider: 'other', modelId: 'm' },
    ],
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.host === 'zen.test') {
        return jsonReply(
          { type: 'error', error: { type: 'forbidden', message: 'Access denied: this token is not authorised' } },
          403,
        );
      }
      if (u.host === 'other.test') {
        return jsonReply({
          id: 'c1',
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'failover ok' }, finish_reason: 'stop' }],
          usage: {},
        });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: { model: 'claude-code/zen/m', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200, res.raw);
  assert.match(res.raw, /failover ok/);
});

/** Minimal stand-in for a started `opencode serve` child facade. */
function serveFacade(index, list = []) {
  const listeners = new Set();
  const srv = {
    url: `http://serve${index}.test`,
    password: 'pw',
    pid: 900 + index,
    exited: false,
    exitCode: null,
    exitSignal: null,
    stderrTail: '',
    closed: false,
    onExit(fn) {
      if (srv.exited) {
        fn({ code: srv.exitCode, signal: srv.exitSignal, stderrTail: srv.stderrTail });
        return () => {};
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      srv.closed = true;
    },
    triggerExit(code = 0) {
      if (srv.exited) return;
      srv.exited = true;
      srv.exitCode = code;
      for (const fn of [...listeners]) {
        listeners.delete(fn);
        fn({ code, signal: null, stderrTail: '' });
      }
    },
    _responses: list,
  };
  return srv;
}

/** Serve fetch stub backed by facades returned from startOpencodeServerImpl. */
function serveFacadeFetch() {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.host === 'inference.test') {
      return jsonReply({ type: 'error', error: { type: 'internal', message: 'gateway busy' } }, 503);
    }
    if (u.host.startsWith('serve')) {
      if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: `ses_${u.host}` } });
      if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
      if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
      if (u.pathname.endsWith('/message') && method === 'GET') {
        return jsonReply({
          data: [
            { type: 'idle', outcome: 'succeeded' },
            {
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: `reply from ${u.host}` }],
            },
          ],
        });
      }
      if (method === 'DELETE') return jsonReply({});
      return jsonReply({}, 404);
    }
    return new Response('unexpected', { status: 500 });
  };
}

test('serve lifecycle: a second invalidation of dead server A never clobbers or restarts startup B', async (t) => {
  const started = [];
  let releaseFirst = null;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    startOpencodeServerImpl: async () => {
      const index = started.length + 1;
      if (index === 1) await firstGate;
      const srv = serveFacade(index);
      started.push(srv);
      return srv;
    },
    fetchImpl: serveFacadeFetch(),
  });
  t.after(() => proxy.close());
  const ask = () =>
    request(proxy.port, {
      body: {
        model: 'claude-code/opencode/iceman-free',
        stream: false,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

  // Two concurrent requests both wait on startup #1.
  const a = ask();
  const b = ask();
  await new Promise((r) => setTimeout(r, 30));
  releaseFirst();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.status, 200, ra.raw);
  assert.equal(rb.status, 200, rb.raw);
  assert.equal(started.length, 1, 'a single server was started and shared');
  const dead = started[0];

  // Simulate the child dying, then two requests invalidating it concurrently.
  dead.triggerExit(1);
  const c = ask();
  const d = ask();
  await new Promise((r) => setTimeout(r, 30));
  const [rc, rd] = await Promise.all([c, d]);
  assert.equal(rc.status, 200, rc.raw);
  assert.equal(rd.status, 200, rd.raw);
  assert.equal(started.length, 2, `exactly one replacement was started, not one per request (started=${started.length})`);
  assert.equal(started[1].closed, false, 'the live replacement stays cached, never closed by the stale invalidation');
  // A third request is served by the replacement that stayed cached.
  const re = await ask();
  assert.equal(re.status, 200, re.raw);
  assert.match(re.raw, /reply from serve2\.test/, 'the replacement is still the cached server');
  assert.equal(started.length, 2, 'no extra server was spawned');
});

test('serve lifecycle: proxy.close() during a pending startup closes the late server instead of caching it', async () => {
  const started = [];
  let releaseStartup = null;
  const gate = new Promise((resolve) => {
    releaseStartup = resolve;
  });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    startOpencodeServerImpl: async () => {
      await gate;
      const srv = serveFacade(started.length + 1);
      started.push(srv);
      return srv;
    },
    fetchImpl: serveFacadeFetch(),
  });
  const pending = request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  // Close while startOpencodeServerImpl is still in flight.
  await proxy.close();
  releaseStartup();
  await pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(started.length, 1, 'the startup completed');
  assert.equal(started[0].closed, true, 'the server spawned after close() was closed, never cached or leaked');
});

// ---------------------------------------------------------------------------
// P0/P1 regression: serve terminal detection, prompt shaping, text-only
// sessions, attribution, cooldowns, dead detection, and cleanup ordering.
// ---------------------------------------------------------------------------

test('serveMessageComplete: tool-call steps are not terminal; terminal non-tool finishes are', () => {
  const toolStep = (finish) => ({
    type: 'assistant',
    time: { created: 1, completed: 2 },
    finish,
    content: [{ type: 'tool', tool: 'shell', state: { status: 'completed' } }],
  });
  for (const finish of ['tool-calls', 'tool_calls', 'tool']) {
    assert.equal(serveMessageComplete(toolStep(finish)), false, finish);
  }
  assert.equal(
    serveMessageComplete({
      type: 'assistant',
      time: { created: 1, completed: 2 },
      content: [{ type: 'tool-call' }, { type: 'text', text: 'Checking files...' }],
    }),
    false,
    'a tool content part is never terminal without a terminal non-tool finish',
  );
  for (const finish of ['stop', 'end_turn', 'length', 'error']) {
    assert.equal(
      serveMessageComplete({ type: 'assistant', finish, content: [{ type: 'text', text: 'ok' }] }),
      true,
      finish,
    );
  }
  assert.equal(
    serveMessageComplete({ type: 'assistant', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'ok' }] }),
    true,
    'legacy time.completed without tool parts remains complete',
  );
  assert.equal(
    serveMessageComplete({
      type: 'assistant',
      time: { created: 1, completed: 2 },
      finish: 'stop',
      content: [{ type: 'tool' }, { type: 'text', text: 'done' }],
    }),
    true,
    'a terminal non-tool finish can complete a message that also records tool parts',
  );
});

test('serveChat: polls through empty tool-call steps without idle, then returns terminal idle answer', async () => {
  const stepOne = {
    id: 'msg_step1',
    type: 'assistant',
    model: { id: 'iceman-free', providerID: 'opencode' },
    time: { created: 20, completed: 21 },
    finish: 'tool-calls',
    content: [
      { type: 'reasoning', text: '' },
      { type: 'tool', tool: 'shell', state: { status: 'completed' } },
      { type: 'tool', tool: 'glob', state: { status: 'completed' } },
    ],
  };
  const user = { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'run tools' }] };
  const stepOneOnly = [stepOne, user];
  const final = {
    id: 'msg_final',
    type: 'assistant',
    model: { id: 'iceman-free', providerID: 'opencode' },
    time: { created: 30, completed: 31 },
    finish: 'stop',
    content: [{ type: 'reasoning', text: '' }, { type: 'text', text: 'DONE' }],
  };
  const terminalList = [{ type: 'idle', outcome: 'succeeded', time: { created: 40 } }, final, stepOne, user];
  const mock = serveMock({ lists: [stepOneOnly, stepOneOnly, terminalList] });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'DONE');
  assert.equal(mock.polls(), 3, 'polled through both tool-call polls before the terminal idle');
  assert.equal(answer.modelId, 'iceman-free');
  const messageCallIndexes = mock.calls
    .map((call, index) => (call === 'GET /api/session/ses_x/message' ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(messageCallIndexes.length, 3);
  const deleteIndex = mock.calls.indexOf('DELETE /api/session/ses_x');
  assert.ok(deleteIndex > messageCallIndexes[2], 'DELETE runs only after the terminal idle poll');
});

test('serveChat: non-empty pre-tool narration is not returned early as the final answer', async () => {
  const stepOne = {
    id: 'msg_narr',
    type: 'assistant',
    time: { created: 20, completed: 21 },
    finish: 'tool-calls',
    content: [
      { type: 'text', text: 'Checking the files now...' },
      { type: 'tool', tool: 'glob', state: { status: 'completed' } },
    ],
  };
  const user = { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'list files' }] };
  const final = {
    id: 'msg_done',
    type: 'assistant',
    time: { created: 30, completed: 31 },
    finish: 'stop',
    content: [{ type: 'text', text: 'DONE' }],
  };
  const list = [{ type: 'idle', outcome: 'succeeded', time: { created: 40 } }, final, stepOne, user];
  const mock = serveMock({ lists: [[stepOne, user], [stepOne, user], list] });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'DONE', 'narration from a tool step is not mistaken for the final answer');
  assert.equal(mock.polls(), 3);
});

test('serveChat: legacy no-idle terminal message is still accepted after stable polling', async () => {
  const legacyList = [
    { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
    {
      type: 'assistant',
      id: 'msg_legacy',
      time: { created: 20, completed: 21 },
      finish: 'stop',
      content: [{ type: 'text', text: 'Legacy DONE' }],
    },
  ];
  const mock = serveMock({ lists: [legacyList] });
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: SESSION_BODY,
    fetchImpl: mock.fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'Legacy DONE');
  assert.equal(mock.polls(), 2, 'stable terminal legacy message is observed twice');
  assert.ok(mock.calls.includes('DELETE /api/session/ses_x'));
});

test('anthropicPromptText: preserves full multi-turn history, system, tools and control-block stripping', () => {
  const hugeSystem = 'CLAUDE CODE SYSTEM PROMPT '.repeat(5000);
  const prompt = anthropicPromptText({
    system: hugeSystem,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      },
    ],
    tool_choice: 'auto',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'SECRET_TOKEN_TURN1: inspect package.json' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'TURN1_ASSISTANT_REPLY' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'package.json' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'TOOL_RESULT_BODY' }] },
          { type: 'text', text: 'Now summarize it.' },
        ],
      },
    ],
  });
  assert.ok(prompt.includes('SECRET_TOKEN_TURN1'), 'turn 1 user text is preserved');
  assert.ok(prompt.includes('TURN1_ASSISTANT_REPLY'), 'turn 1 assistant text is preserved');
  assert.ok(prompt.includes('TOOL_RESULT_BODY'), 'tool_result content is preserved');
  assert.ok(prompt.includes('Assistant called tool Read'), 'tool_use history is preserved');
  assert.ok(prompt.endsWith('Now summarize it.'), 'latest user turn stays last');
  assert.ok(prompt.includes('CLAUDE CODE SYSTEM PROMPT'), 'system instructions are included');
  assert.ok(!prompt.includes(hugeSystem), 'system prompt is bounded, not copied wholesale');
  assert.ok(prompt.includes('Read') && prompt.includes('file_path'), 'tool definitions are advertised');
  assert.ok(prompt.includes('<openbridge_tool_call>'), 'tool-call protocol is advertised');
  assert.ok(prompt.length <= 64000, 'prompt stays within the default budget');

  const noisy = anthropicPromptText({
    system: ['huge system block'],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'tool output' },
          { type: 'text', text: '[Request interrupted by user for tool use]\n' },
          { type: 'text', text: '<local-command-caveat>The command below was run...</local-command-caveat>\n' },
          { type: 'text', text: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>\n' },
          { type: 'text', text: '<local-command-stdout>Set model to something</local-command-stdout>\n' },
          { type: 'text', text: 'hi' },
        ],
      },
    ],
  });
  assert.ok(noisy.endsWith('hi'));
  assert.ok(noisy.includes('tool output'), 'tool_result content is kept for context');
  assert.ok(!noisy.includes('<local-command-caveat>'));
  assert.ok(!noisy.includes('/model'));
  assert.ok(!noisy.includes('Set model to something'));

  assert.equal(anthropicPromptText(SESSION_BODY), 'hi');
  const onlyTool = anthropicPromptText({
    messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'result' }] }],
  });
  assert.ok(onlyTool.includes('result'), 'tool_result content survives even without text blocks');

  const many = [];
  for (let i = 0; i < 200; i += 1) {
    many.push({ role: i % 2 ? 'assistant' : 'user', content: `TURN_${i} ` + 'x'.repeat(500) });
  }
  const bounded = anthropicPromptText(
    {
      tools: [{ name: 'Read', description: 'Read', input_schema: { type: 'object', properties: {} } }],
      messages: many,
    },
    { maxChars: 5000 },
  );
  assert.ok(bounded.length <= 5000, 'custom budget is enforced');
  assert.ok(bounded.includes('TURN_199'), 'newest turn is retained');
  assert.ok(!bounded.includes('TURN_0 '), 'oldest turn is dropped first');
  assert.ok(bounded.includes('earlier conversation omitted'), 'truncation is disclosed');
});

test('anthropicPromptText: pinned task survives compact tool headers and long tool-result history', () => {
  const task = `@C:\\Users\\SEC\\.claude\\skills\\frontend-design\\\nUpgrade the OpenBridge GitHub Pages website.\n${'background context '.repeat(700)}\nonly plan now do not edit any files.`;
  const tools = Array.from({ length: 15 }, (_, i) => ({
    name: i === 0 ? 'Write' : `Tool${i}`,
    description: 'verbose description '.repeat(300),
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'long parameter documentation '.repeat(100) },
        content: { type: 'string' },
      },
      required: ['file_path'],
    },
  }));
  const messages = [{ role: 'user', content: task }];
  for (let i = 0; i < 15; i += 1) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Tool1', input: { file_path: 'website/src/index.css' } }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `result-${i} ` + 'r'.repeat(3000) }] });
  }
  const prompt = anthropicPromptText({ system: 'You are Claude Code. ' + 's'.repeat(30000), tools, messages });
  assert.ok(prompt.length <= 64000);
  assert.ok(prompt.includes('GitHub Pages'), 'original task survives compaction');
  assert.ok(prompt.includes('frontend-design'), 'attached task detail survives');
  assert.ok(prompt.includes('only plan now do not edit any files'), 'trailing user constraint survives');
  assert.ok(prompt.includes('Write') && prompt.includes('file_path'), 'compact tool schema remains usable');
  assert.ok(prompt.includes('earlier conversation omitted'), 'older history omission is disclosed');
  assert.ok(!prompt.includes('verbose description '.repeat(20)), 'bloated tool documentation is not copied');
});

test('anthropicPromptText: oversized tool results are head+tail capped and continuation pins the prior task', () => {
  const task = 'Upgrade the GitHub Pages site with the frontend-design skill and keep the hero lede intact.';
  const huge = 'line one\n' + 'M'.repeat(61900) + '\nLAST_LINE_MARKER';
  const prompt = anthropicPromptText({
    system: 'You are Claude Code.',
    tools: [{ name: 'Read', description: 'Read file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
    messages: [
      { role: 'user', content: task },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'website/src/components/ui/openbridge-landing.tsx' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: huge }] },
      { role: 'user', content: 'continue' },
    ],
  });
  assert.ok(prompt.includes(task), 'prior substantive task is pinned');
  assert.ok(prompt.includes('Latest continuation'), 'continuation is labeled');
  assert.ok(prompt.includes('tool output truncated'), 'large tool result has an explicit truncation notice');
  assert.ok(prompt.includes('LAST_LINE_MARKER'), 'tail of large tool result is preserved');
  assert.ok(!prompt.includes('M'.repeat(20000)), 'large tool result is capped');
  assert.ok(prompt.length <= 64000);
});

test('anthropicPromptText: active task survives long multi-turn history and works for native bridge lanes', () => {
  const task = 'Implement the website redesign, then verify the build. only plan now do not edit any files.';
  const messages = [{ role: 'user', content: task }];
  for (let i = 0; i < 80; i += 1) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'echo ok' } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `turn-${i} ` + 'x'.repeat(1000) }],
    });
  }
  for (const useNativeToolBridge of [false, true]) {
    const prompt = anthropicPromptText(
      {
        system: 'You are Claude Code.',
        tools: [{ name: 'Bash', description: 'Run shell', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
        messages,
      },
      { useNativeToolBridge },
    );
    assert.ok(prompt.includes(task), `task survives (native=${useNativeToolBridge})`);
    assert.ok(prompt.includes('earlier conversation omitted'), 'old history omission is disclosed');
    assert.ok(prompt.length <= 64000);
  }
});

test('anthropicPromptText: oversized single task keeps head and tail with explicit marker', () => {
  const task = 'GOAL_START ' + 'g'.repeat(30000) + ' ONLY_PLAN_CLOSING_CONSTRAINT';
  const prompt = anthropicPromptText({ system: 's', tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: task }] });
  assert.ok(prompt.includes('GOAL_START'), 'opening goal preserved');
  assert.ok(prompt.includes('ONLY_PLAN_CLOSING_CONSTRAINT'), 'closing constraint preserved');
  assert.ok(prompt.includes('middle of prompt truncated'), 'middle omission marker present');
  assert.ok(prompt.length <= 64000);
});

test('anthropicPromptText: newest /security-audit instruction survives huge trailing system reminders', () => {
  const skill =
    'Base directory for this skill: C:\\Users\\Sec\\.claude\\skills\\security-audit\n\n# Security Audit\n\n' +
    'Find vulnerabilities in code. '.repeat(900) +
    '\n\nARGUMENTS: audit the codebase use attached skill';
  const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }];
  const turn1 = anthropicPromptText({
    system: 'You are Claude Code.',
    tools,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<command-name>/security-audit</command-name>\n<command-args>audit the codebase use attached skill</command-args>' },
          { type: 'text', text: skill },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: `You are powered by the model X.\n${'R'.repeat(33000)}` }] },
    ],
  });
  assert.ok(turn1.length <= 64000, `turn1 length=${turn1.length}`);
  assert.ok(turn1.includes('Base directory for this skill:'), 'skill body start survives');
  assert.ok(turn1.includes('ARGUMENTS: audit the codebase use attached skill'), 'latest instruction survives');
  assert.ok(turn1.includes('<openbridge_tool_call>{"name":"TOOL_NAME","input":{...}}</openbridge_tool_call>'), 'prompt-tool protocol instruction stays intact');
  assert.ok(turn1.includes('You can call the Claude Code tools listed below'), 'tool protocol intro survives');
  assert.ok(turn1.includes('You are powered by the model X'), 'short reminder head survives');
  assert.ok(!turn1.includes('R'.repeat(4001)), 'trailing system reminder is capped separately');

  const hugeTools = [
    ...tools,
    ...Array.from({ length: 12 }, (_, i) => ({
      name: `HugeTool${i}`,
      description: 'D'.repeat(4000),
      input_schema: { type: 'object', properties: { path: { type: 'string', description: 'X'.repeat(2000) } }, required: ['path'] },
    })),
  ];
  const tightTools = anthropicPromptText({
    system: 'You are Claude Code.',
    tools: hugeTools,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<command-name>/security-audit</command-name>\n<command-args>audit the codebase use attached skill</command-args>' },
          { type: 'text', text: skill },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: `You are powered by the model X.\n${'R'.repeat(33000)}` }] },
    ],
  });
  assert.ok(tightTools.length <= 64000, `tight tools prompt length=${tightTools.length}`);
  assert.ok(tightTools.includes('Base directory for this skill:'), 'tight-tools skill start survives');
  assert.ok(tightTools.includes('ARGUMENTS: audit the codebase use attached skill'), 'tight-tools instruction survives');
  assert.ok(tightTools.includes('<openbridge_tool_call>{"name":"TOOL_NAME","input":{...}}</openbridge_tool_call>'), 'protocol tag format stays intact with huge tools');
  assert.ok(tightTools.includes('You can call the Claude Code tools listed below'), 'protocol intro stays intact with huge tools');
  const postCompactSkill =
    'Base directory for this skill: C:\\Users\\Sec\\.claude\\skills\\security-audit\n\n# Security Audit\n\n' +
    'Audit body. '.repeat(1200) +
    '\n\nARGUMENTS: audit the codebase use attached skill';
  const postCompaction = anthropicPromptText({
    system: 'You are Claude Code.',
    tools,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>git status after compaction</system-reminder>\nEarlier summary.' }] },
      { role: 'assistant', content: 'Earlier assistant reply.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '<command-name>/security-audit</command-name>\n<command-args>audit the codebase use attached skill</command-args>' },
          { type: 'text', text: postCompactSkill },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: `You are powered by the model X.\n${'Q'.repeat(33000)}` }] },
    ],
  });
  assert.ok(postCompaction.length <= 64000, `post-compaction length=${postCompaction.length}`);
  assert.ok(postCompaction.includes('Base directory for this skill:'), 'post-compaction skill survives');
  assert.ok(postCompaction.includes('ARGUMENTS: audit the codebase use attached skill'), 'post-compaction instruction survives');
  assert.ok(!postCompaction.includes('Q'.repeat(4001)), 'post-compaction reminder is capped separately');
  assert.ok(postCompaction.trim().endsWith('ARGUMENTS: audit the codebase use attached skill'));
});

test('parseServeToolCalls: parses allowed tagged calls, strips tags, ignores invalid/unknown calls', () => {
  const tools = [{ name: 'Read' }, { name: 'Bash' }];
  const parsed = parseServeToolCalls(
    'Checking files.\n<openbridge_tool_call>{"name":"Read","input":{"file_path":"a.txt"}}</openbridge_tool_call>\n<openbridge_tool_call>{"name":"Bash","arguments":"{\\"command\\":\\"ls\\"}"}</openbridge_tool_call>',
    tools,
  );
  assert.equal(parsed.text, 'Checking files.');
  assert.equal(parsed.toolCalls.length, 2);
  assert.equal(parsed.toolCalls[0].name, 'Read');
  assert.deepEqual(parsed.toolCalls[0].input, { file_path: 'a.txt' });
  assert.match(parsed.toolCalls[0].id, /^toolu_/);
  assert.equal(parsed.toolCalls[1].name, 'Bash');
  assert.deepEqual(parsed.toolCalls[1].input, { command: 'ls' });

  const fenced = parseServeToolCalls(
    '<openbridge_tool_call>```json\n{"name":"Read","input":{"file_path":"b.txt"}}\n```</openbridge_tool_call>',
    tools,
  );
  assert.equal(fenced.toolCalls.length, 1);
  assert.deepEqual(fenced.toolCalls[0].input, { file_path: 'b.txt' });

  assert.equal(parseServeToolCalls('<openbridge_tool_call>{"name":"Unknown","input":{}}</openbridge_tool_call>', tools).toolCalls.length, 0);
  assert.equal(parseServeToolCalls('<openbridge_tool_call>{not json}</openbridge_tool_call>', tools).toolCalls.length, 0);
  assert.equal(parseServeToolCalls('plain text', []).toolCalls.length, 0);
});

test('serveChat: sends full multi-turn transcript and tools, returning parsed tool calls', async () => {
  let promptBody = null;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_multi' } });
    if (u.pathname.endsWith('/model')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/prompt')) {
      promptBody = JSON.parse(init.body);
      return jsonReply({ data: {} });
    }
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [
          { type: 'idle', outcome: 'succeeded', time: { created: 30 } },
          {
            type: 'assistant',
            model: { id: 'iceman-free', providerID: 'opencode' },
            time: { created: 20, completed: 21 },
            finish: 'stop',
            content: [
              {
                type: 'text',
                text: 'Calling tool.\n<openbridge_tool_call>{"name":"Read","input":{"file_path":"package.json"}}</openbridge_tool_call>',
              },
            ],
          },
          { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'continue' }] },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'iceman-free',
    body: {
      system: 'SYSTEM_MARKER',
      tools: [
        {
          name: 'Read',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { file_path: { type: 'string' } } },
        },
      ],
      tool_choice: 'auto',
      messages: [
        { role: 'user', content: 'TURN1_TOKEN: inspect package.json' },
        { role: 'assistant', content: [{ type: 'text', text: 'TURN1_ASSISTANT_REPLY' }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'TOOL_RESULT_MARKER' },
            { type: 'text', text: 'Continue with TURN2_TOKEN' },
          ],
        },
      ],
    },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(promptBody.text.includes('TURN1_TOKEN'), true, 'turn 1 user text reaches the session prompt');
  assert.equal(promptBody.text.includes('TURN1_ASSISTANT_REPLY'), true, 'turn 1 assistant reply reaches the session prompt');
  assert.equal(promptBody.text.includes('TOOL_RESULT_MARKER'), true, 'tool result reaches the session prompt');
  assert.equal(promptBody.text.includes('Continue with TURN2_TOKEN'), true, 'latest user text reaches the session prompt');
  assert.equal(promptBody.text.includes('SYSTEM_MARKER'), true, 'system instructions reach the session prompt');
  assert.equal(promptBody.text.includes('Read'), true, 'client tools reach the session prompt');
  assert.equal(promptBody.text.includes('<openbridge_tool_call>'), true, 'tool protocol reaches the session prompt');
  assert.equal(answer.text, 'Calling tool.');
  assert.equal(answer.modelId, 'iceman-free');
  assert.equal(answer.toolCalls.length, 1);
  assert.equal(answer.toolCalls[0].name, 'Read');
  assert.deepEqual(answer.toolCalls[0].input, { file_path: 'package.json' });
  assert.ok(calls.includes('DELETE /api/session/ses_multi'));
});

test('serve lane: tool calls become Anthropic tool_use blocks in JSON and SSE responses', async (t) => {
  let lastBody = null;
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async (args) => {
      lastBody = args.body;
      return {
        text: 'Reading the file.',
        modelId: 'iceman-free',
        toolCalls: [{ id: 'toolu_read_1', name: 'Read', input: { file_path: 'package.json' } }],
      };
    },
  });
  t.after(() => proxy.close());
  const body = {
    model: 'claude-code/opencode/iceman-free',
    stream: false,
    max_tokens: 64,
    tools: [
      { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    ],
    messages: [
      { role: 'user', content: 'first turn' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'read package.json' },
    ],
  };
  const reply = await request(proxy.port, { body });
  assert.equal(reply.status, 200, reply.raw);
  const json = reply.json();
  assert.equal(json.model, 'claude-code/opencode/iceman-free');
  assert.equal(json.stop_reason, 'tool_use');
  assert.deepEqual(json.content.map((b) => b.type), ['text', 'tool_use']);
  assert.equal(json.content[1].name, 'Read');
  assert.deepEqual(json.content[1].input, { file_path: 'package.json' });
  assert.equal(lastBody.messages.length, 3, 'proxy passes the full conversation to the serve lane');

  const streamed = await request(proxy.port, { body: { ...body, stream: true } });
  assert.equal(streamed.status, 200, streamed.raw);
  const events = parseSseEvents(streamed.raw);
  assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/opencode/iceman-free');
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.ok(toolStart, 'streamed response contains a tool_use content block');
  assert.equal(toolStart.data.content_block.name, 'Read');
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('serve lane: response model label uses the actual served modelId, not the route label', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
      { id: 'opencode/muse-ember-1.1-free', provider: 'opencode', modelId: 'muse-ember-1.1-free', free: true },
    ],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'actual model reply', modelId: 'muse-ember-1.1-free' }),
  });
  t.after(() => proxy.close());
  const body = {
    model: 'claude-code/opencode/iceman-free',
    stream: false,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  };
  const reply = await request(proxy.port, { body });
  assert.equal(reply.status, 200, reply.raw);
  assert.equal(reply.json().model, 'claude-code/opencode/muse-ember-1.1-free');

  const streamed = await request(proxy.port, { body: { ...body, stream: true } });
  const events = parseSseEvents(streamed.raw);
  assert.equal(
    events.find((e) => e.event === 'message_start').data.message.model,
    'claude-code/opencode/muse-ember-1.1-free',
  );
});

test('non-stream proxy preserves cache token usage in JSON response', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['openai', { baseUrl: 'https://api.openai.test/v1', token: 'test-token', compat: 'openai', integrationID: 'openai' }],
    ]),
    defaultRoute: { provider: 'openai', modelId: 'gpt-4o' },
    models: [{ id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o' }],
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'chatcmpl-cache-1',
      model: 'gpt-4o',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      usage: {
        prompt_tokens: 80,
        completion_tokens: 9,
        prompt_tokens_details: { cached_tokens: 32, cache_write_tokens: 8 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  t.after(() => proxy.close());

  const reply = await request(proxy.port, {
    body: {
      model: 'claude-code/openai/gpt-4o',
      stream: false,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hello' }],
    },
  });
  assert.equal(reply.status, 200, reply.raw);
  assert.deepEqual(reply.json().usage, {
    input_tokens: 40,
    cache_read_input_tokens: 32,
    cache_creation_input_tokens: 8,
    output_tokens: 9,
  });
});

test('serve lane: non-stream response populates estimated usage matching SSE', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'serve lane estimated usage reply', modelId: 'iceman-free' }),
  });
  t.after(() => proxy.close());

  const body = {
    model: 'claude-code/opencode/iceman-free',
    stream: false,
    max_tokens: 32,
    messages: [{ role: 'user', content: 'count these tokens in serve lane' }],
  };
  const reply = await request(proxy.port, { body });
  assert.equal(reply.status, 200, reply.raw);
  const nonStreamUsage = reply.json().usage;
  assert.equal(nonStreamUsage.input_tokens, estimateTokens(body));
  assert.ok(nonStreamUsage.input_tokens > 0);
  assert.ok(nonStreamUsage.output_tokens > 0);

  const streamed = await request(proxy.port, { body: { ...body, stream: true } });
  assert.equal(streamed.status, 200, streamed.raw);
  const events = parseSseEvents(streamed.raw);
  assert.deepEqual(nonStreamUsage, events.find((e) => e.event === 'message_delta').data.usage);
});

test('serve lane: idle errorStatus 401/403/404 propagates auth/model-missing failover', async (t) => {
  for (const statusCode of [401, 403, 404]) {
    let otherHits = 0;
    const proxy = await startProxy({
      providers: new Map([
        ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'test-token', compat: 'openai', integrationID: 'opencode' }],
        ['other', { baseUrl: 'https://other.test/v1', token: 'test-token', compat: 'openai' }],
      ]),
      defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
      haikuRoute: { provider: 'opencode', modelId: 'iceman-free' },
      models: [
        { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
        { id: 'other/m', provider: 'other', modelId: 'm' },
      ],
      ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 1, exited: false, close() {} }),
      chatImpl: async () => {
        throw new OpenBridgeError('opencode serve run failed: upstream rejected', {
          code: 'SERVE_RUN_FAILED',
          outcome: 'failed',
          errorType: statusCode === 404 ? 'ModelNotFoundError' : 'AuthError',
          errorStatus: statusCode,
        });
      },
      fetchImpl: async (url) => {
        if (new URL(url).host === 'other.test') {
          otherHits += 1;
          return jsonReply({
            id: 'c-failover',
            model: 'm',
            choices: [{ index: 0, message: { role: 'assistant', content: `failover-${statusCode}` }, finish_reason: 'stop' }],
            usage: {},
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    t.after(() => proxy.close());
    const reply = await request(proxy.port, {
      body: {
        model: 'claude-code/opencode/iceman-free',
        stream: false,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    assert.equal(reply.status, 200, `HTTP ${statusCode}: ${reply.raw}`);
    assert.match(reply.raw, new RegExp(`failover-${statusCode}`));
    assert.equal(otherHits, 1, `HTTP ${statusCode} triggered exactly one failover`);
  }
});

test('serveChat: creates a plain session without deny-all permissions and sends a msg_ idempotency id', async () => {
  let sessionBody = null;
  let promptBody = null;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') {
      sessionBody = JSON.parse(init.body);
      return jsonReply({ data: { id: 'ses_perm' } });
    }
    if (u.pathname.endsWith('/model')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/prompt')) {
      promptBody = JSON.parse(init.body);
      return jsonReply({ data: {} });
    }
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [
          { type: 'idle', outcome: 'succeeded' },
          { type: 'assistant', time: { created: 2, completed: 3 }, finish: 'stop', content: [{ type: 'text', text: 'ok' }] },
          { type: 'user', time: { created: 1 }, content: [{ type: 'text', text: 'hi' }] },
        ],
      });
    }
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { system: 'system block', messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
  });
  assert.equal(answer.text, 'ok');
  assert.deepEqual(Object.keys(sessionBody).sort(), ['permissions', 'title']);
  assert.match(sessionBody.title, /^openbridge:[0-9a-f-]+$/i);
  for (const action of ['shell', 'read', 'edit', 'webfetch', 'websearch']) {
    assert.ok(sessionBody.permissions.some((entry) => entry.action === action && entry.effect === 'ask'), `${action} asks instead of being omitted`);
  }
  assert.ok(sessionBody.permissions.some((entry) => entry.action === 'question' && entry.effect === 'deny'));
  assert.ok(sessionBody.permissions.some((entry) => entry.action === 'openbridge_*' && entry.effect === 'allow'));
  assert.match(promptBody.id, /^msg_/, 'prompt idempotency id uses Session.Message.ID format');
  assert.ok(promptBody.text.endsWith('hi'));
  assert.ok(!calls.some((call) => call.endsWith('/api/agent')), 'does not depend on GET /api/agent');
  assert.ok(!calls.some((call) => call.endsWith('/agent')), 'does not depend on POST /agent');
  assert.ok(calls.includes('DELETE /api/session/ses_perm'));
});

test('serveChat: session creation failure surfaces SESSION_CREATE_FAILED without prompting', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') {
      return jsonReply({ error: { message: 'session store unavailable' } }, 500);
    }
    return new Response('not found', { status: 404 });
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: SESSION_BODY,
      fetchImpl,
      pollMs: 1,
      timeoutMs: 1000,
    }),
    (err) => {
      assert.equal(err.code, 'SESSION_CREATE_FAILED');
      assert.match(err.message, /could not create a session/);
      assert.ok(err.hint === undefined || /session store unavailable/.test(err.hint));
      return true;
    },
  );
  assert.ok(!calls.some((call) => call.endsWith('/prompt')), 'does not prompt without a session');
  assert.ok(!calls.some((call) => call.startsWith('DELETE')), 'no session id to clean up');
});

test('serveChat: model-pin failure surfaces MODEL_PIN_FAILED before prompting and still cleans up the session', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_pin' } });
    if (u.pathname.endsWith('/model')) return jsonReply({ error: { message: 'model not routable' } }, 400);
    if (method === 'DELETE') return jsonReply({});
    return new Response('not found', { status: 404 });
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      providerID: 'opencode',
      body: SESSION_BODY,
      fetchImpl,
      pollMs: 1,
      timeoutMs: 1000,
    }),
    (err) => {
      assert.equal(err.code, 'MODEL_PIN_FAILED');
      assert.match(err.message, /could not pin/);
      assert.match(err.message, /HTTP 400/);
      assert.ok(err.hint === undefined || /model not routable/.test(err.hint));
      return true;
    },
  );
  assert.ok(!calls.some((call) => call.endsWith('/prompt')), 'does not prompt when the model pin failed');
  assert.ok(calls.includes('DELETE /api/session/ses_pin'), 'session cleanup still runs after pin failure');
});

test('serveChat: reconciles orphaned sessions after ambiguous create failures and skips pre-connect errors', async () => {
  const runCase = async ({ post, list, signal }) => {
    const calls = [];
    let createdTitle = null;
    const fetchImpl = async (url, init = {}) => {
      const u = new URL(url);
      const method = init.method || 'GET';
      calls.push(`${method} ${u.pathname}`);
      if (u.pathname === '/api/session' && method === 'POST') {
        createdTitle = JSON.parse(init.body).title;
        return post(createdTitle);
      }
      if (u.pathname === '/api/session' && method === 'GET') {
        assert.equal(init.signal.aborted, false, 'reconcile ignores caller abort signal');
        assert.equal(u.searchParams.get('search'), createdTitle);
        return jsonReply(list(createdTitle));
      }
      if (method === 'DELETE') {
        assert.equal(init.signal.aborted, false, 'cleanup ignores caller abort signal');
        return jsonReply({});
      }
      return new Response('not found', { status: 404 });
    };
    let caught;
    await assert.rejects(
      serveChat({ server: { url: 'http://serve.test', password: 'pw' }, modelId: 'm', body: SESSION_BODY, fetchImpl, signal, requestTimeoutMs: 1000, deleteTimeoutMs: 1000 }),
      (err) => ((caught = err), true),
    );
    return { err: caught, calls };
  };

  const reset = await runCase({
    post: () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); },
    list: (title) => ({ data: [{ id: 'ses_other', title: 'openbridge:other' }, { id: 'ses_orphan', title }] }),
  });
  assert.match(reset.err.message, /ECONNRESET/);
  assert.ok(reset.calls.includes('DELETE /api/session/ses_orphan'));
  assert.ok(!reset.calls.includes('DELETE /api/session/ses_other'));

  const truncated = await runCase({
    post: () => new Response('{"data":{"id":"ses_trunc', { status: 200, headers: { 'content-type': 'application/json' } }),
    list: (title) => [{ id: 'ses_truncated', title }],
  });
  assert.equal(truncated.err.code, 'SESSION_CREATE_FAILED');
  assert.ok(truncated.calls.includes('DELETE /api/session/ses_truncated'));

  const ctrl = new AbortController();
  const cancelled = await runCase({
    signal: ctrl.signal,
    post: () => { ctrl.abort(); throw new DOMException('Aborted', 'AbortError'); },
    list: (title) => ({ data: [{ id: 'ses_cancelled', title }] }),
  });
  assert.equal(cancelled.err.code, 'SERVE_CANCELLED');
  assert.ok(cancelled.calls.includes('DELETE /api/session/ses_cancelled'));

  const refused = await runCase({
    post: () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); },
    list: () => ({ data: [] }),
  });
  assert.equal(refused.err.code, 'SERVE_UNREACHABLE');
  assert.deepEqual(refused.calls, ['POST /api/session']);
});

test('serveChat: permission-check errors are logged and end the run', async () => {
  const logs = [];
  const list = [{ type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] }];
  let permissionPolls = 0;
  const mock = serveMock({
    lists: [list],
    extra: ({ u, method }) => {
      if (u.pathname === '/api/session/ses_x/permission' && method === 'GET') {
        permissionPolls += 1;
        return jsonReply({ error: { message: 'permission backend down' } }, 500);
      }
      return null;
    },
  });
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: SESSION_BODY,
      fetchImpl: mock.fetchImpl,
      pollMs: 1,
      timeoutMs: 5000,
      log: (line) => logs.push(line),
    }),
    (err) => err.code === 'SERVE_PERMISSION_REJECTED',
  );
  assert.equal(permissionPolls, 3);
  assert.ok(
    logs.some((line) => /permission check failed \(HTTP 500/.test(line)),
    `permission check error was logged: ${logs.join('\n')}`,
  );
});

test('serveChat: surfaces newest assistant error when idle failed/interrupted has no error', async () => {
  const cases = [
    {
      outcome: 'interrupted',
      expectedCode: 'SERVE_RUN_INTERRUPTED',
      assistantError: { type: 'aborted', message: 'Step interrupted' },
      expectedType: 'aborted',
      expectedStatus: undefined,
      expectedRetryAfterMs: undefined,
    },
    {
      outcome: 'failed',
      expectedCode: 'SERVE_RUN_FAILED',
      assistantError: { type: 'provider.rate-limit', message: 'Slow down', status: 429, retryAfter: '45' },
      expectedType: 'provider.rate-limit',
      expectedStatus: 429,
      expectedRetryAfterMs: 45000,
    },
  ];
  for (const testCase of cases) {
    const list = [
      { type: 'idle', outcome: testCase.outcome, time: { created: 31 } },
      {
        id: 'msg_assistant',
        type: 'assistant',
        time: { created: 20, completed: 21 },
        finish: 'error',
        error: testCase.assistantError,
        content: [{ type: 'text', text: 'partial' }],
      },
      { type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'hi' }] },
    ];
    const mock = serveMock({ lists: [list] });
    await assert.rejects(
      serveChat({
        server: { url: 'http://serve.test', password: 'pw' },
        modelId: 'm',
        body: SESSION_BODY,
        fetchImpl: mock.fetchImpl,
        pollMs: 1,
        timeoutMs: 5000,
      }),
      (err) => {
        assert.equal(err.code, testCase.expectedCode);
        assert.equal(err.outcome, testCase.outcome);
        assert.equal(err.errorType, testCase.expectedType);
        assert.equal(err.errorStatus, testCase.expectedStatus);
        assert.equal(err.retryAfterMs, testCase.expectedRetryAfterMs);
        assert.match(err.message, new RegExp(testCase.assistantError.message));
        return true;
      },
    );
    assert.equal(mock.polls(), 1);
    assert.ok(mock.calls.includes('DELETE /api/session/ses_x'));
  }
});

test('accurate attribution: serveRan failure has no lane suffix/stale retry-after/authFailure and is non-retryable', async (t) => {
  const hits = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    hits.push(`${u.host}${u.pathname}`);
    if (u.host === 'inference.test') {
      return jsonReply(
        { type: 'error', error: { type: 'forbidden', message: 'Access denied: token not authorised' } },
        403,
        { 'retry-after': '3922' },
      );
    }
    if (u.host === 'other.test') {
      return new Response(laneSse('other-model', 'SHOULD NOT BE CALLED'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }],
      ['other', { baseUrl: 'https://other.test/v1', token: 'tok-other', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
      { id: 'other/other-model', provider: 'other', modelId: 'other-model' },
    ],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 77, exited: false, close() {} }),
    chatImpl: async () => {
      throw new OpenBridgeError('opencode serve did not answer before the timeout', {
        code: 'SERVE_TIMEOUT',
        timeoutMs: 5000,
        elapsedMs: 5000,
      });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: false,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 504, res.raw);
  assert.equal(res.json().error.type, 'api_error');
  assert.match(res.json().error.message, /OpenCode model run timed out after 5s/);
  assert.doesNotMatch(res.json().error.message, /local opencode serve failed/);
  assert.ok(!res.json().error.message.includes('free lane also failed'), 'no bogus lane suffix when serve ran');
  assert.equal(res.headers['retry-after'], undefined, 'no stale lane retry-after on a serve failure');
  assert.equal(res.headers['x-should-retry'], 'true');
  assert.ok(!hits.some((hit) => hit.startsWith('other.test')), 'lane 403 must not trigger auth failover when serve ran');
});

test('retry-after helpers parse seconds/dates and format lane diagnostics sensibly', () => {
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs('90'), 90000);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('not-a-date'), null);
  const now = 1_800_000_000_000;
  assert.equal(remainingCooldownSeconds({ expiresAt: now + 4200 }, now), 5);
  assert.equal(remainingCooldownSeconds({ expiresAt: now + 1 }, now), 1);
  assert.equal(
    formatLaneFailure({ status: 429, message: 'Free usage limit reached', retryAfter: '90' }, now),
    'HTTP 429: Free usage limit reached, retry-after 90s',
  );
  assert.equal(
    formatLaneFailure({ status: 429, message: 'quota', retryAfter: '0' }, now),
    'HTTP 429: quota',
  );
  assert.equal(
    formatLaneFailure({ status: 429, message: 'quota', retryAfterMs: 45000 }, now),
    'HTTP 429: quota, retry-after 45s',
  );
});

test('live service catalog: authenticated /api/model + /api/provider + /api/credential, live names, console providers, cache', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const seenAuth = [];
  const service = await startServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    if (req.url === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '2.6.3', pid: 1234 }));
      return;
    }
    if (req.url === '/api/model') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'deepseek-v4.1-flash-free',
              modelID: 'deepseek-v4.1-flash-free',
              providerID: 'opencode',
              type: 'chat',
              name: 'DeepSeek V4.1 Flash 1214 Free',
              package: '@opencode/ai/providers/openai-compatible',
              settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
              headers: { 'x-opencode-org-id': 'org-demo' },
              capabilities: { tools: true },
              enabled: true,
              status: 'active',
              variants: { low: {}, high: {} },
            },
            {
              id: 'muse-ember-1.1-free',
              modelID: 'muse-ember-1.1-free',
              providerID: 'opencode',
              type: 'chat',
              name: 'Muse Ember 1.1 Free',
              package: '@opencode/ai/providers/openai/responses',
              settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
              headers: { 'x-opencode-org-id': 'org-demo' },
              enabled: true,
              status: 'active',
            },
            { id: 'disabled-free', modelID: 'disabled-free', providerID: 'opencode', type: 'chat', name: 'Disabled', package: '@opencode/ai/providers/openai-compatible', enabled: false },
            { id: 'image-model', modelID: 'image-model', providerID: 'opencode', type: 'image', name: 'Image', package: '@opencode/ai/providers/openai-compatible', enabled: true },
            {
              id: 'gemini-4-carbon',
              modelID: 'gemini-4-carbon',
              providerID: 'console-bansos-kavin-server',
              name: 'gemini-4-carbon',
              package: '@opencode/ai/providers/openai-compatible',
              settings: { baseURL: 'https://opencode.ai/inference/custom/conn_01M9DBWVJ3J97FC9QV5RZN1A1Q' },
              headers: { 'x-org-id': 'org-console' },
              enabled: true,
              status: 'active',
            },
            {
              id: 'particle',
              modelID: 'particle',
              providerID: 'console-freepi',
              name: 'Particle',
              package: '@opencode/ai/providers/openai-compatible',
              settings: { baseURL: 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P' },
              enabled: true,
              status: 'active',
            },
            {
              id: 'infinall-web',
              modelID: 'infinall-web',
              providerID: 'infinall-bridge',
              name: 'Infinall Web',
              package: '@opencode/ai/providers/openai-compatible',
              settings: { baseURL: 'http://127.0.0.1:8765/v1' },
              enabled: true,
              status: 'active',
            },
            {
              id: 'gemini-x',
              modelID: 'gemini-x',
              providerID: 'google',
              type: 'chat',
              name: 'Gemini X',
              package: '@opencode/ai/providers/google/interactions',
              settings: { baseURL: 'https://generativelanguage.googleapis.com/v1beta' },
              enabled: true,
              status: 'active',
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/provider') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'opencode', integrationID: 'opencode', name: 'OpenCode API', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' }, headers: { 'x-opencode-org-id': 'org-demo' } },
            { id: 'console-bansos-kavin-server', integrationID: 'opencode', name: 'Kavinraja D / Bansos-Kavin-Server', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/custom/conn_01M9DBWVJ3J97FC9QV5RZN1A1Q' } },
            { id: 'console-freepi', integrationID: 'opencode', name: 'Kavinraja D / freepi', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P' } },
            { id: 'console-runcomputer', integrationID: 'opencode', name: 'Kavinraja D / Runcomputer', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/custom/conn_01M9ZA906HWRP5B5HEKYFH3M2S' } },
            { id: 'infinall-bridge', name: 'Infinall Web Bridge (Local)', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'http://127.0.0.1:8765/v1' } },
            { id: 'google', integrationID: 'google', name: 'Google', package: '@opencode/ai/providers/google/interactions', settings: { baseURL: 'https://generativelanguage.googleapis.com/v1beta' } },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/credential') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { integrationID: 'opencode', active: false, value: { type: 'api', key: 'expired-key-123456' } },
            { integrationID: 'opencode', active: true, value: { type: 'oauth', access: 'active-oauth-token-123456', refresh: 'refresh', methodID: 'device' } },
            { integrationID: 'google', active: true, value: { type: 'api', key: 'google-active-key-123456' } },
            { integrationID: 'nvidia', active: false, value: { type: 'api', key: 'inactive-key-123456' } },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  t.after(() => service.close());

  const home = await mkdtemp(join(tmpdir(), 'ob-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.local', 'state', 'opencode'), { recursive: true });
  await writeFile(
    join(home, '.local', 'state', 'opencode', 'service.json'),
    JSON.stringify({ url: `http://127.0.0.1:${portOf(service)}`, password: 'pw_secret' }),
  );

  const info = await readOpencodeServiceInfo({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(info.ok, true);
  assert.equal(info.url, `http://127.0.0.1:${portOf(service)}`);
  assert.equal(info.info.version, '2.6.3');

  const catalog = await fetchOpencodeServiceCatalog({
    homedir: home,
    env: {},
    platform: 'linux',
    forceRefresh: true,
    allowSpawn: false,
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  assert.equal(catalog.version, '2.6.3');
  assert.equal(catalog.cached, undefined);
  const expectedAuth = `Basic ${Buffer.from('opencode:pw_secret').toString('base64')}`;
  assert.ok(seenAuth.length >= 4 && seenAuth.every((h) => h === expectedAuth), 'service API uses Basic auth');
  assert.ok(!JSON.stringify(catalog).includes('pw_secret'), 'service password never appears in catalog output');

  const byId = new Map(catalog.models.map((m) => [`${m.provider}/${m.modelId}`, m]));
  assert.equal(byId.get('opencode/deepseek-v4.1-flash-free').name, 'DeepSeek V4.1 Flash 1214 Free');
  assert.deepEqual(byId.get('opencode/deepseek-v4.1-flash-free').variants, { low: {}, high: {} });
  assert.equal(byId.get('opencode/deepseek-v4.1-flash-free').protocol, 'openai-chat');
  assert.equal(byId.get('opencode/deepseek-v4.1-flash-free').headers['x-opencode-org-id'], 'org-demo');
  assert.equal(byId.get('opencode/deepseek-v4.1-flash-free').free, true);
  assert.equal(byId.get('opencode/muse-ember-1.1-free').protocol, 'openai-responses');
  assert.equal(byId.has('opencode/disabled-free'), false);
  assert.equal(byId.has('opencode/image-model'), false);
  assert.equal(byId.get('console-bansos-kavin-server/gemini-4-carbon').integrationID, 'opencode');
  assert.equal(byId.get('console-bansos-kavin-server/gemini-4-carbon').baseUrl, 'https://opencode.ai/inference/custom/conn_01M9DBWVJ3J97FC9QV5RZN1A1Q');
  assert.equal(byId.get('console-bansos-kavin-server/gemini-4-carbon').headers['x-org-id'], 'org-console');
  assert.equal(byId.get('console-freepi/particle').name, 'Particle');
  assert.equal(byId.get('infinall-bridge/infinall-web').baseUrl, 'http://127.0.0.1:8765/v1');
  assert.equal(byId.get('google/gemini-x').protocol, 'google-interactions');
  assert.equal(catalog.providerById['console-runcomputer'], undefined, '0-model provider hidden');
  assert.equal(catalog.credentials.opencode.access, 'active-oauth-token-123456');
  assert.equal(catalog.credentials.opencode.key, undefined, 'inactive auth entry ignored');
  assert.equal(catalog.credentials.google.key, 'google-active-key-123456');
  assert.equal(catalog.credentials.nvidia, undefined, 'inactive provider credential ignored');

  // TTL cache: second call uses cached value without hitting the service.
  const cached = await fetchOpencodeServiceCatalog({
    homedir: home,
    env: {},
    platform: 'linux',
    allowSpawn: false,
    fetchImpl: async () => { throw new Error('cache should be used'); },
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(cached.models.length, catalog.models.length);
  // forceRefresh bypasses the cache.
  const refreshed = await fetchOpencodeServiceCatalog({ homedir: home, env: {}, platform: 'linux', forceRefresh: true, allowSpawn: false });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.cached, undefined);
});

test('live catalog + active credential selection: console/keyless providers connect, opencode-go hidden, resolveUpstream honest', async (t) => {
  const home = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_expired_legacy' } } });
  const base = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  const live = makeLiveCatalog([
    {
      id: 'opencode',
      integrationID: 'opencode',
      label: 'OpenCode API',
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      headers: { 'x-opencode-org-id': 'org-demo' },
      models: [
        { modelId: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free', free: true },
        { modelId: 'big-pickle', name: 'Big Pickle', free: true },
      ],
    },
    {
      id: 'console-freepi',
      integrationID: 'opencode',
      label: 'Kavinraja D / freepi',
      baseUrl: 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P',
      models: [{ modelId: 'particle', name: 'Particle' }],
    },
    {
      id: 'infinall-bridge',
      label: 'Infinall Web Bridge (Local)',
      baseUrl: 'http://127.0.0.1:8765/v1',
      models: [{ modelId: 'infinall-web', name: 'Infinall Web' }],
    },
    { id: 'console-runcomputer', integrationID: 'opencode', label: 'Kavinraja D / Runcomputer', models: [] },
  ]);
  live.credentials = { opencode: { type: 'oauth', access: 'active-oauth-token-123456' } };

  const discovery = mergeDiscoveryAuth(base, live.credentials, 'service');
  discovery.liveCatalog = live;
  assert.equal(discovery.auth.opencode.access, 'active-oauth-token-123456');
  assert.equal(discovery.authSources.opencode, 'service');
  assert.equal(selectOpencodeCredential({ pid: 'opencode', discovery }).source, 'service');
  assert.equal(selectOpencodeCredential({ pid: 'opencode', discovery }).credential.access, 'active-oauth-token-123456');

  const providers = listConnectedProviders({ discovery, env: {} });
  const byId = new Map(providers.map((p) => [p.id, p]));
  assert.ok(byId.has('opencode'));
  assert.equal(byId.get('opencode').token, 'active-oauth-token-123456');
  assert.equal(byId.get('opencode').viaServe, true);
  assert.equal(byId.get('opencode').freeModels.has('big-pickle'), true);
  assert.equal(byId.get('opencode').modelMeta['deepseek-v4.1-flash-free'].name, 'DeepSeek V4.1 Flash 1214 Free');
  assert.equal(byId.get('console-freepi').viaServe, true);
  assert.equal(byId.get('console-freepi').routable, true);
  assert.equal(byId.get('console-freepi').connected, true);
  assert.equal(byId.get('console-freepi').modelMeta.particle.baseUrl, 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P');
  assert.equal(byId.get('infinall-bridge').viaServe, true, 'keyless local provider runs through serve');
  assert.equal(byId.get('infinall-bridge').routable, true);
  assert.equal(byId.has('console-runcomputer'), false, 'empty provider hidden');
  assert.equal(byId.has('opencode-go'), false, 'unentitled opencode-go hidden');

  // Live catalog is authoritative for sync: stale names/cache/CLI ids cannot override.
  discovery.modelsCache = {
    opencode: {
      name: 'Stale OpenCode',
      models: {
        'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', name: 'Stale Old Name' },
        'removed-model': { id: 'removed-model', name: 'Removed Model' },
      },
    },
  };
  const synced = await syncProviderCatalog({
    provider: byId.get('opencode'),
    discovery,
    allowedIds: new Set(['removed-model']),
    fetchImpl: async () => { throw new Error('live service sync must not fetch /models'); },
  });
  assert.equal(synced.source, 'opencode-service');
  assert.deepEqual(synced.models.map((m) => m.modelId).sort(), ['big-pickle', 'deepseek-v4.1-flash-free']);
  const liveDeep = synced.models.find((m) => m.modelId === 'deepseek-v4.1-flash-free');
  assert.equal(liveDeep.name, 'DeepSeek V4.1 Flash 1214 Free');
  assert.equal(liveDeep.baseUrl, 'https://opencode.ai/inference/openai/v1');
  assert.equal(liveDeep.integrationID, 'opencode');
  assert.equal(liveDeep.headers['x-opencode-org-id'], 'org-demo');

  const resolved = await resolveUpstream({
    discovery,
    providerOverride: 'opencode',
    modelOverride: 'deepseek-v4.1-flash-free',
    env: {},
  });
  assert.equal(resolved.providerId, 'opencode');
  assert.equal(resolved.model, 'deepseek-v4.1-flash-free');
  assert.equal(resolved.token, 'active-oauth-token-123456');
  assert.equal(resolved.baseUrl, 'https://opencode.ai/inference/openai/v1');
  assert.ok(resolved.models.some((m) => m.name === 'DeepSeek V4.1 Flash 1214 Free'));

  const consoleUp = await resolveUpstream({ discovery, providerOverride: 'console-freepi', env: {} });
  assert.equal(consoleUp.providerId, 'console-freepi');
  assert.equal(consoleUp.model, 'particle');
  assert.equal(consoleUp.providerLabel, 'Kavinraja D / freepi');
  assert.equal(consoleUp.baseUrl, 'https://opencode.ai/inference/custom/conn_01MA1ZBWBY96ZBZ6KRJCYWT12P');
  assert.equal(consoleUp.tokenSource, 'live-catalog');

  await assert.rejects(
    resolveUpstream({ discovery, providerOverride: 'opencode-go', env: {} }),
    (err) => err.code === 'PROVIDER_NOT_AVAILABLE' && /not available in the live OpenCode catalog/i.test(err.message),
  );
  await assert.rejects(
    resolveUpstream({ discovery, providerOverride: 'opencode', modelOverride: 'missing-model', env: {} }),
    (err) => err.code === 'MODEL_NOT_AVAILABLE' && /not in the live OpenCode catalog/i.test(err.message),
  );
});

test('live service catalog: spawns a short-lived serve when service.json is missing and closes it; offline returns unavailable gracefully', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const home = await makeHome(t, { auth: { opencode: { type: 'api', key: 'oc_sk_fixture_123456' } } });
  const fakeChild = new EventEmitter();
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  fakeChild.pid = 7777;
  fakeChild.exitCode = null;
  fakeChild.killed = false;
  fakeChild.killedSignal = null;
  fakeChild.kill = (signal) => { fakeChild.killed = true; fakeChild.killedSignal = signal; };
  let spawnedArgs = null;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    assert.equal(u.hostname, 'spawned.test');
    if (u.pathname === '/api/info') return jsonReply({ version: '9.9.9' });
    if (u.pathname === '/api/model') {
      return jsonReply({
        data: [{ id: 'big-pickle', modelID: 'big-pickle', providerID: 'opencode', type: 'chat', name: 'Big Pickle', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' }, enabled: true, status: 'active' }],
      });
    }
    if (u.pathname === '/api/provider') {
      return jsonReply({ data: [{ id: 'opencode', integrationID: 'opencode', name: 'OpenCode API', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' } }] });
    }
    if (u.pathname === '/api/credential') return jsonReply({ data: [] });
    return jsonReply({}, 404);
  };
  const discovery = findOpenCode({ homedir: home, env: {}, platform: 'linux' });
  const catalog = await fetchOpencodeServiceCatalog({
    discovery,
    homedir: home,
    env: {},
    platform: 'linux',
    binary: 'opencode',
    allowSpawn: true,
    forceRefresh: true,
    fetchImpl,
    spawnImpl: (exe, args) => {
      spawnedArgs = { exe, args };
      queueMicrotask(() => {
        fakeChild.stdout.emit('data', Buffer.from('server listening on http://spawned.test:1234\nserver password pw_spawn\n'));
      });
      return fakeChild;
    },
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  assert.equal(catalog.spawned, true);
  assert.equal(catalog.version, '9.9.9');
  assert.equal(catalog.models[0].name, 'Big Pickle');
  assert.ok(spawnedArgs && spawnedArgs.args.includes('serve') && spawnedArgs.args.includes('--port'), 'spawn args include serve');
  assert.equal(fakeChild.killed, true, 'short-lived server was closed after catalog fetch');

  const offlineHome = await mkdtemp(join(tmpdir(), 'ob-offline-'));
  t.after(() => rm(offlineHome, { recursive: true, force: true }));
  await mkdir(join(offlineHome, '.local', 'state', 'opencode'), { recursive: true });
  await writeFile(join(offlineHome, '.local', 'state', 'opencode', 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:1', password: 'pw' }));
  const offline = await fetchOpencodeServiceCatalog({
    homedir: offlineHome,
    env: {},
    platform: 'linux',
    allowSpawn: false,
    forceRefresh: true,
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'unreachable');
  assert.deepEqual(offline.models, []);
  assert.deepEqual(offline.providers, []);
});

test('compliance: source and CLI contain no keyless public lane or spoofed client identity code', async () => {
  const banned = [
    'Bearer public',
    'opencode/latest',
    'x-opencode-client',
    'OPENCODE_CORE_TOOLS',
    'OPENCODE_FREE_LANE_BASES',
    'opencodeCliHeaders',
    'SERVE_TEXT_ONLY_PERMISSIONS',
    'SERVE_PERMISSIONS_UNSUPPORTED',
    'OPENBRIDGE_FREE_LANE',
  ];
  const files = ['bin/cli.js', 'src/opencode.js', 'src/proxy.js', 'src/runner.js', 'src/spawn.js', 'src/ui.js', 'src/version.js'];
  for (const rel of files) {
    const text = await readFile(join(PROJECT_ROOT, rel), 'utf8');
    for (const token of banned) {
      assert.equal(text.includes(token), false, `${rel} must not contain ${token}`);
    }
  }
});

test('isServeDeadError: ignores request/run timeouts and aborts, recognizes dead server codes', () => {
  for (const err of [
    { code: 'SERVE_REQUEST_TIMEOUT' },
    { code: 'SERVE_UNREACHABLE', causeCode: 'ABORT_ERR' },
    { causeCode: 'UND_ERR_HEADERS_TIMEOUT' },
    { causeCode: 'ETIMEDOUT' },
    { code: 'SERVE_UNREACHABLE', cause: { code: 'ETIMEDOUT' } },
    { code: 'SERVE_TIMEOUT' },
    { code: 'SERVE_EMPTY_ANSWER' },
    { code: 'SERVE_PERMISSION_REJECTED' },
  ]) {
    assert.equal(isServeDeadError(err), false, `not dead: ${JSON.stringify(err)}`);
  }
  for (const err of [
    { code: 'SERVE_UNREACHABLE' },
    { code: 'SERVER_UNAVAILABLE' },
    { code: 'SERVER_EXITED' },
    { code: 'SERVER_TIMEOUT' },
    { code: 'SERVER_SPAWN_FAILED' },
    { causeCode: 'ECONNREFUSED' },
    { cause: { code: 'ECONNRESET' } },
    { message: 'connect ECONNREFUSED 127.0.0.1' },
  ]) {
    assert.equal(isServeDeadError(err), true, `dead: ${JSON.stringify(err)}`);
  }
});

test('session identity & launch settings sweep: header contract, ephemeral ambiguity, cache invalidation, stale cleanup', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-issue40-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const stateFile = join(cacheHome, 'openbridge', 'state.json');
  const seen = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const p = JSON.parse(raw);
    seen.push(p.model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} }));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${up.address().port}/v1`;
  const makeProviders = () => new Map([
    ['zenmock', { id: 'zenmock', baseUrl: base, apiKey: 'k', compat: 'openai' }],
    ['google', { id: 'google', baseUrl: base, apiKey: 'k', compat: 'openai' }],
  ]);
  const proxyOpts = {
    defaultRoute: { provider: 'zenmock', modelId: 'm-default' },
    haikuRoute: { provider: 'zenmock', modelId: 'm-default' },
    models: [{ id: 'zenmock/m-default' }, { id: 'google/m-alt' }, { id: 'google/m-alt2' }],
    stateEnv,
  };
  const proxy = await startProxy({ ...proxyOpts, providers: makeProviders() });
  t.after(async () => { await proxy.close(); up.close(); });
  const send = (body, headers = {}) => fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: { type: 'object' } }], ...body }),
  });

  // Explicit header saves and restores a pin, and wins over body metadata.
  await send({ model: 'claude-code/google/m-alt' }, { 'x-openbridge-session-id': 'hdr-1' });
  await send({ model: 'sonnet', metadata: { user_id: 'plain-user' } }, { 'x-openbridge-session-id': 'hdr-1' });
  assert.equal(seen.at(-1), 'm-alt');

  // Missing/altered metadata is ephemeral: it must not attach another pin.
  await send({ model: 'sonnet', metadata: { user_id: 'plain-user' } });
  assert.equal(seen.at(-1), 'm-default');
  await send({ model: 'sonnet', metadata: { user_id: 'altered-user' } });
  assert.equal(seen.at(-1), 'm-default');

  // Conflicting/ambiguous explicit headers must stay ephemeral and never fall
  // through to body metadata that points at a saved session pin.
  await send({ model: 'sonnet', metadata: { session_id: 'hdr-1' } }, { 'x-session-id': ['a', 'b'] });
  assert.equal(seen.at(-1), 'm-default');
  await send({ model: 'sonnet', metadata: { session_id: 'hdr-1' } }, { 'x-session-id': 'a, b' });
  assert.equal(seen.at(-1), 'm-default');
  await send({ model: 'sonnet', metadata: { session_id: 'hdr-1' } }, { 'x-session-id': 'not a valid id!' });
  assert.equal(seen.at(-1), 'm-default');

  // Multiple concurrent sessions keep separate pins and do not cross-contaminate.
  await send({ model: 'claude-code/google/m-alt' }, { 'x-openbridge-session-id': 'sess-a' });
  await send({ model: 'claude-code/google/m-alt2' }, { 'x-openbridge-session-id': 'sess-b' });
  await send({ model: 'claude-code/google/m-alt2' }, { 'x-openbridge-session-id': 'sess-resume' });
  await send({ model: 'sonnet', metadata: { session_id: 'sess-b' } }, { 'x-openbridge-session-id': 'sess-a' });
  assert.equal(seen.at(-1), 'm-alt');
  await send({ model: 'sonnet' }, { 'x-session-id': ['sess-a', 'sess-a'] });
  assert.equal(seen.at(-1), 'm-alt', 'duplicate identical header values still identify the session');
  await send({ model: 'sonnet', metadata: { session_id: 'hdr-1' } }, { 'x-openbridge-session-id': 'sess-b' });
  assert.equal(seen.at(-1), 'm-alt2');

  // Resume fallback (no headers/metadata) still restores the resumed session.
  const resumeProxy = await startProxy({ ...proxyOpts, providers: makeProviders(), resumeMode: true, resumeSessionId: 'sess-resume' });
  try {
    const resumed = await fetch(`http://127.0.0.1:${resumeProxy.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sonnet', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: { type: 'object' } }] }),
    });
    assert.equal(resumed.status, 200);
    assert.equal(seen.at(-1), 'm-alt2');
  } finally {
    await resumeProxy.close();
  }

  // Async state cache reflects updates written by another process.
  assert.equal((await readSessionModelAsync('hdr-1', { env: stateEnv })).model, 'claude-code/google/m-alt');
  await new Promise((r) => setTimeout(r, 25));
  await writeFile(stateFile, JSON.stringify({ sessions: { 'hdr-1': { model: 'claude-code/zenmock/m-default', updatedAt: new Date().toISOString() } } }));
  assert.equal((await readSessionModelAsync('hdr-1', { env: stateEnv })).model, 'claude-code/zenmock/m-default');

  // Stale legacy files and per-launch dirs are swept; fresh ones and state survive.
  const [stale, fresh] = ['launch-settings-101-1.json', 'launch-settings-202-2.json'].map((n) => join(cacheHome, 'openbridge', n));
  await Promise.all([writeFile(stale, '{}'), writeFile(fresh, '{}')]);
  const old = new Date(Date.now() - 172800000);
  await utimes(stale, old, old);
  assert.equal(sweepStaleLaunchSettings({ env: stateEnv }), 1);
  await assert.rejects(access(stale));
  await access(fresh);

  const staleDir = join(cacheHome, 'openbridge', 'launch-settings-303-3');
  const freshDir = join(cacheHome, 'openbridge', 'launch-settings-404-4');
  await Promise.all([mkdir(staleDir, { recursive: true }), mkdir(freshDir, { recursive: true })]);
  const staleFile = join(staleDir, 'settings.json');
  const freshFile = join(freshDir, 'settings.json');
  await Promise.all([writeFile(staleFile, '{}'), writeFile(freshFile, '{}')]);
  await Promise.all([utimes(staleFile, old, old), utimes(staleDir, old, old)]);
  const launch = createLaunchSettings({ model: 'claude-code/zenmock/m', env: stateEnv });
  await assert.rejects(access(staleDir));
  await Promise.all([access(fresh), access(freshFile), access(stateFile)]);
  assert.ok(launch.path.startsWith(join(cacheHome, 'openbridge')));
  assert.match(launch.path, /launch-settings-\d+-\d+[\\/]settings\.json$/);
  await access(launch.path);
  launch.cleanup();
  await assert.rejects(access(launch.path));
  await assert.rejects(access(launch.directory));
});

test('session failover uses the saved session model after a 401', async (t) => {
  const hits = [];
  const remembered = [];
  const startMock = async (handler) => {
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const okMock = (tag) => async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const p = JSON.parse(raw);
    hits.push(`${tag}:${p.model}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }], usage: {} }));
  };
  const badUrl = await startMock((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push('bad:m-bad');
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'expired key' } }));
    });
  });
  const sessionUrl = await startMock(okMock('session'));
  const defaultUrl = await startMock(okMock('default'));
  const proxy = await startProxy({
    providers: new Map([
      ['defaultp', { id: 'defaultp', baseUrl: defaultUrl, apiKey: 'k', compat: 'openai' }],
      ['sessionp', { id: 'sessionp', baseUrl: sessionUrl, apiKey: 'k', compat: 'openai' }],
      ['badp', { id: 'badp', baseUrl: badUrl, apiKey: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'defaultp', modelId: 'm-default' },
    haikuRoute: { provider: 'defaultp', modelId: 'm-default' },
    models: [{ id: 'defaultp/m-default' }, { id: 'sessionp/m-sess' }, { id: 'badp/m-bad' }],
    readSessionModel: (id) => (id === 'sess-fail' ? { sessionId: id, model: 'claude-code/sessionp/m-sess' } : null),
    rememberSessionModel: (payload) => { remembered.push(payload); return true; },
  });
  t.after(async () => { await proxy.close(); });
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openbridge-session-id': 'sess-fail' },
    body: JSON.stringify({ model: 'claude-code/badp/m-bad', stream: false, max_tokens: 8, tools: [{ name: 't', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(hits, ['bad:m-bad', 'session:m-sess'], 'failover targets the session saved provider/model');
  const healed = remembered.filter((p) => p.provider === 'sessionp' && p.modelId === 'm-sess');
  assert.equal(healed.length, 1, 'the session pin is healed to the route that served the answer');
});

test('isRetryableFailure classifies only pre-commit transient failures (#9)', () => {
  assert.equal(isRetryableFailure({ ok: false, status: 429 }), true);
  assert.equal(isRetryableFailure({ ok: false, status: 529 }), true);
  assert.equal(isRetryableFailure({ ok: false, status: 503 }), true);
  assert.equal(isRetryableFailure({ ok: false, status: 502 }), true, 'fetch/network failures surface as 502');
  assert.equal(isRetryableFailure({ ok: false, status: 429, quotaRefusal: true }), false, 'hard quota refusals stay terminal');
  assert.equal(isRetryableFailure({ ok: false, status: 400 }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 401, authFailure: true }), false, 'credential failures keep their own branch');
  assert.equal(isRetryableFailure({ ok: false, status: 404 }), false);
  assert.equal(isRetryableFailure({ ok: true, status: 200 }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 503, committed: true }), false, 'never fail over after bytes are committed');
  assert.equal(isRetryableFailure({ ok: false, status: 503, headersSent: true }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 503, downstreamAborted: true }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 503, retryable: false }), false);
  assert.equal(isRetryableFailure(null), false);
});

test('plain 429 fails over to the next provider without invalidating it; hard quota 429 stays terminal (#9)', async (t) => {
  const hits = [];
  const startMock = async (handler) => {
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const okMock = async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const p = JSON.parse(raw);
    hits.push(`good:${p.model}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }], usage: {} }));
  };
  const limitedUrl = await startMock(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    hits.push(`limited:${JSON.parse(raw).model}`);
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'slow down' } }));
  });
  const quotaUrl = await startMock(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    hits.push(`quota:${JSON.parse(raw).model}`);
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Free usage limit reached' } }));
  });
  const goodUrl = await startMock(okMock);
  const proxy = await startProxy({
    providers: new Map([
      ['limitedp', { id: 'limitedp', baseUrl: limitedUrl, apiKey: 'k', compat: 'openai' }],
      ['quotap', { id: 'quotap', baseUrl: quotaUrl, apiKey: 'k', compat: 'openai' }],
      ['goodp', { id: 'goodp', baseUrl: goodUrl, apiKey: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'goodp', modelId: 'm-good' },
    haikuRoute: { provider: 'goodp', modelId: 'm-good' },
    models: [{ id: 'limitedp/m-limited' }, { id: 'quotap/m-quota' }, { id: 'goodp/m-good' }],
  });
  t.after(async () => { await proxy.close(); });
  const post = (model) => fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, max_tokens: 8, tools: [{ name: 't', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] }),
  });
  const res = await post('claude-code/limitedp/m-limited');
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(hits, ['limited:m-limited', 'good:m-good'], 'plain 429 fails over to the default route');
  const quotaRes = await post('claude-code/quotap/m-quota');
  assert.equal(quotaRes.status, 429);
  assert.deepEqual(hits, ['limited:m-limited', 'good:m-good', 'quota:m-quota'], 'hard quota refusal does not fail over');
});

test('an explicit known-provider model request bypasses a stored session pin', async (t) => {
  const hits = [];
  const startMock = async (tag) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const p = JSON.parse(raw);
      hits.push(`${tag}:${p.model}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }], usage: {} }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const pinnedUrl = await startMock('pinned');
  const explicitUrl = await startMock('explicit');
  const remembered = [];
  const proxy = await startProxy({
    providers: new Map([
      ['pinnedp', { id: 'pinnedp', baseUrl: pinnedUrl, apiKey: 'k', compat: 'openai' }],
      ['explicitp', { id: 'explicitp', baseUrl: explicitUrl, apiKey: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'pinnedp', modelId: 'm-default' },
    haikuRoute: { provider: 'pinnedp', modelId: 'm-default' },
    models: [{ id: 'pinnedp/m-pinned' }, { id: 'explicitp/m-explicit' }],
    readSessionModel: (id) => (id === 'sess-explicit' ? { sessionId: id, model: 'claude-code/pinnedp/m-pinned' } : null),
    rememberSessionModel: (payload) => { remembered.push(payload); return true; },
  });
  t.after(async () => { await proxy.close(); });
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openbridge-session-id': 'sess-explicit' },
    body: JSON.stringify({ model: 'explicitp/m-explicit', stream: false, max_tokens: 8, tools: [{ name: 't', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(hits, ['explicit:m-explicit'], 'explicit provider/model request beats the stored session pin');
  assert.equal(remembered.length, 0, 'one-off explicit request does not replace the saved pin');
});

test('explicit raw model bypasses pin for background and bare-resume default requests', async (t) => {
  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const p = JSON.parse(raw);
    hits.push(p.model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const baseOpts = {
    providers: new Map([['pinnedp', { id: 'pinnedp', baseUrl, apiKey: 'k', compat: 'openai' }]]),
    defaultRoute: { provider: 'pinnedp', modelId: 'm-default' },
    haikuRoute: { provider: 'pinnedp', modelId: 'm-default' },
    models: [{ id: 'pinnedp/m-default' }, { id: 'pinnedp/m-pinned' }],
    readSessionModel: (id) => (id === 'sess-edge' ? { sessionId: id, model: 'claude-code/pinnedp/m-pinned' } : null),
    rememberSessionModel: () => true,
  };
  const cases = [
    { label: 'background tool-less default raw model', opts: {}, tools: undefined },
    { label: 'bare resume default raw model', opts: { resumeMode: true }, tools: [{ name: 't', input_schema: { type: 'object' } }] },
  ];
  for (const c of cases) {
    hits.length = 0;
    const proxy = await startProxy({ ...baseOpts, ...c.opts });
    try {
      const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openbridge-session-id': 'sess-edge' },
        body: JSON.stringify({
          model: 'pinnedp/m-default', stream: false, max_tokens: 8,
          ...(c.tools ? { tools: c.tools } : {}),
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(res.status, 200, `${c.label}: ${await res.text()}`);
      assert.deepEqual(hits, ['m-default'], `${c.label}: explicit raw request must bypass the saved pin`);
    } finally {
      await proxy.close();
    }
  }
});

test('one-off explicit raw request does not heal over a usable saved pin after failover', async (t) => {
  const hits = [];
  let sessionReads = 0;
  const remembered = [];
  const startMock = async (tag, status = 200) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const p = JSON.parse(raw);
      hits.push(`${tag}:${p.model}`);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200
        ? { id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }], usage: {} }
        : { error: { message: 'bad credentials' } }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const pinnedUrl = await startMock('pinned');
  const failUrl = await startMock('failing', 401);
  const proxy = await startProxy({
    providers: new Map([
      ['pinnedp', { id: 'pinnedp', baseUrl: pinnedUrl, apiKey: 'k', compat: 'openai' }],
      ['explicitp', { id: 'explicitp', baseUrl: failUrl, apiKey: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'pinnedp', modelId: 'm-default' },
    haikuRoute: { provider: 'pinnedp', modelId: 'm-default' },
    models: [{ id: 'pinnedp/m-pinned' }, { id: 'explicitp/m-explicit' }],
    readSessionModel: () => {
      sessionReads += 1;
      return sessionReads === 1 ? { sessionId: 'sess-fail-oneoff', model: 'claude-code/pinnedp/m-pinned' } : null;
    },
    rememberSessionModel: (payload) => { remembered.push(payload); return true; },
  });
  t.after(async () => { await proxy.close(); });
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openbridge-session-id': 'sess-fail-oneoff' },
    body: JSON.stringify({ model: 'explicitp/m-explicit', stream: false, max_tokens: 8, tools: [{ name: 't', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(hits, ['failing:m-explicit', 'pinned:m-default'], 'failover serves the request after the one-off route fails');
  assert.equal(remembered.length, 0, 'failover from a one-off explicit request does not replace the usable saved pin');
});

test('routing hardening: custom models, aliases, preferredRoute, CAS, and invalid alias errors', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-rt-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: cacheHome }, def = { provider: 'p1', modelId: 'm-def' }, haiku = { provider: 'p1', modelId: 'm-haiku' };
  const models = [{ id: 'p1/m-def', provider: 'p1', modelId: 'm-def' }, { id: 'p1/opus-coder-v2', provider: 'p1', modelId: 'opus-coder-v2' }, { id: 'p2/m-fast', provider: 'p2', modelId: 'm-fast' }, { id: 'p2/m-smart', provider: 'p2', modelId: 'm-smart' }];
  for (const [m, exp] of [['acme/opus-coder-v2', false], ['myorg/background-llm', false], ['claude-haiku-4-5-20251001', true]]) assert.equal(isAliasRequest(m, m, 'claude-code/p1/m-def', def, haiku), exp);
  assert.equal(anthropicToOpenai({ model: 'acme/haiku-coder-v2', messages: [{ role: 'user', content: 'hi' }] }, { model: 'm-def', haikuModel: 'm-haiku' }).model, 'm-def');
  assert.deepEqual(resolveModelAliases({ config: { aliases: { fast: 'p2/m-fast' } }, env: { OPENBRIDGE_ALIASES: 'smart=p2/m-smart' }, models, providerIds: ['p1', 'p2'] }), { fast: { provider: 'p2', modelId: 'm-fast' }, smart: { provider: 'p2', modelId: 'm-smart' } });
  assert.throws(() => resolveModelAliases({ config: { aliases: { bad: 'missing/m' } }, models, providerIds: ['p1', 'p2'] }), /not found/);
  assert.throws(() => resolveModelAliases({ config: { aliases: ['bad'] }, models, providerIds: ['p1', 'p2'] }), /expected an object/);
  const seen = [];
  const up = await startServer((req, res) => { let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => { const p = JSON.parse(raw); seen.push(p.model); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'c1', model: p.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} })); }); });
  const mkProv = () => new Map([['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${portOf(up)}/v1`, token: 'k', compat: 'openai' }], ['p2', { id: 'p2', baseUrl: `http://127.0.0.1:${portOf(up)}/v1`, token: 'k', compat: 'openai' }]]);
  assert.deepEqual(resolveSafeBackgroundRoute({ defaultRoute: def, haikuRoute: haiku, requestedRoute: haiku, providers: mkProv(), invalidProviders: new Set(), alias: true, preferredRoute: { provider: 'p2', modelId: 'm-fast' } }), { provider: 'p2', modelId: 'm-fast' });
  assert.throws(() => startProxy({ providers: mkProv(), defaultRoute: def, models, aliases: { bad: 'missing/m' } }), /not found/);
  const proxy = await startProxy({ providers: mkProv(), defaultRoute: def, haikuRoute: def, models, aliases: { fast: 'p2/m-fast', smart: 'p2/m-smart' }, stateEnv: env });
  for (const [body, expected] of [[{ model: 'p1/opus-coder-v2', tools: [{ name: 't', input_schema: { type: 'object' } }] }, 'opus-coder-v2'], [{ model: 'fast', tools: [{ name: 't', input_schema: { type: 'object' } }] }, 'm-fast'], [{ model: 'claude-haiku-4-5-20251001' }, 'm-fast'], [{ model: 'smart', tools: [{ name: 't', input_schema: { type: 'object' } }] }, 'm-smart']]) {
    await request(proxy.port, { body: { stream: false, max_tokens: 8, metadata: { user_id: 'user_session_s-alias' }, messages: [{ role: 'user', content: 'hi' }], ...body } });
    assert.equal(seen.at(-1), expected);
  }
  assert.equal(rememberSessionModel({ sessionId: 's1', provider: 'p1', modelId: 'm1', env }), true);
  const pin1 = readSessionModel('s1', { env });
  assert.equal(pin1.revision, 1);
  assert.equal(rememberSessionModel({ sessionId: 's1', provider: 'p1', modelId: 'm2', expectedRevision: pin1.revision, env }), true);
  assert.equal(rememberSessionModel({ sessionId: 's1', provider: 'p1', modelId: 'stale', expectedRevision: pin1.revision, env }), false);
  assert.equal(readSessionModel('s1', { env }).model, 'claude-code/p1/m2');
  const bad = await startServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad"}}'); });
  const ok = await startServer((req, res) => setTimeout(() => { rememberSessionModel({ sessionId: 's-heal', provider: 'p2', modelId: 'm-new', env }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"ok"}}],"usage":{}}'); }, 25));
  rememberSessionModel({ sessionId: 's-heal', provider: 'badp', modelId: 'm-bad', env });
  const healProxy = await startProxy({ providers: new Map([['badp', { baseUrl: `http://127.0.0.1:${portOf(bad)}`, token: 'x', compat: 'openai' }], ['p2', { baseUrl: `http://127.0.0.1:${portOf(ok)}`, token: 'y', compat: 'openai' }]]), defaultRoute: { provider: 'p2', modelId: 'm-ok' }, models: [{ id: 'badp/m-bad', provider: 'badp', modelId: 'm-bad' }, { id: 'p2/m-ok', provider: 'p2', modelId: 'm-ok' }, { id: 'p2/m-new', provider: 'p2', modelId: 'm-new' }], stateEnv: env });
  t.after(() => { up.close(); proxy.close(); bad.close(); ok.close(); healProxy.close(); });
  assert.equal((await request(healProxy.port, { body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: 'user_session_s-heal' }, messages: [{ role: 'user', content: 'hi' }] } })).status, 200);
  assert.equal(readSessionModel('s-heal', { env }).model, 'claude-code/p2/m-new');
});

test('favorites: state preservation, dedupe/cap, /v1/models, auto-selection, and CLI', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-fav-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const sEnv = { XDG_CACHE_HOME: cacheHome };
  await mkdir(join(cacheHome, 'openbridge'), { recursive: true });
  await writeFile(join(cacheHome, 'openbridge', 'state.json'), JSON.stringify({ customKey: 'keep-me' }));
  assert.equal(addFavorite({ model: 'invalid-no-provider', env: sEnv }), false);
  assert.ok(addFavorite({ provider: 'nvidia', modelId: 'nvidia/nemotron-a', env: sEnv }) && addFavorite({ model: 'claude-code/NVIDIA/nemotron-a', env: sEnv }));
  assert.equal(readFavorites({ env: sEnv }).length, 1);
  assert.ok(rememberSessionModel({ sessionId: 's1', provider: 'p1', modelId: 'm1', env: sEnv }) && await rememberSessionModelAsync({ sessionId: 's2', provider: 'p1', modelId: 'm2', env: sEnv }) && rememberModelSelection({ provider: 'p1', modelId: 'm3', env: sEnv }));
  const raw = JSON.parse(await readFile(join(cacheHome, 'openbridge', 'state.json'), 'utf8'));
  assert.ok(raw.customKey === 'keep-me' && raw.favorites.length === 1 && raw.sessions.s1 && raw.sessions.s2);
  for (let i = 0; i < 55; i++) addFavorite({ provider: 'p2', modelId: `m-${i}`, env: sEnv });
  assert.ok(readFavorites({ env: sEnv }).length === 50 && removeFavorite({ model: 'p2/m-54', env: sEnv }) && !removeFavorite({ model: 'p2/m-54', env: sEnv }));
  const models = [{ id: 'p1/m1', provider: 'p1', modelId: 'm1' }, { id: 'p2/m-10', provider: 'p2', modelId: 'm-10' }];
  assert.ok(selectInitialModel({ models, providerIds: ['p1', 'p2'] }).modelId === 'm1' && selectInitialModel({ models, providerIds: ['p1', 'p2'], preferFavorites: true, favorites: [{ provider: 'p2', modelId: 'm-10' }] }).modelId === 'm-10');
  const proxy = await startProxy({ providers: new Map([['p1', { baseUrl: 'http://127.0.0.1:1/v1', token: 'k', compat: 'openai' }], ['p2', { baseUrl: 'http://127.0.0.1:1/v1', token: 'k', compat: 'openai' }]]), defaultRoute: { provider: 'p1', modelId: 'm1' }, models, favorites: [{ provider: 'p2', modelId: 'm-10' }] });
  const srv = await startServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: `${req.url.split('/')[1]}-model` }] })); });
  t.after(() => { proxy.close(); srv.close(); });
  const all = (await request(proxy.port, { method: 'GET', path: '/v1/models' })).json();
  assert.ok(all.data[1].id === 'claude-code/p2/m-10' && all.data[1].is_favorite === true && all.data[0].is_favorite === false);
  assert.deepEqual((await request(proxy.port, { method: 'GET', path: '/v1/models?favorite=true' })).json().data.map((m) => m.id), ['claude-code/p2/m-10']);
  assert.deepEqual((await request(proxy.port, { method: 'GET', path: '/v1/models?favorite=false' })).json().data.map((m) => m.id), ['claude-code/p1/m1']);
  assert.equal((await request(proxy.port, { method: 'GET', path: '/v1/models?favorite=maybe' })).status, 400);

  await writeFile(join(cacheHome, 'openbridge', 'state.json'), 'not-json');
  assert.deepEqual(readFavorites({ env: sEnv }), [], 'corrupt favorites degrade to an empty list');

  const home = await makeHome(t, { config: { provider: { alpha: { options: { baseURL: `http://127.0.0.1:${portOf(srv)}/alpha/v1`, apiKey: 'k' } }, beta: { options: { baseURL: `http://127.0.0.1:${portOf(srv)}/beta/v1`, apiKey: 'k' } } }, model: 'alpha/alpha-model' } });
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'fake.cjs'), `if (process.argv[2] === 'models') console.log('alpha/alpha-model\\nbeta/beta-model'); else if (process.argv[2] === '--version') console.log('2.5.1');`);
  const shim = join(home, 'bin', process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${join(home, 'fake.cjs')}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${join(home, 'fake.cjs')}" "$@"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);
  const env = { ...process.env, PATH: join(home, 'bin'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'local'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') };
  const run = (...args) => new Promise((res, rej) => { const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], { cwd: home, env, timeout: 12000 }); let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d)); c.once('error', rej); c.once('close', (status) => res({ status, stdout, stderr })); });
  assert.ok(/Pinned claude-code\/beta\/beta-model/.test((await run('favorites', 'add', 'beta/beta-model')).stdout) && (await run('favorites', 'add', 'nope/bad')).status === 1);
  assert.ok(/claude-code\/beta\/beta-model/.test((await run('favorites', 'list')).stdout) && /Models \(1 favorite across providers\):\n  claude-code\/beta\/beta-model \[favorite\]/.test((await run('--list', '--favorites')).stdout));
  assert.ok((await run('favorites', 'remove', 'beta/beta-model')).status === 0 && (await run('favorites', 'remove', 'beta/beta-model')).status === 1);
  assert.ok(/Pinned claude-code\/beta\/beta-model/.test((await run('pin', 'beta/beta-model')).stdout));
  assert.ok((await run('unpin', 'beta/beta-model')).status === 0);
});

test('stats: aggregation, bucket pruning, concurrent writes, proxy flush, and CLI flags', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-stats-')); t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const sEnv = { XDG_CACHE_HOME: cacheHome }, now = Date.UTC(2026, 11, 18, 12, 0, 0);
  await mkdir(join(cacheHome, 'openbridge'), { recursive: true });
  await writeFile(join(cacheHome, 'openbridge', 'state.json'), JSON.stringify({ customKey: 'keep-me' }));
  for (let i = 0; i < 32; i++) recordStats({ provider: 'p0', modelId: 'm0', ok: true, latencyMs: 10, inputTokens: 1, outputTokens: 1, ts: now - i * 86400e3 }, { env: sEnv });
  assert.equal(Object.keys(readOpenbridgeState({ env: sEnv }).stats.buckets).length, 30); resetStats({ env: sEnv });
  await Promise.all(Array.from({ length: 6 }, (_, i) => recordStatsAsync({ provider: 'p1', modelId: 'm1', ok: true, latencyMs: (i + 1) * 10, free: true, inputTokens: 100, outputTokens: 20, cacheReadTokens: 25, cacheWriteTokens: 5, ts: now }, { env: sEnv })));
  recordStats({ provider: 'p2', modelId: 'm2', ok: false, status: 401, authFailure: true, latencyMs: 5, ts: now - 3 * 86400e3 }, { env: sEnv });
  const all = readStats({ now, env: sEnv }), d1 = readStats({ since: '24h', now, env: sEnv });
  assert.ok(all.totals.attempts === 7 && all.totals.ok === 6 && all.totals.errors === 1 && all.totals.free === 6 && all.totals.paid === 1 && all.tokens.input === 600 && all.cache.read === 150 && all.cache.hitRate === 0.2 && all.latency.minMs === 5 && all.latency.maxMs === 60 && d1.totals.attempts === 6);
  const bad = await startServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad"}}'); });
  const good = await startServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":12,"completion_tokens":4}}'); });
  const proxy = await startProxy({ providers: new Map([['badp', { baseUrl: `http://127.0.0.1:${portOf(bad)}`, token: 'x', compat: 'openai' }], ['goodp', { baseUrl: `http://127.0.0.1:${portOf(good)}`, token: 'y', compat: 'openai' }]]), defaultRoute: { provider: 'badp', modelId: 'm-bad' }, haikuRoute: { provider: 'goodp', modelId: 'm-good' }, models: [{ id: 'badp/m-bad', provider: 'badp', modelId: 'm-bad' }, { id: 'goodp/m-good', provider: 'goodp', modelId: 'm-good' }], stateEnv: sEnv });
  t.after(() => { bad.close(); good.close(); });
  assert.equal((await request(proxy.port, { body: fullAnthropicBody({ max_tokens: 0 }) })).status, 400);
  assert.equal((await request(proxy.port, { path: '/v1/messages/count_tokens', body: fullAnthropicBody() })).status, 200);
  assert.equal((await request(proxy.port, { body: { model: 'sonnet', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] } })).status, 200);
  await proxy.close();
  const runCli = (...args) => new Promise((res, rej) => { const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], { env: { ...process.env, ...sEnv }, timeout: 12000 }); let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d)); c.once('error', rej); c.once('close', (status) => res({ status, stdout, stderr })); });
  const parsed = JSON.parse((await runCli('stats', '--json')).stdout);
  // Seven seeded attempts plus one 401 and its successful fallback. Neither local call counts.
  assert.equal(parsed.totals.attempts, 9);
  assert.equal(parsed.models.find((m) => m.provider === 'badp').attempts, 1);
  assert.equal(parsed.models.find((m) => m.provider === 'goodp').attempts, 1);
  assert.equal(parsed.failover.attempts, 1);
  assert.equal(parsed.failover.authFailures, 2);
  assert.equal(parsed.tokens.input, 612);
  const plain = (await runCli('stats')).stdout;
  assert.match(plain, /Attempts: 9 \(7 ok, 2 err\)/);
  assert.match(plain, /goodp\/m-good: attempts=1 ok=1 err=0/);
  assert.ok((await runCli('stats', '--reset')).status === 0 && JSON.parse((await runCli('stats', '--json')).stdout).totals.attempts === 0 && JSON.parse(await readFile(join(cacheHome, 'openbridge', 'state.json'), 'utf8')).customKey === 'keep-me');
});

test('stats: parseSinceWindow rejects invalid calendar dates and oversized windows', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  for (const bad of ['2026-02-30', '2026-13-01', '2026-02-31', '2026-02-29']) {
    assert.throws(() => parseSinceWindow(bad, now), (err) => err.usageError === true && /Invalid --since date/.test(err.message));
  }
  assert.throws(() => parseSinceWindow('999999999999999999999d', now), (err) => err.usageError === true && err.name !== 'RangeError');
  assert.equal(parseSinceWindow('2026-12-18', now), '2026-12-18');
  assert.equal(parseSinceWindow('24h', now), '2026-12-17');
  assert.equal(parseSinceWindow('7d', now), '2026-12-11');
  assert.equal(parseSinceWindow('2w', now), '2026-12-04');
  assert.equal(parseSinceWindow('all', now), null);
});

test('stats CLI: invalid --since exits cleanly without a RangeError stack', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-stats-since-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: cacheHome };
  const runCli = (...args) => new Promise((res, rej) => { const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], { env, timeout: 12000 }); let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d)); c.once('error', rej); c.once('close', (status) => res({ status, stdout, stderr })); });
  for (const since of ['2026-02-30', '999999999999999999999d']) {
    for (const args of [['--since', since], [`--since=${since}`]]) {
      const r = await runCli('stats', ...args);
      assert.equal(r.status, 1);
      assert.ok(/Invalid --since/.test(r.stderr));
      assert.ok(!/RangeError|Invalid time value/.test(r.stderr));
    }
  }
  const valid = await runCli('stats', '--json', '--since=24h');
  assert.equal(valid.status, 0);
  assert.doesNotThrow(() => JSON.parse(valid.stdout));
});

async function isPidAlive(pid, {
  platform = process.platform,
  killImpl = process.kill,
  readStat = (p) => readFile(`/proc/${p}/stat`, 'utf8'),
} = {}) {
  try {
    killImpl(pid, 0);
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
  if (platform !== 'linux') return true;
  try {
    const statText = await readStat(pid);
    const closeParen = statText.lastIndexOf(')');
    if (closeParen === -1) return true;
    const state = statText.slice(closeParen + 1).trimStart()[0];
    return state !== 'Z' && state !== 'X';
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return false;
    return true;
  }
}

test('isPidAlive: treats Linux zombie/dead states and reaped /proc entries as dead while keeping live processes alive', async () => {
  const noopKill = () => {};
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => '123 (node) Z 1 123 123 0 -1' }), false);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => '123 (sleep (1) test) Z 1 123 123' }), false);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => '123 (node) X 1 123 123' }), false);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => '123 (node) S 1 123 123' }), true);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => '123 (sleep (1)) R 1 123 123' }), true);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: noopKill, readStat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }), false);
  assert.equal(await isPidAlive(123, { platform: 'win32', killImpl: noopKill, readStat: async () => { throw new Error('should not read /proc'); } }), true);
  assert.equal(await isPidAlive(123, { platform: 'linux', killImpl: () => { throw Object.assign(new Error('nope'), { code: 'ESRCH' }); } }), false);
  assert.equal(await isPidAlive(123, { platform: 'win32', killImpl: () => { throw Object.assign(new Error('perm'), { code: 'EPERM' }); } }), true);
});

test('killProcessTree & lifecycle: POSIX/Windows tree kill, closeServe abort, and models timeout', async (t) => {
  const posixSignals = [];
  const posixChild = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: (s) => posixSignals.push(['child', s]) });
  killProcessTree(posixChild, 'linux', { graceMs: 25, killImpl: (pid, s) => posixSignals.push([pid, s]) });
  assert.deepEqual(posixSignals, [[-4242, 'SIGTERM']]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(posixSignals, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']]);

  const cleanSignals = [];
  const cleanChild = Object.assign(new EventEmitter(), { pid: 4343, exitCode: null, signalCode: null, kill: (s) => cleanSignals.push(['child', s]) });
  killProcessTree(cleanChild, 'linux', { graceMs: 30, killImpl: (pid, s) => cleanSignals.push([pid, s]) });
  cleanChild.emit('exit', 0, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(cleanSignals, [[-4343, 'SIGTERM']]);

  const winCalls = [], winFallback = [], killer = new EventEmitter();
  const winChild = Object.assign(new EventEmitter(), { pid: 5151, exitCode: null, signalCode: null, kill: (s) => winFallback.push(s) });
  killProcessTree(winChild, 'win32', { spawnImpl: (f, a) => { winCalls.push([f, a]); return killer; } });
  assert.deepEqual(winCalls, [['taskkill', ['/pid', '5151', '/T', '/F']]]);
  killer.emit('exit', 1);
  assert.deepEqual(winFallback, ['SIGKILL']);

  let receivedSignal = null, fakeChildKilled = false;
  const fakeChild = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 88888, exitCode: null, signalCode: null, kill: () => { fakeChildKilled = true; } });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'oc_sk_x', compat: 'openai' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    freeLaneBases: ['https://inference.test/v1'],
    gatewayRetryDelayMs: 0,
    startOpencodeServerImpl: ({ signal }) => {
      receivedSignal = signal;
      return startOpencodeServer({ binary: 'opencode', platform: 'linux', timeoutMs: 10000, signal, spawnImpl: () => fakeChild });
    },
    fetchImpl: serveFacadeFetch(),
  });
  const reqPromise = request(proxy.port, { body: { model: 'claude-code/opencode/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] } });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(receivedSignal && !receivedSignal.aborted);
  await proxy.close();
  await proxy.close(); // idempotent close
  assert.equal(receivedSignal.aborted, true);
  assert.equal(fakeChildKilled, true);
  await reqPromise.catch(() => {});

  const dir = await mkdtemp(join(tmpdir(), 'openbridge-models-tree-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'grandchild.pid');
  const sleeper = join(dir, 'sleep.cjs');
  await writeFile(sleeper, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`);
  const shim = join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${sleeper}"\r\n` : `#!/bin/sh\n"${process.execPath}" "${sleeper}"\n`);
  if (process.platform !== 'win32') await chmod(shim, 0o755);

  const res = await runOpencodeModels({ binary: shim, timeoutMs: 400 });
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
  const pid = Number(await readFile(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    alive = await isPidAlive(pid);
    if (!alive) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  assert.equal(alive, false, `grandchild process ${pid} should be killed on timeout`);
});

test('doctor: healthy JSON/text output, secret redaction, --probe, and failure/warn diagnostics', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ob-doc-')); t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), home = join(root, 'home'), cache = join(root, 'cache'), cfgDir = join(home, '.config', 'opencode');
  await mkdir(bin, { recursive: true }); await mkdir(cfgDir, { recursive: true }); await mkdir(join(cache, 'openbridge'), { recursive: true });
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const ocBin = join(bin, `opencode${ext}`), clBin = join(bin, `claude${ext}`);
  const verScript = (v) => process.platform === 'win32' ? `@echo off\r\necho ${v}\r\n` : `#!/bin/sh\necho ${v}\n`;
  await writeFile(ocBin, verScript('1.4.0')); await writeFile(clBin, verScript('2.1.250'));
  if (process.platform !== 'win32') { await chmod(ocBin, 0o755); await chmod(clBin, 0o755); }
  const srv = await startServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); });
  t.after(() => srv.close());
  await writeFile(join(cfgDir, 'opencode.json'), JSON.stringify({ provider: { localp: { options: { baseURL: `http://127.0.0.1:${portOf(srv)}/v1`, apiKey: 'local-secret-999' }, models: { m1: { name: 'M1' } } } } }));
  const stateFile = join(cache, 'openbridge', 'state.json');
  await writeFile(stateFile, JSON.stringify({ lastModel: 'localp/m1' }));
  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: cache, APPDATA: join(home, 'AppData'), LOCALAPPDATA: join(home, 'LocalAppData'), PATH: `${bin}${delimiter}${process.env.PATH || ''}`, CLAUDE_PATH: clBin, OPENBRIDGE_UPSTREAM_URL: '' };
  const runCli = (extraEnv, ...args) => new Promise((res, rej) => { const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], { env: { ...baseEnv, ...extraEnv }, timeout: 12000 }); let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d)); c.once('error', rej); c.once('close', (status) => res({ status, stdout, stderr })); });

  const jsonRes = await runCli({ OPENBRIDGE_ZEN_API_KEY: 'secret-zen-123', ANTHROPIC_API_KEY: 'secret-ant-456' }, 'doctor', '--json');
  assert.equal(jsonRes.status, 0);
  assert.ok(!jsonRes.stdout.includes('secret-zen-123') && !jsonRes.stdout.includes('secret-ant-456') && !jsonRes.stdout.includes('local-secret-999'));
  const report = JSON.parse(jsonRes.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.map((c) => [c.id, c.status]), [['node', 'PASS'], ['openbridge', 'PASS'], ['opencode', 'PASS'], ['claude', 'PASS'], ['providers', 'WARN'], ['state', 'PASS'], ['proxy', 'PASS']]);
  assert.match(report.checks.find((c) => c.id === 'providers').detail, /model readiness not verified/);
  assert.match(report.checks.find((c) => c.id === 'providers').detail, /Auto Mode safety checks: Anthropic-native available/);
  assert.equal(report.env.OPENBRIDGE_ZEN_API_KEY, '[redacted]');
  const redacted = await runDoctor({ env: { ...baseEnv, OPENBRIDGE_UPSTREAM_URL: 'https://user:pass@gateway.example/v1?key=query-secret' } });
  assert.equal(redacted.env.OPENBRIDGE_UPSTREAM_URL, 'https://***:***@gateway.example/v1?key=***');
  assert.ok(!JSON.stringify(redacted).includes('query-secret'));
  const probeRes = await runCli({ OPENBRIDGE_ZEN_API_KEY: '', OPENCODE_ZEN_API_KEY: '' }, 'doctor', '--json', '--probe');
  assert.equal(probeRes.status, 0);
  assert.equal(JSON.parse(probeRes.stdout).checks.find((c) => c.id === 'providers').status, 'PASS');
  assert.match((await runCli({}, 'doctor')).stdout, /\[PASS\] OpenCode:/);
  assert.equal((await runCli({}, 'doctor', '--help')).status, 0);
  assert.equal((await runCli({}, 'doctor', '--bogus')).status, 1);

  const empty = join(root, 'empty'); await mkdir(empty, { recursive: true });
  await writeFile(stateFile, '{bad-json');
  const failReport = await runDoctor({ env: { HOME: empty, USERPROFILE: empty, XDG_CONFIG_HOME: empty, XDG_DATA_HOME: empty, XDG_CACHE_HOME: cache, APPDATA: empty, LOCALAPPDATA: empty, PATH: '', OPENBRIDGE_UPSTREAM_URL: 'not-a-url' } });
  assert.equal(failReport.ok, false);
  for (const id of ['opencode', 'claude', 'providers', 'state', 'proxy']) assert.equal(failReport.checks.find((c) => c.id === id).status, 'FAIL');
  assert.ok(failReport.nextSteps.length >= 4);

  await writeFile(stateFile, '{}');
  await writeFile(`${stateFile}.lock`, '999999');
  const old = new Date(Date.now() - 120000);
  await utimes(`${stateFile}.lock`, old, old);
  const warnReport = await runDoctor({ env: baseEnv });
  assert.equal(warnReport.ok, true);
  assert.equal(warnReport.checks.find((c) => c.id === 'state').status, 'WARN');
  assert.match(warnReport.checks.find((c) => c.id === 'providers').detail, /Auto Mode safety checks: unavailable/);
});

test('opencode.db diagnostics: surfaces ERR_UNKNOWN_BUILTIN_MODULE, parse failures, and live service overlay', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ob-sqlite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, '.local', 'share', 'opencode');
  await mkdir(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'opencode.db');
  await writeFile(dbPath, 'not a sqlite database');
  const env = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, '.config'), XDG_DATA_HOME: join(root, '.local', 'share'), XDG_CACHE_HOME: join(root, '.cache'), APPDATA: join(root, 'AppData'), LOCALAPPDATA: join(root, 'LocalAppData'), PATH: '' };

  const missingSqlite = () => { throw Object.assign(new Error('No such built-in module: node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' }); };
  const unavail = findOpenCode({ homedir: root, env, platform: 'linux', loadSqlite: missingSqlite });
  assert.equal(unavail.found, true);
  assert.equal(unavail.dbPath, dbPath);
  assert.equal(unavail.dbAuthStatus, 'sqlite-unavailable');
  assert.deepEqual(unavail.auth, {});
  assert.match(noProvidersGuide(unavail), /node:sqlite/);
  assert.match(noProvidersGuide(unavail), /22\.5/);

  const docUnavail = await runDoctor({ env, loadSqlite: missingSqlite });
  assert.equal(docUnavail.checks.find((c) => c.id === 'node').status, 'WARN');
  assert.match(docUnavail.checks.find((c) => c.id === 'node').detail, /node:sqlite unavailable/);
  assert.match(docUnavail.checks.find((c) => c.id === 'providers').detail, /requires node:sqlite/);

  const overlay = mergeDiscoveryAuth(unavail, { opencode: { type: 'oauth', access: 'live-service-token-999' } }, 'service');
  assert.equal(overlay.authSources.opencode, 'service');
  assert.equal(listConnectedProviders({ discovery: overlay, env: {} }).find((p) => p.id === 'opencode')?.token, 'live-service-token-999');

  let sqliteMod = null;
  try { sqliteMod = createRequire(import.meta.url)('node:sqlite'); } catch {}
  if (!sqliteMod?.DatabaseSync) {
    assert.equal(findOpenCode({ homedir: root, env, platform: 'linux' }).dbAuthStatus, 'sqlite-unavailable');
  }
  const failingSqlite = () => ({ DatabaseSync: class { constructor() { throw new Error('file is not a database'); } } });
  const parseLoader = sqliteMod?.DatabaseSync ? {} : { loadSqlite: failingSqlite };

  const corrupt = findOpenCode({ homedir: root, env, platform: 'linux', ...parseLoader });
  assert.equal(corrupt.dbAuthStatus, 'parse-error');
  assert.ok(corrupt.dbAuthError);
  assert.match(noProvidersGuide(corrupt), /failed to parse opencode\.db/);
  const docCorrupt = await runDoctor({ env, ...parseLoader });
  assert.equal(docCorrupt.checks.find((c) => c.id === 'providers').status, 'FAIL');
  assert.match(docCorrupt.checks.find((c) => c.id === 'providers').detail, /failed to parse opencode\.db/);

  if (sqliteMod?.DatabaseSync) {
    await rm(dbPath, { force: true });
    const db = new sqliteMod.DatabaseSync(dbPath);
    db.exec('CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)');
    db.prepare('INSERT INTO credential VALUES (?, ?, 1, 100)').run('opencode', JSON.stringify({ type: 'api', key: 'db-secret-token-1234' }));
    db.close();
    const fromDb = findOpenCode({ homedir: root, env, platform: 'linux' });
    assert.equal(fromDb.dbAuthStatus, 'ok');
    assert.equal(fromDb.authSources.opencode, 'db');
    const merged = mergeDiscoveryAuth(fromDb, { opencode: { type: 'oauth', access: 'live-service-token-999' } }, 'service');
    assert.equal(merged.authSources.opencode, 'service');
    assert.equal(merged.auth.opencode.access, 'live-service-token-999');
  }
});
test('cli: --list default and Haiku routes match launch resolution (aliases, saved default, favorites, bad overrides)', async (t) => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: `${req.url.split('/')[1]}-model` }] }));
  });
  t.after(() => srv.close());
  const providerIds = ['alpha', 'beta'];
  const provider = Object.fromEntries(providerIds.map((id) => [id, {
    options: { baseURL: `http://127.0.0.1:${portOf(srv)}/${id}/v1`, apiKey: 'k' },
  }]));
  const models = providerIds.map((id) => ({ id: `${id}/${id}-model`, provider: id, modelId: `${id}-model` }));

  // Temp HOME with a fake `opencode` on PATH, same approach as the favorites test.
  const setup = async (extraConfig) => {
    const config = { provider, ...extraConfig };
    const home = await makeHome(t, { config });
    await mkdir(join(home, 'bin'));
    await writeFile(join(home, 'fake.cjs'), `if (process.argv[2] === 'models') console.log('alpha/alpha-model\\nbeta/beta-model'); else if (process.argv[2] === '--version') console.log('2.5.1');`);
    const shim = join(home, 'bin', process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
    await writeFile(shim, process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${join(home, 'fake.cjs')}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${join(home, 'fake.cjs')}" "$@"\n`);
    if (process.platform !== 'win32') await chmod(shim, 0o755);
    const env = {
      ...process.env, PATH: join(home, 'bin'), HOME: home, USERPROFILE: home,
      APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'local'),
      XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
    };
    const run = (args, extraEnv = {}) => new Promise((res, rej) => {
      const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
        cwd: home, env: { ...env, ...extraEnv }, timeout: 12000,
      });
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d) => (stdout += d));
      c.stderr.on('data', (d) => (stderr += d));
      c.once('error', rej);
      c.once('close', (status) => res({ status, stdout, stderr }));
    });
    return { config, env, run };
  };

  const served = (r) => `claude-code/${r.provider}/${r.modelId}`;
  // Runs `openbridge --list <args>` and launch's resolver on the same inputs; they must agree.
  const expectSame = async (ctx, args, { persistedModel = null, env = {} } = {}) => {
    const out = await ctx.run(['--list', ...args], env);
    assert.equal(out.status, 0, out.stderr);
    const launch = resolveLaunchModels({
      flags: parseCli([...args, 'claude']).flags,
      models, config: ctx.config, providerIds, persistedModel,
      env: { XDG_CACHE_HOME: ctx.env.XDG_CACHE_HOME, ...env },
    });
    assert.equal(out.stdout.match(/^Default route: (\S+)/m)?.[1], served(launch.initial));
    assert.equal(out.stdout.match(/^Haiku\/background route: (\S+)/m)?.[1], served(launch.small));
    return launch;
  };

  // 1. aliases (from opencode.json "aliases")
  const withAlias = await setup({ model: 'alpha/alpha-model', aliases: { fast: 'beta/beta-model' } });
  const aliased = await expectSame(withAlias, ['--model', 'fast']);
  assert.equal(served(aliased.initial), 'claude-code/beta/beta-model');
  const aliasedHaiku = await expectSame(withAlias, ['--haiku-model', 'fast']);
  assert.equal(served(aliasedHaiku.initial), 'claude-code/alpha/alpha-model');
  assert.equal(served(aliasedHaiku.small), 'claude-code/beta/beta-model');

  // 2. saved default model, and an explicit --model still beats it
  const saved = await setup({ model: 'alpha/alpha-model' });
  assert.ok(rememberModelSelection({
    provider: 'beta', modelId: 'beta-model', env: { XDG_CACHE_HOME: saved.env.XDG_CACHE_HOME },
  }));
  const remembered = await expectSame(saved, [], { persistedModel: 'beta/beta-model' });
  assert.equal(served(remembered.initial), 'claude-code/beta/beta-model');
  const explicit = await expectSame(saved, ['--model', 'alpha/alpha-model'], { persistedModel: 'beta/beta-model' });
  assert.equal(served(explicit.initial), 'claude-code/alpha/alpha-model');

  // 3. favorites are opt-in via OPENBRIDGE_PREFER_FAVORITES=1 (config has no "model" here)
  const fav = await setup({});
  const baseline = await expectSame(fav, []);
  assert.ok(addFavorite({ provider: 'beta', modelId: 'beta-model', env: { XDG_CACHE_HOME: fav.env.XDG_CACHE_HOME } }));
  const optedOut = await expectSame(fav, []);
  assert.equal(served(optedOut.initial), served(baseline.initial));
  const optedIn = await expectSame(fav, [], { env: { OPENBRIDGE_PREFER_FAVORITES: '1' } });
  assert.equal(served(optedIn.initial), 'claude-code/beta/beta-model');
  assert.notEqual(served(optedIn.initial), served(baseline.initial));

  // 4. an unresolved explicit override fails the same way in --list and in launch
  const bad = await withAlias.run(['--list', '--model', 'nope']);
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stderr, /Cannot resolve --model/);
  assert.throws(() => resolveLaunchModels({
    flags: parseCli(['--model', 'nope', 'claude']).flags,
    models, config: withAlias.config, providerIds,
    env: { XDG_CACHE_HOME: withAlias.env.XDG_CACHE_HOME },
  }), /Cannot resolve --model/);
});


test('invalid OpenCode JSONC files remain visible to discovery, doctor, list, and launch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ob-invalid-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const configDir = join(home, '.config', 'opencode');
  await mkdir(configDir, { recursive: true });
  await mkdir(project, { recursive: true });

  const validConfig = join(configDir, 'opencode.json');
  const invalidGlobal = join(configDir, 'opencode.jsonc');
  const invalidProject = join(project, 'opencode.jsonc');
  await writeFile(validConfig, [
    '{',
    '  // JSONC comments and trailing commas remain supported',
    '  "model": "opencode/test-model",',
    '  "provider": {},',
    '}',
  ].join('\n'));
  await writeFile(invalidGlobal, '{ "model": }');
  await writeFile(invalidProject, '{ "provider": [ }');

  const discovery = findOpenCode({
    homedir: home,
    env: { XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share') },
    platform: 'linux',
    cwd: project,
  });
  assert.equal(discovery.found, true, 'a malformed config still counts as a discovered installation');
  assert.equal(discovery.config.model, 'opencode/test-model', 'valid config still loads beside malformed files');
  assert.deepEqual(discovery.configLoadedPaths, [validConfig]);
  assert.deepEqual(discovery.configErrors.map((issue) => issue.path), [invalidGlobal, invalidProject]);
  assert.ok(discovery.configErrors.every((issue) => issue.error), 'each invalid config includes a parse error');

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    APPDATA: join(home, 'AppData'),
    LOCALAPPDATA: join(home, 'LocalAppData'),
    PATH: '',
    OPENBRIDGE_LIVE_CATALOG: '0',
    OPENBRIDGE_OFFLINE: '1',
  };
  const runCli = (...args) => spawnSync(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
    encoding: 'utf8',
    env,
    timeout: 12000,
  });

  const doctor = runCli('doctor', '--json');
  assert.equal(doctor.status, 1);
  const report = JSON.parse(doctor.stdout);
  const proxyCheck = report.checks.find((check) => check.id === 'proxy');
  assert.equal(proxyCheck.status, 'FAIL');
  assert.ok(proxyCheck.detail.includes(`invalid JSONC: ${invalidGlobal}`));

  const list = runCli('--list');
  assert.ok(list.stderr.includes(`invalid JSONC: ${invalidGlobal}`));

  const launch = runCli('claude');
  assert.ok(launch.stderr.includes(`invalid JSONC: ${invalidGlobal}`));
});

test('mergeDiscoveryAuth keeps local auth when service credential has no usable secret', () => {
  const local = {
    auth: { opencode: { type: 'api', key: 'local-secret-123456' } },
    authSources: { opencode: 'db' },
  };

  const overlay = mergeDiscoveryAuth(local, { opencode: { type: 'api' } }, 'service');
  assert.deepEqual(overlay.auth.opencode, { type: 'api', key: 'local-secret-123456' });
  assert.equal(overlay.authSources.opencode, 'db');

  const emptyOnly = mergeDiscoveryAuth({}, { opencode: { type: 'oauth' } }, 'service');
  assert.deepEqual(emptyOnly.auth, {});
  assert.equal(emptyOnly.found, false);

  const live = mergeDiscoveryAuth(local, { opencode: { type: 'oauth', access: 'live-service-token-999' } }, 'service');
  assert.equal(live.authSources.opencode, 'service');
  assert.equal(live.auth.opencode.access, 'live-service-token-999');
});

test('a failed session-pin save is not counted as persisted and is retried in the same turn', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-save-retry-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  const sid = 'ffff6666-6666-4666-8666-666666666666';
  rememberSessionModel({ sessionId: sid, provider: 'gopaid', modelId: 'glm-5.3', env: stateEnv });

  const goServer = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired go key' } }));
  });
  t.after(() => goServer.close());
  const googleServer = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
  });
  t.after(() => googleServer.close());

  const saveCalls = [];
  const proxy = await startProxy({
    providers: new Map([
      ['gopaid', { baseUrl: `http://127.0.0.1:${portOf(goServer)}`, token: 'bad', compat: 'openai' }],
      ['google', { baseUrl: `http://127.0.0.1:${portOf(googleServer)}`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'google', modelId: 'gemini-2.5-pro' },
    models: [
      { id: 'gopaid/glm-5.3', provider: 'gopaid', modelId: 'glm-5.3' },
      { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
    ],
    stateEnv,
    resumeSessionId: sid,
    resumeMode: true,
    // First write fails (e.g. lock timeout); the retry succeeds.
    rememberSessionModel: (payload) => { saveCalls.push(payload); return saveCalls.length > 1; },
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sid}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(saveCalls.length, 2, 'a save that returned false is retried once in the same turn');
  assert.equal(saveCalls[1].sessionId, sid);
});


test('persistent session-pin save failure is logged sanitized and retried only once per turn', async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-save-fail-'));
  t.after(() => rm(cacheHome, { recursive: true, force: true }));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };
  const sid = 'eeee5555-5555-4555-8555-555555555555';
  rememberSessionModel({ sessionId: sid, provider: 'gopaid', modelId: 'glm-5.3', env: stateEnv });
  const goServer = await startServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired go key' } }));
  });
  t.after(() => goServer.close());
  const googleServer = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
  });
  t.after(() => googleServer.close());
  const saveCalls = [];
  const logs = [];
  const proxy = await startProxy({
    providers: new Map([
      ['gopaid', { baseUrl: `http://127.0.0.1:${portOf(goServer)}`, token: 'bad', compat: 'openai' }],
      ['google', { baseUrl: `http://127.0.0.1:${portOf(googleServer)}`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'google', modelId: 'gemini-2.5-pro' },
    models: [
      { id: 'gopaid/glm-5.3', provider: 'gopaid', modelId: 'glm-5.3' },
      { id: 'google/gemini-2.5-pro', provider: 'google', modelId: 'gemini-2.5-pro' },
    ],
    stateEnv,
    resumeSessionId: sid,
    resumeMode: true,
    logger: (line) => logs.push(String(line)),
    rememberSessionModel: (payload) => {
      saveCalls.push(payload);
      const err = new Error('EACCES: /home/secret/path');
      err.code = 'EACCES';
      throw err;
    },
  });
  t.after(() => proxy.close());
  const res = await request(proxy.port, {
    body: { model: 'sonnet', stream: false, max_tokens: 8, metadata: { user_id: `user_session_${sid}` }, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(saveCalls.length, 2, 'one retry only, even with before-response and post-outcome persistence calls');
  assert.equal(logs.filter((line) => line.includes('session pin save failed (EACCES)')).length, 2);
  assert.ok(logs.every((line) => !line.includes('/home/secret/path')));
  assert.equal(logs.filter((line) => line.includes('was not saved after 2 attempts')).length, 1);
});

test('anthropicToOpenai: disable_parallel_tool_use maps to parallel_tool_calls=false', () => {
  const out = anthropicToOpenai(
    {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 't', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    },
    { model: 'm', haikuModel: 'm' },
  );
  assert.equal(out.parallel_tool_calls, false);
  assert.equal(out.tool_choice, 'auto');

  const allowed = anthropicToOpenai(
    {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: false },
    },
    { model: 'm', haikuModel: 'm' },
  );
  assert.equal(allowed.parallel_tool_calls, undefined);
});

test('anthropicToOpenai: tool_result image parts stay real image_url content', () => {
  const out = anthropicToOpenai(
    {
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_1',
              content: [
                { type: 'text', text: 'screenshot:' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
              ],
            },
          ],
        },
      ],
    },
    { model: 'm', haikuModel: 'm' },
  );
  const tool = out.messages[0];
  assert.equal(tool.role, 'tool');
  assert.ok(Array.isArray(tool.content));
  assert.deepEqual(tool.content[0], { type: 'text', text: 'screenshot:' });
  assert.equal(tool.content[1].type, 'image_url');
  assert.equal(tool.content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');
  assert.ok(!tool.content.some((part) => part.type === 'text' && part.text === '[image]'));

  // A text-only result keeps the compact string shape.
  const textOnly = anthropicToOpenai(
    {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'text', text: 'plain' }] }] }],
    },
    { model: 'm', haikuModel: 'm' },
  );
  assert.equal(textOnly.messages[0].content, 'plain');
});

test('stream bridge: reasoning stays in thinking blocks and legacy function_call becomes tool_use', async () => {
  const raw =
    sse({ choices: [{ delta: { reasoning_content: 'considering' } }] }) +
    sse({ choices: [{ delta: { content: 'answer' } }] }) +
    sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
    sse('[DONE]');
  const events = [];
  await bridgeOpenaiStreamToAnthropic(new Response(raw).body, (_, data) => events.push(data));
  const deltas = events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta);
  assert.deepEqual(deltas, [
    { type: 'thinking_delta', thinking: 'considering' },
    { type: 'text_delta', text: 'answer' },
  ]);
  const blocks = events.filter((e) => e.content_block).map((e) => e.content_block.type);
  assert.deepEqual(blocks, ['thinking', 'text']);

  const legacyRaw =
    sse({ choices: [{ delta: { function_call: { name: 'lookup', arguments: '{"q":' } } }] }) +
    sse({ choices: [{ delta: { function_call: { arguments: '"x"}' } }, finish_reason: 'function_call' }] }) +
    sse('[DONE]');
  const legacyEvents = [];
  await bridgeOpenaiStreamToAnthropic(new Response(legacyRaw).body, (_, data) => legacyEvents.push(data));
  const toolStart = legacyEvents.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.ok(toolStart, 'legacy function_call emits a tool_use block');
  assert.equal(toolStart.content_block.name, 'lookup');
  const args = legacyEvents
    .filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(args), { q: 'x' });
  const finalDelta = legacyEvents.find((e) => e.type === 'message_delta');
  assert.equal(finalDelta.delta.stop_reason, 'tool_use');
});

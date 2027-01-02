import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor } from '../bin/cli.js';
import { formatDetection } from '../src/opencode.js';
import { formatProtocolError } from '../src/protocols/index.js';
import { startProxy } from '../src/proxy.js';
import { MAX_ERROR_TEXT, redactErrorText, redactSecrets, redactUrl } from '../src/redact.js';

// Synthetic values: none of these is a real credential.
const KEY = 'sk-test-0123456789abcdef';
const BEARER = 'abcdef0123456789abcdef';
const SECRET_URL = 'https://user:userinfo-secret@gateway.example:8443/v1?key=query-secret#fragment-secret';
const MASKED_URL = 'https://***:***@gateway.example:8443/v1?key=***#***';

function assertClean(text) {
  const value = typeof text === 'string' ? text : JSON.stringify(text);
  for (const secret of [KEY, BEARER, 'userinfo-secret', 'query-secret', 'fragment-secret']) {
    assert.ok(!value.includes(secret), `${secret} leaked: ${value}`);
  }
}

test('redactUrl masks userinfo, query, fragment and key-like path segments', () => {
  assert.equal(redactUrl(SECRET_URL), MASKED_URL);
  assert.equal(redactUrl('https://token@gw.example/v1'), 'https://***:***@gw.example/v1');
  assert.equal(redactUrl('https://gw.example/v1?bare-secret&a=1'), 'https://gw.example/v1?***&a=***');
  assert.equal(redactUrl(`https://gw.example/${KEY}/v1`), 'https://gw.example/***/v1');
  assert.equal(redactUrl('https://gw.example/v1/0123456789abcdef0123456789abcdef/openai'), 'https://gw.example/v1/***/openai');
  assert.equal(redactUrl('https://gw.example/3f2504e0-4f89-41d3-9a0c-0305e82c3301/v1'), 'https://gw.example/***/v1');
});

test('redactUrl leaves ordinary URLs unchanged and fails closed on the rest', () => {
  for (const url of [
    'https://opencode.ai/zen/v1',
    'http://127.0.0.1:4096',
    'https://gw.example/v1beta/models/claude-sonnet-4-5-20250929:generateContent',
  ]) assert.equal(redactUrl(url), url);
  for (const value of ['https://user:pa/ss@host', 'user:secret@gw.example/v1', 'not a url', '', null]) {
    assert.equal(redactUrl(value), '[invalid URL]');
  }
});

test('redactSecrets masks URLs and key-like tokens inside text', () => {
  assert.equal(redactSecrets(`cannot reach (${SECRET_URL}): refused`), `cannot reach (${MASKED_URL}): refused`);
  assert.equal(redactSecrets(`a 'https://a.example/x','https://u:p@b.example'`), `a 'https://a.example/x','https://***:***@b.example'`);
  assert.equal(redactSecrets(`Incorrect API key provided: ${KEY}.`), 'Incorrect API key provided: sk-***.');
  assert.equal(redactSecrets('provided: sk-proj-********************wxyz'), 'provided: sk-***');
  assert.equal(redactSecrets(`Incorrect API key provided: ${BEARER}`), 'Incorrect API key provided: ***');
  assert.equal(redactSecrets(`Authorization: Bearer ${BEARER}`), 'Authorization: Bearer ***');
  assert.equal(redactSecrets('{"authorization":"Basic dTpw"}'), '{"authorization":"Basic ***"}');
  assert.equal(redactSecrets(`{"x-api-key":"${BEARER}"}`), '{"x-api-key":"***"}');
  assert.equal(redactSecrets('ghp_0123456789abcdefghij0123456789abcdef x'), 'ghp_*** x');
  assert.equal(redactSecrets('upstream echoed bare key aiapi_0123456789abcdefXYZ end'), 'upstream echoed bare key aiapi_*** end');
  assert.equal(redactSecrets('upstream echoed bare key mart_0123456789abcdefXYZ end'), 'upstream echoed bare key mart_*** end');
  assert.equal(redactSecrets('older key ull_0123456789abcdefXYZ end; full_name_field stays'), 'older key ull_*** end; full_name_field stays');
  assert.equal(redactSecrets('jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl end'), 'jwt *** end');
  assert.equal(redactSecrets('server password Zm9vYmFy'), 'server password ***');
});

test('redactSecrets is idempotent and keeps ordinary messages readable', () => {
  const once = redactSecrets(`${SECRET_URL} ${KEY} Bearer ${BEARER} api_key=${BEARER}`);
  assert.equal(redactSecrets(once), once);
  for (const message of [
    'prompt is too long: 210000 tokens > 200000 maximum',
    'Bearer authentication is required; password: required',
    'unknown model openai/xai-grok-4-fast-reasoning-latest',
    'OpenBridge: unknown provider "x" in model "x/claude-sonnet-4-5-20250929"',
    'at file:///C:/openbridge/src/proxy.js:12:3',
  ]) assert.equal(redactSecrets(message), message);
});

test('redactErrorText redacts before it truncates', () => {
  const text = redactErrorText(`${'x'.repeat(MAX_ERROR_TEXT - 6)} ${KEY}`);
  assert.ok(!text.includes('sk-te'));
  assert.equal(redactErrorText('y'.repeat(5000)), `${'y'.repeat(MAX_ERROR_TEXT)}... [truncated]`);
});

async function ask(t, provider, options = {}, { stream = false, path = '/v1/messages' } = {}) {
  const logs = [];
  const proxy = await startProxy({
    providers: new Map([['mock', { baseUrl: 'http://mock.test', token: 'test', compat: 'openai', ...provider }]]),
    defaultRoute: { provider: 'mock', modelId: 'default' },
    models: [{ id: 'mock/default', provider: 'mock', modelId: 'default' }],
    logger: (message) => logs.push(message),
    rememberSessionModel: () => true,
    ...options,
  });
  t.after(() => proxy.close());
  const response = await fetch(`http://127.0.0.1:${proxy.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock/default', stream, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'echo', input_schema: { type: 'object' } }] }),
  });
  return { status: response.status, body: await response.text(), logs: logs.join('\n') };
}

const lanes = {
  translated: { compat: 'openai' },
  native: { compat: 'anthropic', nativeAnthropic: true },
  universal: { compat: 'openai-responses' },
};

for (const [lane, provider] of Object.entries(lanes)) {
  test(`${lane} connection errors do not reveal upstream URL credentials`, async (t) => {
    // Like the real fetch, which quotes the URL it refuses.
    const fetchImpl = async (url) => { throw new TypeError(`Request cannot be constructed from ${url}`); };
    const { status, body, logs } = await ask(t, { ...provider, baseUrl: SECRET_URL }, { fetchImpl });
    assert.equal(status, 502);
    assert.match(body, /gateway\.example:8443/);
    assertClean(body);
    assertClean(logs);
  });

  test(`${lane} upstream error text is redacted and bounded`, async (t) => {
    const message = `Incorrect API key provided: ${KEY} (Authorization: Bearer ${BEARER}) ${'z'.repeat(5000)}`;
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message } }), { status: 400 });
    const { status, body, logs } = await ask(t, provider, { fetchImpl });
    assert.equal(status, 400);
    assert.match(body, /Incorrect API key provided: sk-\*\*\*/);
    assert.match(body, /\[truncated\]/);
    assert.ok(body.length < MAX_ERROR_TEXT + 200);
    assertClean(body);
    assertClean(logs);
  });
}

test('errors and unparseable chunks inside a translated stream are redacted', async (t) => {
  const data = `data: not json ${KEY}\n\ndata: ${JSON.stringify({ error: { message: `rejected ${KEY}` } })}\n\n`;
  const fetchImpl = async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
  const { body, logs } = await ask(t, lanes.translated, { fetchImpl }, { stream: true });
  assert.match(body, /rejected sk-\*\*\*/);
  assert.match(logs, /unparseable upstream SSE chunk: not json sk-\*\*\*/);
  assertClean(body);
  assertClean(logs);
});

test('errors inside a universal stream are redacted', async (t) => {
  const data = `data: ${JSON.stringify({ type: 'error', message: `rejected ${KEY}` })}\n\n`;
  const fetchImpl = async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
  const { body } = await ask(t, lanes.universal, { fetchImpl }, { stream: true });
  assert.match(body, /rejected sk-\*\*\*/);
  assertClean(body);
});

for (const stream of [false, true]) {
  test(`opencode serve failures redact the error and the stderr tail (stream=${stream})`, async (t) => {
    const { body, logs } = await ask(t, { viaServe: true, protocol: 'opencode-serve' }, {
      ensureServe: async () => ({ url: 'http://127.0.0.1:1', password: 'x', pid: 1, exited: true, stderrTail: `boom ${KEY}\nserver password ${BEARER}\n` }),
      chatImpl: async () => { throw new Error(`run failed with ${KEY}`); },
    }, { stream });
    assert.match(body, /run failed with sk-\*\*\*/);
    assert.match(logs, /stderr: boom sk-\*\*\* \| server password \*\*\*/);
    assertClean(body);
    assertClean(logs);
  });
}

test('protocol errors and --list output are redacted', () => {
  for (const protocol of ['anthropic', 'openai-chat', 'openai-responses', 'gemini']) {
    assertClean(formatProtocolError(protocol, 502, `failed ${SECRET_URL} ${KEY}`));
  }
  const listed = formatDetection({}, { providerLabel: 'Gateway', baseUrl: SECRET_URL, model: 'm', haikuModel: 'm' });
  assert.ok(listed.includes(`Upstream: Gateway ${MASKED_URL}`));
  assertClean(listed);
});

test('doctor masks URL fragments and key-like paths, and never prints an unparseable URL', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ob-redact-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const env = { XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, OPENBRIDGE_LIVE_CATALOG: '0', PATH: '' };
  const claudePath = join(home, 'Claude', 'claude.exe');
  const report = await runDoctor({
    homedir: home,
    env: {
      ...env,
      CLAUDE_PATH: claudePath,
      OPENBRIDGE_UPSTREAM_URL: `https://gateway.example/${KEY}/v1#fragment-secret`,
      OPENCODE_GO_BASE_URL: 'user:userinfo-secret@gateway.example/v1',
      ANTHROPIC_BASE_URL: 'https://user:userinfo-secret/x@gateway.example',
    },
  });
  assert.equal(report.env.OPENBRIDGE_UPSTREAM_URL, 'https://gateway.example/***/v1#***');
  assert.equal(report.env.OPENCODE_GO_BASE_URL, '[invalid URL]');
  assert.equal(report.env.ANTHROPIC_BASE_URL, '[invalid URL]');
  assert.equal(report.env.CLAUDE_PATH, claudePath);
  assertClean(report);
});

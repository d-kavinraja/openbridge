// test/failover-policy.test.js — issue #9: retryable-failure classification,
// jittered bounded failover backoff, overall retry deadline, ordered fallback
// chain, aggregate exhaustion error, universal/serve lane policy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { OpenBridgeError } from '../src/opencode.js';
import {
  computeRetryDelayMs,
  isRetryableFailure,
  isRetryableNetworkError,
  parseFallbackChain,
  startProxy,
} from '../src/proxy.js';

// ---------------------------------------------------------------------------
// Unit: classification, network errors, backoff math, chain parsing (#9)
// ---------------------------------------------------------------------------

test('isRetryableFailure covers 504/timeout/network flags, keeps guards (#9)', () => {
  assert.equal(isRetryableFailure({ ok: false, status: 504 }), true);
  assert.equal(isRetryableFailure({ ok: false, timeout: true }), true);
  assert.equal(isRetryableFailure({ ok: false, networkFailure: true }), true);
  assert.equal(isRetryableFailure({ ok: false, status: 502, timeout: true, quotaRefusal: true }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 503, authFailure: true }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 400, networkFailure: true }), true, 'explicit network flag wins over a collapsed status');
  assert.equal(isRetryableFailure({ ok: false, status: 400, networkFailure: true, committed: true }), false);
  assert.equal(isRetryableFailure({ ok: false, status: 502, transport: true, networkFailure: false }), false, 'deterministic transport errors do not burn attempts');
  assert.equal(isRetryableFailure({ ok: false, status: 502, transport: true, networkFailure: true }), true);
  assert.equal(isRetryableFailure({ ok: false, status: 502, transport: true, timeout: true }), true);
});

test('isRetryableNetworkError recognizes transport codes, causes, aborts (#9)', () => {
  assert.equal(isRetryableNetworkError(Object.assign(new Error('boom'), { code: 'ECONNRESET' })), true);
  assert.equal(isRetryableNetworkError(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })), true);
  assert.equal(isRetryableNetworkError(Object.assign(new Error('dns'), { code: 'EAI_AGAIN' })), true);
  assert.equal(isRetryableNetworkError(Object.assign(new Error('timed out'), { name: 'AbortError' })), true);
  assert.equal(isRetryableNetworkError(new Error('nope'), { timedOut: true }), true);
  assert.equal(isRetryableNetworkError(new Error('invalid request')), false);
  assert.equal(isRetryableNetworkError(null), false);
});

test('computeRetryDelayMs applies jitter, growth cap, and verbatim Retry-After (#9)', () => {
  assert.equal(computeRetryDelayMs({ attempt: 0, baseMs: 200, random: () => 0 }), 100, '50% jitter floor');
  assert.equal(computeRetryDelayMs({ attempt: 0, baseMs: 200, random: () => 1 }), 200, '100% jitter ceiling');
  assert.equal(computeRetryDelayMs({ attempt: 2, baseMs: 200, random: () => 1 }), 800, 'exponential growth');
  assert.equal(computeRetryDelayMs({ attempt: 10, baseMs: 200, maxMs: 500, random: () => 1 }), 500, 'capped at maxMs');
  assert.equal(computeRetryDelayMs({ retryAfterMs: 2000, random: () => 0 }), 2000, 'Retry-After honored verbatim, no jitter');
  assert.equal(computeRetryDelayMs({ retryAfterMs: 90000, maxMs: 5000 }), 5000, 'Retry-After capped at maxMs');
  assert.equal(computeRetryDelayMs({ attempt: 0, baseMs: 200, random: () => Number.NaN }), 150, 'invalid random falls back to mid jitter');
});

test('parseFallbackChain splits, trims, and dedupes in order (#9)', () => {
  assert.deepEqual(parseFallbackChain('b/m2, c/m3;b/m2\nc/m3'), ['b/m2', 'c/m3']);
  assert.deepEqual(parseFallbackChain([' a/m ', '', 'a/m', 'b/n']), ['a/m', 'b/n']);
  assert.deepEqual(parseFallbackChain(''), []);
  assert.deepEqual(parseFallbackChain(null), []);
});

// ---------------------------------------------------------------------------
// Integration harness (pattern from test/proxy.test.js #9 test)
// ---------------------------------------------------------------------------

const okChat = (content = 'recovered') => (body, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'c1', model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {},
  }));
};

const failChat = (status, message, headers = {}) => (body, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: { message } }));
};

async function makeHarness(t, defs, proxyOpts = {}) {
  const hits = [];
  const providers = new Map();
  const models = [];
  for (const def of defs) {
    let baseUrl = def.baseUrl;
    if (!baseUrl) {
      const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const c of req) raw += c;
        let parsed = {};
        try { parsed = JSON.parse(raw); } catch { /* ignore */ }
        hits.push(`${def.name}:${parsed.model || ''}`);
        def.respond(parsed, res);
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      t.after(() => new Promise((resolve) => server.close(resolve)));
      baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    }
    providers.set(def.name, {
      id: def.name,
      baseUrl,
      apiKey: 'k',
      compat: def.compat || 'openai',
      ...(def.providerExtra || {}),
    });
    if (def.model) models.push({ id: `${def.name}/${def.model}` });
  }
  const defaultDef = defs.find((d) => d.default) || defs[defs.length - 1];
  const proxy = await startProxy({
    providers,
    defaultRoute: { provider: defaultDef.name, modelId: defaultDef.model },
    haikuRoute: { provider: defaultDef.name, modelId: defaultDef.model },
    models,
    ...proxyOpts,
  });
  t.after(async () => { await proxy.close(); });
  const post = async (model, path = '/v1/messages', extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${proxy.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
        ...extra,
      }),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, text, json, headers: res.headers };
  };
  return { proxy, hits, post };
}

// ---------------------------------------------------------------------------
// Integration: transient statuses and transport failures fail over (#9)
// ---------------------------------------------------------------------------

for (const status of [529, 503, 504]) {
  test(`${status} fails over to the next candidate (#9)`, async (t) => {
    const { hits, post } = await makeHarness(t, [
      { name: 'badp', model: 'm-bad', respond: failChat(status, `upstream ${status}`) },
      { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
    ], { gatewayRetryDelayMs: 0 });
    const res = await post('claude-code/badp/m-bad');
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /recovered/);
    assert.deepEqual(hits, ['badp:m-bad', 'goodp:m-good']);
  });
}

test('network failure (ECONNREFUSED cause) fails over (#9)', async (t) => {
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bad.invalid')) {
      const err = new Error('fetch failed');
      err.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw err;
    }
    return fetch(url, init);
  };
  const { hits, post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', baseUrl: 'http://bad.invalid/v1' },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { gatewayRetryDelayMs: 0, fetchImpl });
  const res = await post('claude-code/badp/m-bad');
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(hits, ['goodp:m-good'], 'bad host threw before any hit; good route served');
});

test('hanging candidate times out and fails over (#9)', async (t) => {
  const fetchImpl = (url, init = {}) => {
    if (String(url).includes('hang.invalid')) {
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    return fetch(url, init);
  };
  const { hits, post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', baseUrl: 'http://hang.invalid/v1' },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { gatewayRetryDelayMs: 0, fetchImpl, upstreamTimeoutMs: 120 }); // default deadline = upstreamTimeout x maxAttempts leaves failover budget
  const started = Date.now();
  const res = await post('claude-code/badp/m-bad');
  assert.equal(res.status, 200, res.text);
  assert.ok(Date.now() - started < 5000, 'timeout failover must not hang');
  assert.deepEqual(hits, ['goodp:m-good']);
});

test('Retry-After is capped by retryMaxMs in failover timing (#9)', async (t) => {
  const { hits, post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', respond: failChat(429, 'slow down', { 'retry-after': '5' }) },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { retryMaxMs: 60, retryBaseMs: 10 });
  const started = Date.now();
  const res = await post('claude-code/badp/m-bad');
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, res.text);
  assert.ok(elapsed < 2000, `Retry-After 5s must cap at retryMaxMs, took ${elapsed}ms`);
  assert.deepEqual(hits, ['badp:m-bad', 'goodp:m-good']);
});

test('overall retry deadline stops further attempts (#9)', async (t) => {
  const fetchImpl = (url, init = {}) => {
    if (String(url).includes('hang.invalid')) {
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    return fetch(url, init);
  };
  const { hits, post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', baseUrl: 'http://hang.invalid/v1' },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { fetchImpl, upstreamTimeoutMs: 5000, retryDeadlineMs: 150, maxAttempts: 4 });
  const started = Date.now();
  const res = await post('claude-code/badp/m-bad');
  assert.equal(res.status, 504, res.text);
  assert.ok(Date.now() - started < 3000, 'deadline must bound the whole request');
  assert.deepEqual(hits, [], 'no candidate runs after the deadline expires');
});

// ---------------------------------------------------------------------------
// Integration: aggregate error, chain order, no invented model (#9)
// ---------------------------------------------------------------------------

test('exhausted candidates return an aggregate error naming every attempt (#9)', async (t) => {
  const { hits, post } = await makeHarness(t, [
    { name: 'bad1', model: 'm1', respond: failChat(503, 'first down'), default: true },
    { name: 'bad2', model: 'm2', respond: failChat(503, 'second down') },
    { name: 'bad3', model: 'm3', respond: failChat(503, 'third down') },
  ], { gatewayRetryDelayMs: 0, maxAttempts: 3, fallbackChain: ['bad2/m2', 'bad3/m3'] });
  const res = await post('claude-code/bad1/m1');
  assert.equal(res.status, 503, res.text);
  const message = res.json?.error?.message || '';
  assert.match(message, /all 3 route attempts failed/);
  assert.match(message, /claude-code\/bad1\/m1 \(HTTP 503: first down\)/);
  assert.match(message, /claude-code\/bad2\/m2 \(HTTP 503: second down\)/);
  assert.match(message, /claude-code\/bad3\/m3 \(HTTP 503: third down\)/);
  assert.deepEqual(hits, ['bad1:m1', 'bad2:m2', 'bad3:m3']);
});

test('a single failure carries no aggregate suffix (#9)', async (t) => {
  const { post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', respond: failChat(503, 'only down'), default: true },
  ], { gatewayRetryDelayMs: 0, maxAttempts: 1 });
  const res = await post('claude-code/badp/m-bad');
  assert.equal(res.status, 503, res.text);
  assert.doesNotMatch(res.json?.error?.message || '', /route attempts failed/);
});

test('configured fallback chain runs before the default route (#9)', async (t) => {
  const { hits, post } = await makeHarness(t, [
    { name: 'badp', model: 'm-bad', respond: failChat(503, 'bad down'), default: false },
    { name: 'chainp', model: 'm-chain', respond: okChat('via-chain') },
    { name: 'goodp', model: 'm-good', respond: okChat('via-default'), default: true },
  ], { gatewayRetryDelayMs: 0, fallbackChain: ['chainp/m-chain', 'missingp/m-nope'] });
  const res = await post('claude-code/badp/m-bad');
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /via-chain/);
  assert.deepEqual(hits, ['badp:m-bad', 'chainp:m-chain'], 'chain candidate wins; unknown entry skipped; default untouched');
});

test('no failover model is invented for an empty opencode catalog (#9)', async (t) => {
  const hits = [];
  const start = async (respond) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      hits.push(raw);
      respond(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const badUrl = await start((res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad down' } }));
  });
  const ocUrl = await start((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', model: 'whatever', choices: [{ index: 0, message: { role: 'assistant', content: 'invented' }, finish_reason: 'stop' }], usage: {} }));
  });
  const proxy = await startProxy({
    providers: new Map([
      ['badp', { id: 'badp', baseUrl: badUrl, apiKey: 'k', compat: 'openai' }],
      ['opencode', { id: 'opencode', baseUrl: ocUrl, apiKey: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'badp', modelId: 'm-bad' },
    haikuRoute: { provider: 'badp', modelId: 'm-bad' },
    models: [{ id: 'badp/m-bad' }],
    gatewayRetryDelayMs: 0,
  });
  t.after(async () => { await proxy.close(); });
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-code/badp/m-bad', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 503, text);
  assert.doesNotMatch(text, /big-pickle/);
  assert.equal(hits.length, 1, 'only the failing provider was called; no model was invented');
});

// ---------------------------------------------------------------------------
// Integration: universal (responses-compat) and serve-lane policy (#9)
// ---------------------------------------------------------------------------

test('openai-responses compat failure defers error and fails over (#9)', async (t) => {
  const { hits, post } = await makeHarness(t, [
    { name: 'resp', model: 'm-resp', compat: 'openai-responses', respond: failChat(503, 'responses down') },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { gatewayRetryDelayMs: 0 });
  const res = await post('claude-code/resp/m-resp');
  assert.equal(res.status, 200, res.text);
  assert.equal(hits.length, 2, 'responses attempt then good attempt');
  assert.match(hits[1], /^goodp:m-good$/);
});

test('403 free-quota refusal on responses lane is terminal 429, not auth failover (#9)', async (t) => {
  const { hits, post } = await makeHarness(t, [
    { name: 'resp', model: 'm-resp', compat: 'openai-responses', respond: failChat(403, 'Free usage limit reached', { 'retry-after': '120' }) },
    { name: 'goodp', model: 'm-good', respond: okChat(), default: true },
  ], { gatewayRetryDelayMs: 0 });
  const res = await post('claude-code/resp/m-resp');
  assert.equal(res.status, 429, res.text);
  assert.equal(res.json?.error?.type, 'rate_limit_error');
  assert.equal(res.headers.get('x-should-retry'), 'false', 'hard quota must not be SDK-retried');
  assert.equal(res.headers.get('retry-after'), '120', 'upstream Retry-After is forwarded');
  assert.equal(hits.length, 1, 'quota refusal does not fail over and does not mark credentials bad');
});

test('quota refusal on the invoke lane is terminal 429 with x-should-retry false (#9)', async (t) => {
  let invokeCalls = 0;
  const proxy = await startProxy({
    providers: new Map([
      ['cli', {
        baseUrl: 'subprocess://cli', token: 'local', compat: 'openai-responses',
        invoke: async () => { invokeCalls += 1; throw Object.assign(new Error('Free usage limit reached'), { statusCode: 403 }); },
      }],
    ]),
    defaultRoute: { provider: 'cli', modelId: 'm' },
    models: [{ provider: 'cli', modelId: 'm', id: 'cli/m', name: 'm' }],
    recordStats: false,
  });
  t.after(async () => { await proxy.close(); });
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-code/cli/m', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 429, text);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.match(text, /rate_limit_error/);
  assert.equal(invokeCalls, 1, 'quota refusal is terminal: single attempt, no failover');
});

test('network classifier parity between proxy and protocol lanes (#9)', async () => {
  const { isRetryableNetworkErrorLocal } = await import('../src/protocols/index.js');
  const cases = [
    Object.assign(new Error('x'), { code: 'ECONNRESET' }),
    Object.assign(new Error('x'), { cause: Object.assign(new Error('y'), { code: 'ETIMEDOUT' }) }),
    Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('y'), { code: 'UND_ERR_SOCKET' }) }),
    Object.assign(new Error('dns'), { code: 'EAI_AGAIN' }),
    new Error('invalid request'),
    Object.assign(new Error('bad url'), { code: 'ERR_INVALID_URL' }),
    null,
  ];
  for (const err of cases) {
    assert.equal(
      isRetryableNetworkErrorLocal(err),
      isRetryableNetworkError(err),
      `classifier parity for ${err?.code || err?.cause?.code || err?.message}`,
    );
  }
});

test('streaming invoke switches the attempt timer to idle semantics on first text (#9)', async () => {
  const { dispatchUniversalRequest } = await import('../src/protocols/index.js');
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true; },
    write() { this.headersSent = true; },
    end() { this.writableEnded = true; },
    flushHeaders() { this.headersSent = true; },
  };
  const ctrl = new AbortController();
  let startStreamCalls = 0;
  let progressCalls = 0;
  const attemptTimeout = {
    signal: ctrl.signal,
    startStream: () => { startStreamCalls += 1; return () => { progressCalls += 1; }; },
    settled: () => {},
  };
  const outcome = await dispatchUniversalRequest({
    clientProtocol: 'anthropic',
    body: { model: 'inv/m', stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    route: { provider: 'invp', modelId: 'm' },
    provider: {
      invoke: async ({ onText }) => {
        onText?.('hello');
        await new Promise((r) => setTimeout(r, 10));
        return { text: 'hello' };
      },
    },
    res,
    signal: ctrl.signal,
    attemptTimeout,
    deferError: true,
    keepAliveMs: 5,
  });
  assert.equal(outcome.ok, true);
  assert.equal(startStreamCalls, 1, 'attempt timer switched to idle semantics when the stream opened');
  assert.ok(progressCalls >= 1, 'streamed deltas refresh the idle timer');
});

test('deferred invoke-lane failure is not committed by keepalive stream-open (#9)', async () => {
  const { dispatchUniversalRequest } = await import('../src/protocols/index.js');
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true; },
    write() { this.headersSent = true; },
    end() { this.writableEnded = true; },
    flushHeaders() { this.headersSent = true; },
  };
  const outcome = await dispatchUniversalRequest({
    clientProtocol: 'anthropic',
    body: { model: 'inv/m', stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    route: { provider: 'invp', modelId: 'm' },
    provider: {
      invoke: async () => {
        await new Promise((r) => setTimeout(r, 40));
        throw Object.assign(new Error('overloaded'), { statusCode: 529 });
      },
    },
    res,
    deferError: true,
    keepAliveMs: 5,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 529);
  assert.equal(res.headersSent, false, 'deferred error must not be written as a committed stream');
  assert.equal(res.writableEnded, false);
});

test('plain serve-lane 5xx stays terminal: no router failover, one serve run (#9)', async (t) => {
  let serveCalls = 0;
  const { hits, post } = await makeHarness(t, [
    { name: 'opencode', model: 'iceman-free', baseUrl: 'https://opencode.ai/zen/v1', respond: okChat(), providerExtra: { integrationID: 'opencode' } },
    { name: 'other', model: 'm-other', respond: okChat(), default: true },
  ], {
    gatewayRetryDelayMs: 0,
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw', pid: 1, exited: false, close() {} }),
    chatImpl: async () => {
      serveCalls += 1;
      throw new OpenBridgeError('model exploded downstream', { code: 'SERVE_RUN_FAILED', errorStatus: 503, errorType: 'provider_error' });
    },
  });
  const res = await post('claude-code/opencode/iceman-free');
  assert.equal(res.status, 502, res.text);
  assert.equal(serveCalls, 1, 'serve lane ran once (inner semantics only)');
  assert.deepEqual(hits, [], 'no direct-route failover from the serve lane');
});

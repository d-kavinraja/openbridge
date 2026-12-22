// test/disconnect-abort.test.js — issue #61 regressions.
// A /v1/messages client disconnect must abort the upstream work (native
// passthrough, translated chat/completions and the opencode serve lane)
// without being mistaken for an upstream/auth/quota failure, while a normal
// completion must never abort anything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readStats } from '../src/opencode.js';
import { EventEmitter } from 'node:events';

import { startProxy, waitForDrain, bridgeOpenaiStreamToAnthropic } from '../src/proxy.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 3000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

/** Minimal HTTP client for the proxy under test. */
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
          resolve({ status: res.statusCode, headers: res.headers, raw: text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/**
 * Start a /v1/messages POST and destroy the client socket once the upstream
 * mock reports it actually started. This is a real downstream disconnect.
 */
function disconnectAfter(port, body, started) {
  const data = JSON.stringify(body);
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
  });
  req.on('error', () => {});
  req.end(data);
  return started.then(() => req.destroy());
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const messageBody = (model, overrides = {}) => ({
  model,
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hi' }],
  ...overrides,
});

const openaiSse = (model, text) =>
  [
    `data: ${JSON.stringify({ id: 'cc', model, choices: [{ index: 0, delta: { role: 'assistant' } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'cc', model, choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'cc', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');

const nativeSse =
  'event: message_start\n' +
  'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
  'event: message_stop\n' +
  'data: {"type":"message_stop"}\n\n';

test('native /v1/messages: downstream disconnect aborts the upstream fetch', async (t) => {
  let captured = null;
  const started = deferred();
  const cache = await mkdtemp(join(tmpdir(), 'ob-abort-stats-'));
  const stateEnv = { XDG_CACHE_HOME: cache };
  const proxy = await startProxy({
    stateEnv,
    providers: new Map([
      ['p1', { baseUrl: 'http://native.test', token: 'tok', compat: 'anthropic', nativeAnthropic: true }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'claude-sonnet-4-5' },
    models: [{ id: 'p1/claude-sonnet-4-5', provider: 'p1', modelId: 'claude-sonnet-4-5' }],
    fetchImpl: (url, init) => {
      captured = init.signal;
      started.resolve();
      return new Promise((resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    },
  });
  t.after(async () => {
    try {
      await proxy.close();
      assert.equal(readStats({ env: stateEnv }).totals.attempts, 0);
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  });

  await disconnectAfter(proxy.port, messageBody('claude-code/p1/claude-sonnet-4-5', { stream: true }), started.promise);

  await waitFor(() => captured?.aborted === true, { label: 'native upstream fetch abort' });
  assert.equal(captured.aborted, true);
});

test('translated /chat/completions: downstream disconnect aborts fetch and suppresses the usage retry', async (t) => {
  let captured = null;
  let fetchCalls = 0;
  const started = deferred();
  const proxy = await startProxy({
    providers: new Map([['p1', { baseUrl: 'http://translated.test', token: 'tok', compat: 'openai' }]]),
    defaultRoute: { provider: 'p1', modelId: 'glm-5.3' },
    models: [{ id: 'p1/glm-5.3', provider: 'p1', modelId: 'glm-5.3' }],
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      captured = init.signal;
      started.resolve();
      await new Promise((resolve) => {
        if (init.signal.aborted) resolve();
        else init.signal.addEventListener('abort', resolve, { once: true });
      });
      // This 400 would normally trigger the stream_options usage retry; it
      // must not once the client is gone.
      return new Response(JSON.stringify({ error: { message: 'stream_options.include_usage is not supported' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  t.after(() => proxy.close());

  await disconnectAfter(proxy.port, messageBody('claude-code/p1/glm-5.3', { stream: true }), started.promise);

  await waitFor(() => captured?.aborted === true, { label: 'translated upstream fetch abort' });
  await delay(100);
  assert.equal(captured.aborted, true);
  assert.equal(fetchCalls, 1, 'no retry after the downstream client disconnected');
});

test('serve lane: downstream disconnect forwards the signal and skips the serve restart', async (t) => {
  let captured = null;
  let serveCalls = 0;
  let ensureCalls = 0;
  const started = deferred();
  const proxy = await startProxy({
    providers: new Map([
      ['p1', { baseUrl: 'http://serve.test', token: '', compat: 'openai', integrationID: 'opencode', viaServe: true }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'glm-5.3' },
    models: [{ id: 'p1/glm-5.3', provider: 'p1', modelId: 'glm-5.3' }],
    ensureServe: async () => {
      ensureCalls += 1;
      return { url: 'http://serve.test', password: 'pw' };
    },
    chatImpl: (args) => {
      serveCalls += 1;
      captured = args.signal;
      started.resolve();
      return new Promise((resolve, reject) => {
        args.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('serve bridge cancelled'), { code: 'SERVE_CANCELLED' })),
          { once: true },
        );
      });
    },
  });
  t.after(() => proxy.close());

  await disconnectAfter(proxy.port, messageBody('claude-code/p1/glm-5.3'), started.promise);

  await waitFor(() => captured?.aborted === true, { label: 'serve lane abort' });
  await delay(100);
  assert.equal(captured.aborted, true);
  assert.equal(serveCalls, 1);
  assert.equal(ensureCalls, 1, 'a client disconnect must not restart the serve bridge');
});

test('serve lane streaming: client disconnect clears keepalive and aborts the serve call', async (t) => {
  let captured = null;
  const started = deferred();
  const proxy = await startProxy({
    providers: new Map([
      ['p1', { baseUrl: 'http://serve.test', token: '', compat: 'openai', integrationID: 'opencode', viaServe: true }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'glm-5.3' },
    models: [{ id: 'p1/glm-5.3', provider: 'p1', modelId: 'glm-5.3' }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    serveKeepaliveGraceMs: 5,
    serveKeepaliveMs: 10,
    chatImpl: (args) => {
      captured = args.signal;
      // Let the keepalive timer start before the client disconnects.
      setTimeout(() => started.resolve(), 30);
      return new Promise((resolve, reject) => {
        args.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('serve bridge cancelled'), { code: 'SERVE_CANCELLED' })),
          { once: true },
        );
      });
    },
  });
  t.after(() => proxy.close());

  await disconnectAfter(proxy.port, messageBody('claude-code/p1/glm-5.3', { stream: true }), started.promise);
  await waitFor(() => captured?.aborted === true, { label: 'streaming serve lane abort' });
  await delay(50);
  assert.equal(captured.aborted, true);
});

test('normal completion never aborts the upstream signal', async (t) => {
  const captured = [];
  const proxy = await startProxy({
    providers: new Map([
      ['native', { baseUrl: 'http://native.test', token: 'tok', compat: 'anthropic', nativeAnthropic: true }],
      ['translated', { baseUrl: 'http://translated.test', token: 'tok', compat: 'openai' }],
      ['serve', { baseUrl: 'http://serve.test', token: '', compat: 'openai', integrationID: 'opencode', viaServe: true }],
    ]),
    defaultRoute: { provider: 'translated', modelId: 'glm-5.3' },
    models: [
      { id: 'native/claude-sonnet-4-5', provider: 'native', modelId: 'claude-sonnet-4-5' },
      { id: 'translated/glm-5.3', provider: 'translated', modelId: 'glm-5.3' },
      { id: 'serve/glm-5.3', provider: 'serve', modelId: 'glm-5.3' },
    ],
    fetchImpl: async (url, init) => {
      captured.push(init.signal);
      if (url.startsWith('http://native.test')) {
        return new Response(nativeSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(openaiSse('glm-5.3', 'hello'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async (args) => {
      captured.push(args.signal);
      return { text: 'serve answer' };
    },
  });
  t.after(() => proxy.close());

  const native = await request(proxy.port, { body: messageBody('claude-code/native/claude-sonnet-4-5', { stream: true }) });
  assert.equal(native.status, 200);
  const translated = await request(proxy.port, { body: messageBody('claude-code/translated/glm-5.3', { stream: true }) });
  assert.equal(translated.status, 200);
  const served = await request(proxy.port, { body: messageBody('claude-code/serve/glm-5.3') });
  assert.equal(served.status, 200);

  await delay(100);
  assert.equal(captured.length, 3);
  for (const signal of captured) {
    assert.equal(signal.aborted, false, 'normal completion must not abort upstream work');
  }
});

test('waitForDrain: resolves promptly on abort and cleans up listeners', async () => {
  const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
  const already = new AbortController();
  already.abort();
  await waitForDrain(res, already.signal);
  assert.equal(res.listenerCount('drain'), 0);

  const ctrl = new AbortController();
  let settled = false;
  const waiting = waitForDrain(res, ctrl.signal).then(() => { settled = true; });
  await delay(10);
  assert.equal(settled, false);
  ctrl.abort();
  await Promise.race([waiting, delay(500).then(() => { throw new Error('waitForDrain hung on abort'); })]);
  assert.equal(settled, true);
  assert.equal(res.listenerCount('drain') + res.listenerCount('close') + res.listenerCount('error'), 0);
});

test('bridgeOpenaiStreamToAnthropic: upstream abort unblocks a stalled drain wait', async () => {
  const stalledRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
  const ctrl = new AbortController();
  let sawBackpressure = false;
  const writeEvent = () => ((sawBackpressure = true), false);
  writeEvent.drain = (signal) => waitForDrain(stalledRes, signal);
  const readable = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"id":"cc","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'));
    },
  });
  const bridged = bridgeOpenaiStreamToAnthropic(readable, writeEvent, () => {}, { signal: ctrl.signal });
  await waitFor(() => sawBackpressure && stalledRes.listenerCount('drain') === 1, { label: 'stalled drain wait' });
  ctrl.abort();
  const result = await Promise.race([bridged, delay(500).then(() => { throw new Error('drain hung after abort'); })]);
  assert.deepEqual(result, { complete: false, aborted: true });
  assert.equal(stalledRes.listenerCount('drain'), 0);
});

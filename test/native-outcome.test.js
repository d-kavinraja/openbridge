import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from '../src/proxy.js';
import { readStats } from '../src/opencode.js';

const start = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":9,"output_tokens":1}}}\n\n';
const delta = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n';
const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const error = 'event: error\ndata: {"type":"error","error":{"message":"ação"}}\n\n';

async function relay(t, text, { broken = false, missing = false, background = false, expectErrorFrame = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ob-native-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const stateEnv = { XDG_CACHE_HOME: dir, OPENBRIDGE_MAX_ATTEMPTS: '1' };
  const pins = [];
  let requests = 0;
  const modelId = background ? 'claude-haiku-4-5' : 'claude-sonnet-4-5';
  const proxy = await startProxy({
    providers: new Map([['mock', { baseUrl: 'http://mock.test', token: 'test', compat: 'anthropic' }]]),
    defaultRoute: { provider: 'mock', modelId: 'default' },
    haikuRoute: { provider: 'mock', modelId: 'claude-haiku-4-5' },
    models: [{ id: 'mock/' + modelId, provider: 'mock', modelId }],
    fetchImpl: async (url) => {
      assert.equal(url, 'http://mock.test/messages');
      requests++;
      const bytes = Buffer.from(text);
      let pos = 0;
      const stream = missing ? null : new ReadableStream({
        pull(controller) {
          if (pos < bytes.length) controller.enqueue(Uint8Array.of(bytes[pos++]));
          else if (broken) controller.error(new Error('read failed'));
          else controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
    rememberSessionModel: ({ modelId }) => { pins.push(modelId); return true; },
    stateEnv,
  });
  try {
    const response = await fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: true, max_tokens: 32, metadata: { session_id: 'test-native' },
        model: 'claude-code/mock/' + modelId,
        messages: [{ role: 'user', content: 'hi' }],
        tools: background ? [] : [{ name: 'echo', input_schema: { type: 'object' } }],
      }),
    });
    assert.equal(response.status, missing ? 502 : 200);
    if (missing) assert.equal((await response.json()).type, 'error');
    else if (expectErrorFrame) {
      const body = Buffer.from(await response.arrayBuffer()).toString('utf8');
      assert.ok(body.startsWith(text), 'original bytes are preserved verbatim');
      assert.ok(body.includes('event: error\n'), 'a truncated native stream gets an explicit error frame');
      assert.ok(body.trimEnd().endsWith('{"type":"message_stop"}'), 'the appended error is terminated by message_stop');
    }
    else assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(text));
  } finally {
    await proxy.close();
  }
  assert.equal(requests, 1);
  const { totals, tokens } = readStats({ env: stateEnv });
  return { pins, attempts: totals.attempts, ok: totals.ok, errors: totals.errors, input: tokens.input, output: tokens.output };
}

for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
  test('native SSE: bytewise ' + name + ' preserves bytes and cumulative usage', async (t) => {
    const text = start + ': heartbeat\n\nevent: future\ndata: {"type":"future"}\n\n' + delta + stop;
    const result = await relay(t, text.replaceAll('\n', newline));
    assert.deepEqual(result, { pins: ['claude-sonnet-4-5'], attempts: 1, ok: 1, errors: 0, input: 9, output: 4 });
  });
}

for (const [name, tail, broken = false] of [
  ['no terminal frame', ''],
  ['unterminated stop', stop.trimEnd()],
  ['error before stop', error + stop],
  ['error after stop', stop + error],
  ['duplicate stop', stop + stop],
  ['mismatched stop event', stop.replace('event: message_stop', 'event: ping')],
  ['named error with bad data', 'event: error\ndata: not-json\n\n' + stop],
  ['failed read after stop', stop, true],
  ['OpenAI sentinel only', 'data: [DONE]\n\n'],
]) {
  test('native SSE: ' + name + ' counts one failure, keeps usage and skips pinning', async (t) => {
    const result = await relay(t, start + delta + tail, { broken, expectErrorFrame: name === 'no terminal frame' || name === 'OpenAI sentinel only' });
    assert.deepEqual(result, { pins: [], attempts: 1, ok: 0, errors: 1, input: 9, output: 4 });
  });
}

for (const [label, tail, ok] of [['complete', stop, 1], ['error', error + stop, 0]]) {
  test('native background SSE: ' + label + ' retains usage without pinning the helper', async (t) => {
    const result = await relay(t, start + delta + tail, { background: true });
    assert.deepEqual(result, { pins: [], attempts: 1, ok, errors: 1 - ok, input: 9, output: 4 });
  });
}

test('native SSE: stop without a start is not a successful message', async (t) => {
  const result = await relay(t, stop);
  assert.deepEqual(result, { pins: [], attempts: 1, ok: 0, errors: 1, input: 0, output: 0 });
});

test('native SSE: no response body fails before committing headers', async (t) => {
  const result = await relay(t, '', { missing: true });
  assert.deepEqual(result, { pins: [], attempts: 1, ok: 0, errors: 1, input: 0, output: 0 });
});

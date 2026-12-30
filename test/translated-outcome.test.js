import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bridgeOpenaiStreamToAnthropic, parseSseEvents, startProxy } from '../src/proxy.js';
import { readStats } from '../src/opencode.js';

const prefix = 'data: {"choices":[{"index":0,"delta":{"content":"ação"}}]}\n\n';
const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
const error = 'data: {"error":{"message":"synthetic failure"}}\n\n';
const done = 'data: [DONE]\n\n';

async function run(t, background, data, type = 'text/event-stream', expectedStatus = 200) {
  const dir = await mkdtemp(join(tmpdir(), 'ob-translated-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const stateEnv = { XDG_CACHE_HOME: dir, OPENBRIDGE_MAX_ATTEMPTS: '1' };
  const pins = [];
  let requests = 0;
  let recoveries = 0;
  const proxy = await startProxy({
    providers: new Map([['mock', { baseUrl: 'http://mock.test', token: 'test', compat: 'openai', protocol: 'openai-chat' }]]),
    defaultRoute: { provider: 'mock', modelId: 'default' },
    haikuRoute: { provider: 'mock', modelId: 'helper' },
    models: ['default', 'picked', 'helper'].map(modelId => ({ id: 'mock/' + modelId, provider: 'mock', modelId })),
    fetchImpl: async () => {
      requests++;
      return new Response(data, { headers: { 'content-type': type } });
    },
    rememberSessionModel: ({ modelId }) => { pins.push(modelId); return true; },
    ensureServe: async () => { recoveries++; throw new Error('unexpected recovery'); },
    stateEnv,
  });
  let events;
  try {
    const response = await fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: true, max_tokens: 32, metadata: { session_id: 'test-session-150' },
        model: 'claude-code/mock/' + (background ? 'helper' : 'picked'),
        messages: [{ role: 'user', content: 'hi' }],
        tools: background ? [] : [{ name: 'echo', input_schema: { type: 'object' } }],
      }),
    });
    assert.equal(response.status, expectedStatus);
    if (expectedStatus === 502) {
      assert.equal((await response.json()).type, 'error');
    } else {
      events = parseSseEvents(await response.text());
    }
  } finally {
    await proxy.close(); // flush the actual stats queue before reading the isolated state
  }
  assert.equal(requests, 1);
  assert.equal(recoveries, 0, 'an explicit failure is not a truncated answer to retry');
  const { attempts, ok, errors } = readStats({ env: stateEnv }).totals;
  return { events, pins, attempts, ok, errors };
}

test('split CRLF keeps multi-line data together and bare CR dispatches before the next read', async () => {
  const chunks = ['data: {"choices":\r', '', '\ndata: [{"delta":{"content":"ação"}}]}\r\r', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\r', 'data: [DONE]\r\r'];
  const encoder = new TextEncoder();
  let text = '';
  const beforeRead = [];
  const body = new ReadableStream({
    pull(controller) {
      beforeRead.push(text);
      if (chunks.length) controller.enqueue(encoder.encode(chunks.shift()));
      else controller.close();
    },
  }, { highWaterMark: 0 });
  const result = await bridgeOpenaiStreamToAnthropic(body, (_, data) => {
    text += data.delta?.text ?? '';
  }, undefined, { requireFinish: true });
  assert.equal(beforeRead[3], 'ação');
  assert.equal(text, 'ação');
  assert.equal(result.complete, true);
});

test('requireFinish: a [DONE]-only stream without finish_reason is incomplete, not a silent success', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(prefix + done));
      controller.close();
    },
  });
  const eventNames = [];
  const result = await bridgeOpenaiStreamToAnthropic(body, (name) => { eventNames.push(name); }, undefined, { requireFinish: true });
  assert.equal(result.complete, false);
  assert.ok(!eventNames.includes('message_delta'), 'no synthesized message_delta for an unfinished stream');
  assert.ok(!eventNames.includes('message_stop'), 'no synthesized message_stop for an unfinished stream');
});

test('finish_reason length drops buffered partial tool arguments instead of repairing them into executable calls', async () => {
  const encoder = new TextEncoder();
  const partialTool = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\\"command\\":\\"unterminated"}}]}}]}\n\n';
  const lengthFinish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n';
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(partialTool + lengthFinish + done));
      controller.close();
    },
  });
  const events = [];
  const result = await bridgeOpenaiStreamToAnthropic(body, (name, data) => { events.push({ name, data }); }, undefined, { requireFinish: true });
  assert.equal(result.complete, true);
  assert.ok(!JSON.stringify(events).includes('"tool_use"'), 'partial tool JSON must not be emitted as an executable tool_use');
  const delta = events.find((e) => e.name === 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'max_tokens');
});

test('provider sanitizeThink opt-in survives startProxy normalization and strips think tags (#15)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ob-sanitize-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const thinkData = 'data: {"choices":[{"index":0,"delta":{"content":"<think>secret reasoning</think>visible answer"}}]}\n\n' + finish + done;
  const proxy = await startProxy({
    providers: new Map([['mock', { baseUrl: 'http://mock.test', token: 'test', compat: 'openai', protocol: 'openai-chat', sanitizeThink: true }]]),
    defaultRoute: { provider: 'mock', modelId: 'default' },
    haikuRoute: { provider: 'mock', modelId: 'helper' },
    models: ['default', 'picked', 'helper'].map(modelId => ({ id: 'mock/' + modelId, provider: 'mock', modelId })),
    fetchImpl: async () => new Response(thinkData, { headers: { 'content-type': 'text/event-stream' } }),
    stateEnv: { XDG_CACHE_HOME: dir, OPENBRIDGE_MAX_ATTEMPTS: '1' },
  });
  t.after(async () => { await proxy.close(); });
  const response = await fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: true, max_tokens: 32, metadata: { session_id: 'test-sanitize' },
      model: 'claude-code/mock/picked',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'echo', input_schema: { type: 'object' } }],
    }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes('secret reasoning'), 'think content is stripped when the provider opts in');
  assert.ok(text.includes('visible answer'));
});

for (const background of [false, true]) {
  const lane = background ? 'background' : 'foreground';
  for (const [name, data, type] of [
    ['SSE', prefix + finish + done],
    ['CR-only SSE', (prefix + finish + done).replaceAll('\n', '\r')],
    ['JSON', '{"choices":[{"message":{"content":"ação"},"finish_reason":"stop"}]}', 'application/json'],
  ]) {
    test(lane + ': a complete ' + name + ' answer records one success', async (t) => {
      const { events, ...state } = await run(t, background, data, type);
      assert.deepEqual(state, { pins: background ? [] : ['picked'], attempts: 1, ok: 1, errors: 0 });
      assert.ok(events.some(e => e.data.delta?.text === 'ação'));
      assert.equal(events.at(-1).event, 'message_stop');
    });
  }

  for (const [name, data, type, status] of [
    ['error followed by DONE', prefix + error + done],
    ['CR-only error followed by DONE', (prefix + error + done).replaceAll('\n', '\r')],
    ['error at EOF', prefix + error],
    ['failed read', new ReadableStream({ start(c) { c.error(new Error('broken body')); } }), 'text/event-stream', background ? 502 : 200],
    ['invalid JSON', 'not json', 'application/json'],
    ['missing choice', '{}', 'application/json'],
    ['JSON error', '{"error":{"message":"synthetic failure"}}', 'application/json'],
  ]) {
    test(lane + ': ' + name + ' records one failure and no session pin', async (t) => {
      const { events, ...state } = await run(t, background, data, type, status);
      assert.deepEqual(state, { pins: [], attempts: 1, ok: 0, errors: 1 });
      if (status === 502) return; // HTTP error before SSE headers
      assert.deepEqual(events.slice(-2).map(e => e.event), ['error', 'message_stop']);
      assert.equal(events.filter(e => e.event === 'error').length, 1);
      assert.ok(!events.some(e => e.event === 'message_delta'));
      if (background) assert.ok(!events.some(e => e.event === 'content_block_delta'));
    });
  }
}

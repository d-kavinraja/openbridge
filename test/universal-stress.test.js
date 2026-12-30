import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startProxy } from '../src/proxy.js';
import { createResponsesStateStore, parseOpenaiResponsesStreamToCanonical } from '../src/protocols/openai-responses.js';
import { setTimeout as delay } from 'node:timers/promises';

test('Responses: concurrent routes, repeated upstream IDs, branches, replay and store:false', async t => {
  const accounts = ['alpha', 'beta'];
  const providers = new Map(accounts.map(account => [account, {
    baseUrl: 'subprocess://' + account, token: 'local', compat: 'openai-responses',
    async invoke({ request, modelId }) {
      const input = request.messages.map(m => m.content.map(p => p.text).join('')).join('|');
      await delay(input.length % 7);
      return { id: 'resp_fixed', content: [{ type: 'text', text: account + ':' + modelId + ':' + input }] };
    },
  }]));
  const proxy = await startProxy({
    providers, defaultRoute: { provider: 'alpha', modelId: 'one' },
    models: accounts.flatMap(provider => ['one', 'two'].map(modelId => ({
      provider, modelId, id: provider + '/' + modelId, name: modelId,
    }))),
    authToken: 'local-test', recordStats: false,
  });
  t.after(() => proxy.close());
  async function call(body, status = 200) {
    const res = await fetch('http://127.0.0.1:' + proxy.port + '/v1/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-test' },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    assert.equal(res.status, status, raw.slice(0, 180));
    if (status !== 200) return;
    if (!body.stream) return JSON.parse(raw);
    const events = raw.split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const done = events.filter(ev => ev.type === 'response.completed');
    assert.equal(done.length, 1);
    assert.equal(done[0].response.id, events[0].response.id);
    return done[0].response;
  }
  const ids = new Set();
  await Promise.all(Array.from({ length: 32 }, async (_, i) => {
    const provider = accounts[i % 2];
    const modelId = i % 4 < 2 ? 'one' : 'two';
    const model = provider + '/' + modelId;
    const input = 'private-' + i + '-🦊';
    const first = await call({ model, input, stream: i % 3 === 0 });
    assert.ok(!ids.has(first.id));
    ids.add(first.id);
    const prefix = provider + ':' + modelId + ':';
    const answer = prefix + input;
    assert.equal(first.output[0].content[0].text, answer);
    const next = { previous_response_id: first.id, input: 'next', model };
    await Promise.all([
      call({ ...next, model: accounts[1 - i % 2] + '/' + modelId }, 400),
      call({ ...next, model: provider + '/' + (modelId === 'one' ? 'two' : 'one') }, 400),
      ...[true, false].map(async stream => {
        const second = await call({ ...next, stream, store: false });
        assert.equal(second.output[0].content[0].text, prefix + input + '|' + answer + '|next');
        await call({ ...next, previous_response_id: second.id }, 400);
      }),
    ]);
  }));
});

test('nested tool input snapshots and invalid LRU bounds', () => {
  assert.throws(() => createResponsesStateStore({ maxEntries: -1 }), RangeError);
  const store = createResponsesStateStore();
  const messages = [{ role: 'assistant', content: [{ type: 'tool_use', input: { nested: ['first'] } }] }];
  store.set('one', messages);
  messages[0].content[0].input.nested.push('outer');
  store.get('one')[0].content[0].input.nested.push('reader');
  assert.deepEqual(store.get('one')[0].content[0].input.nested, ['first']);
});

test('Responses SSE byte splits, incomplete, duplicate terminal, failure and premature EOF', async () => {
  const frame = type => 'data: ' + JSON.stringify({ type, response: {} }) + '\r\n\r\n';
  for (const [ending, terminal] of [
    [frame('response.incomplete'), 'done'],
    [frame('response.completed') + frame('response.failed'), 'done'],
    [frame('response.failed') + frame('response.completed'), 'error'],
    ['', 'error'],
  ]) {
    const data = 'data: {"type":"response.output_text.delta","delta":"🦊漢字"}\r\n\r\n' + ending;
    async function* split() { for (const byte of Buffer.from(data)) yield Uint8Array.of(byte); }
    const events = [];
    await parseOpenaiResponsesStreamToCanonical(split(), ev => events.push(ev));
    assert.equal(events.find(ev => ev.type === 'text_delta')?.text, '🦊漢字');
    assert.deepEqual(events.filter(ev => ['done', 'error'].includes(ev.type)).map(ev => ev.type), [terminal]);
    if (ending.includes('response.incomplete')) assert.equal(events.at(-1).stopReason, 'max_tokens');
  }
});

test('interleaved Responses calls close in reverse order without swapping arguments or namespaces', async () => {
  const { createOpenaiResponsesStreamEmitter } = await import('../src/protocols/openai-responses.js');
  const chunks = [];
  const { emit } = createOpenaiResponsesStreamEmitter(chunk => chunks.push(chunk), {
    toolNames: new Map([['probe__launch', { namespace: 'probe', name: 'launch' }]]),
  });
  for (let index = 0; index < 16; index++) {
    emit({ type: 'tool_use_start', id: 'call_' + index, index, name: 'probe__launch' });
  }
  for (let index = 15; index >= 0; index--) {
    emit({ type: 'tool_use_delta', index, argumentsDelta: JSON.stringify({ index }) });
    emit({ type: 'tool_use_end', index });
    emit({ type: 'tool_use_delta', index, argumentsDelta: 'late' });
  }
  emit({ type: 'done', stopReason: 'max_tokens' });
  emit({ type: 'done', stopReason: 'end_turn' });
  const events = chunks.map(s => JSON.parse(s.split('data: ')[1]));
  assert.equal(events.filter(ev => ev.type === 'response.function_call_arguments.delta').length, 16);
  assert.equal(events.at(-1).type, 'response.incomplete');
  const response = events.at(-1).response;
  assert.equal(response.status, 'incomplete');
  assert.equal(response.output.length, 16);
  response.output.forEach((tool, index) => {
    assert.equal(tool.namespace, 'probe');
    assert.equal(tool.name, 'launch');
    assert.equal(tool.call_id, 'call_' + index);
    assert.deepEqual(JSON.parse(tool.arguments), { index });
  });
});

test('AGY keeps required fields and nested JSON schema on Gemini ingress', async () => {
  const { geminiToCanonical } = await import('../src/protocols/gemini.js');
  const parametersJsonSchema = {
    type: 'object', required: ['Path'], properties: { Path: { type: 'string' } }, additionalProperties: false,
  };
  const request = geminiToCanonical({ tools: [{ functionDeclarations: [{ name: 'read_file', parametersJsonSchema }] }] });
  assert.deepEqual(request.tools[0].inputSchema, parametersJsonSchema);
});

test('a pending SSE read releases its lock and discards the partial frame on cancellation', { timeout: 1500 }, async () => {
  const { consumeSseStream } = await import('../src/protocols/sse.js');
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: unfinished')); },
    cancel() { cancelled = true; },
  });
  const events = [];
  const reading = consumeSseStream(stream, ev => events.push(ev), { signal: controller.signal });
  await delay(5);
  controller.abort();
  await reading;
  assert.ok(cancelled);
  assert.equal(stream.locked, false);
  assert.deepEqual(events, []);
});

test('AGY accepts native model labels while the client environment remains session-local', async () => {
  const { resolveClientAdapter, findExecutable } = await import('../src/clients/index.js');
  const agy = resolveClientAdapter('agy');
  const original = { GEMINI_API_KEY: 'real-account-key', GOOGLE_GEMINI_BASE_URL: 'original' };
  const first = agy.buildEnv({ env: original, port: 32001, token: 'one' });
  const second = agy.buildEnv({ env: original, port: 32002, token: 'two' });
  assert.equal(original.GEMINI_API_KEY, 'real-account-key');
  assert.equal(first.GEMINI_API_KEY, 'one');
  assert.equal(second.GEMINI_API_KEY, 'two');
  assert.equal(first.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:32001');
  assert.equal(second.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:32002');
  assert.deepEqual(agy.buildArgs({ model: 'codex/default', args: ['--print', 'hi'] }),
    ['--settings', '{"modelProvider":"gemini"}', '--print', 'hi']);
  const { dirname, basename, extname } = await import('node:path');
  const name = basename(process.execPath, extname(process.execPath));
  assert.equal(findExecutable(name, { env: { Path: dirname(process.execPath) }, platform: 'win32' }), process.execPath);
});

test('Upstream errors and premature Chat EOF fail streamed Responses without saving a partial turn', async () => {
  const { dispatchUniversalRequest } = await import('../src/protocols/index.js');
  const frame = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
  const partial = frame({ candidates: [{ content: { parts: [{ text: 'ação' }] } }] });
  const failure = frame({ error: { code: 503, status: 'UNAVAILABLE', message: 'try later' } });
  const stop = frame({ candidates: [{ finishReason: 'STOP' }] });
  const chat = frame({ choices: [{ delta: { content: 'partial' } }] });
  const done = 'data: [DONE]\r\n\r\n';
  for (const [compat, wire, message = 'try later'] of [
    ['gemini', failure],
    ['gemini', partial + failure],
    ['gemini', partial + failure + stop],
    ['gemini', failure + failure],
    ['openai-chat', chat, 'OpenAI Chat stream ended without a terminal event'],
    ['openai-chat', failure],
    ['openai-chat', chat + failure],
    ['openai-chat', chat + failure + done],
    ['openai-chat', frame({ error: 'try later' }) + failure],
  ]) {
    const chunks = [];
    const writes = [];
    const result = await dispatchUniversalRequest({
      clientProtocol: 'openai-responses',
      body: { input: 'test', stream: true },
      route: { provider: 'local', modelId: 'demo' },
      provider: { compat, baseUrl: 'https://example.invalid', token: 'local' },
      stateStore: { set: (...args) => writes.push(args) },
      res: { writeHead() {}, write: chunk => chunks.push(chunk), end() {} },
      fetchImpl: async () => new Response(wire),
    });
    const events = chunks.join('').split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const terminal = events.filter(ev => ['response.completed', 'response.failed'].includes(ev.type));
    assert.deepEqual(terminal.map(ev => ev.type), ['response.failed']);
    assert.equal(events.at(-1).response.error.message, message);
    assert.equal(result.ok, false);
    assert.equal(writes.length, 0);
  }
});

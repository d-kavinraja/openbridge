import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from '../src/proxy.js';
import { readStats } from '../src/opencode.js';

async function run(t, data, type = 'application/json', expectedStatus = 200) {
  const dir = await mkdtemp(join(tmpdir(), 'ob-nonstream-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const stateEnv = { XDG_CACHE_HOME: dir, OPENBRIDGE_MAX_ATTEMPTS: '1' };
  const pins = [];
  let requests = 0;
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
    stateEnv,
  });
  let body;
  try {
    const response = await fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: false, max_tokens: 32, metadata: { session_id: 'test-session-nonstream' },
        model: 'claude-code/mock/picked',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(response.status, expectedStatus);
    body = await response.json();
  } finally {
    await proxy.close();
  }
  assert.equal(requests, 1);
  const { attempts, ok, errors } = readStats({ env: stateEnv }).totals;
  return { body, pins, attempts, ok, errors };
}

test('non-stream: a complete JSON answer records one success and pins the route', async (t) => {
  const { body, ...state } = await run(
    t,
    '{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}',
  );
  assert.deepEqual(state, { pins: ['picked'], attempts: 1, ok: 1, errors: 0 });
  assert.equal(body.type, 'message');
  assert.equal(body.content[0].text, 'ok');
});

for (const [name, data] of [
  ['JSON error body', '{"error":{"message":"synthetic failure"}}'],
  ['missing choice', '{}'],
]) {
  test('non-stream: ' + name + ' records one failure and no session pin', async (t) => {
    const { body, ...state } = await run(t, data, 'application/json', 502);
    assert.deepEqual(state, { pins: [], attempts: 1, ok: 0, errors: 1 });
    assert.equal(body.type, 'error');
  });
}

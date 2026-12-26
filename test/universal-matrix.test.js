// test/universal-matrix.test.js — Full 4x4 Universal Harness Bridge integration
// tests against a real startProxy() with mock loopback servers for all 4 wire
// protocols (anthropic, openai-chat, openai-responses, gemini).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startProxy } from '../src/proxy.js';

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(raw); } catch { /* ignore */ }
        handler({ req, res, body, url: req.url });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function makeMockProviderUpstreams() {
  const seen = [];

  const anthropic = startMockUpstream(({ res, body, url }) => {
    seen.push({ backend: 'anthropic', url, body });
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_a', model: 'm', usage: { input_tokens: 7, output_tokens: 0 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from-anthropic' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_a',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'from-anthropic' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 7, output_tokens: 3 },
      }));
    }
  });

  const openai = startMockUpstream(({ res, body, url }) => {
    seen.push({ backend: 'openai', url, body });
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'from-openai' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl_1',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'from-openai' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }));
    }
  });

  const responses = startMockUpstream(({ res, body, url }) => {
    seen.push({ backend: 'openai-responses', url, body });
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_up', model: body.model } })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'from-responses' })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_up', status: 'completed', output: [], usage: { input_tokens: 6, output_tokens: 4 } } })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_up',
        object: 'response',
        status: 'completed',
        model: body.model,
        output: [{ id: 'msg_r', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'from-responses' }] }],
        usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
      }));
    }
  });

  const gemini = startMockUpstream(({ res, body, url }) => {
    seen.push({ backend: 'gemini', url, body });
    if (url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ modelVersion: 'gemini-2.5', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'from-gemini' }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ modelVersion: 'gemini-2.5', candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 } })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        modelVersion: 'gemini-2.5',
        candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'from-gemini' }] } }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 },
      }));
    }
  });

  return Promise.all([anthropic, openai, responses, gemini]).then(([a, o, r, g]) => ({
    seen,
    upstreams: { anthropic: a, openai: o, responses: r, gemini: g },
    close: async () => {
      await Promise.all([a.close(), o.close(), r.close(), g.close()]);
    },
  }));
}

const TOKEN = 'test-universal-token';

async function setupMatrix() {
  const mock = await makeMockProviderUpstreams();
  const providers = new Map([
    ['anth', { baseUrl: `${mock.upstreams.anthropic.baseUrl}/v1`, token: 'k-a', compat: 'anthropic', nativeAnthropic: true, label: 'Anthropic' }],
    ['oai', { baseUrl: `${mock.upstreams.openai.baseUrl}/v1`, token: 'k-o', compat: 'openai', label: 'OpenAI' }],
    ['codex', { baseUrl: `${mock.upstreams.responses.baseUrl}/v1`, token: 'k-r', compat: 'openai-responses', label: 'Codex' }],
    ['gem', { baseUrl: `${mock.upstreams.gemini.baseUrl}/v1beta`, token: 'k-g', compat: 'gemini', label: 'Gemini' }],
  ]);
  const models = [
    { id: 'anth/claude-test', provider: 'anth', modelId: 'claude-test', name: 'Claude Test' },
    { id: 'oai/gpt-test', provider: 'oai', modelId: 'gpt-test', name: 'GPT Test' },
    { id: 'codex/codex-test', provider: 'codex', modelId: 'codex-test', name: 'Codex Test' },
    { id: 'gem/gemini-test', provider: 'gem', modelId: 'gemini-test', name: 'Gemini Test' },
  ];
  const proxy = await startProxy({
    providers,
    defaultRoute: { provider: 'oai', modelId: 'gpt-test' },
    models,
    authToken: TOKEN,
    recordStats: false,
  });
  return {
    base: `http://127.0.0.1:${proxy.port}`,
    seen: mock.seen,
    close: async () => {
      await proxy.close();
      await mock.close();
    },
  };
}

test('4x4 matrix: every client protocol talks to every backend protocol (non-streaming + streaming)', async () => {
  const ctx = await setupMatrix();
  try {
    const backends = [
      { ref: 'anth/claude-test', expected: 'from-anthropic' },
      { ref: 'oai/gpt-test', expected: 'from-openai' },
      { ref: 'codex/codex-test', expected: 'from-responses' },
      { ref: 'gem/gemini-test', expected: 'from-gemini' },
    ];

    for (const b of backends) {
      for (const stream of [false, true]) {
        // 1. Anthropic client -> backend
        const rAnth = await fetch(`${ctx.base}/v1/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ model: b.ref, max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(rAnth.status, 200, `anthropic -> ${b.ref} stream=${stream}`);
        const anthText = stream ? await rAnth.text() : JSON.stringify(await rAnth.json());
        assert.ok(anthText.includes(b.expected), `anthropic -> ${b.ref} stream=${stream}: ${anthText}`);

        // 2. OpenAI Chat client -> backend
        const rChat = await fetch(`${ctx.base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ model: b.ref, stream, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(rChat.status, 200, `openai-chat -> ${b.ref} stream=${stream}`);
        const chatText = stream ? await rChat.text() : JSON.stringify(await rChat.json());
        assert.ok(chatText.includes(b.expected), `openai-chat -> ${b.ref} stream=${stream}: ${chatText}`);

        // 3. OpenAI Responses client -> backend
        const rResp = await fetch(`${ctx.base}/v1/responses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ model: b.ref, stream, input: 'hi' }),
        });
        assert.equal(rResp.status, 200, `openai-responses -> ${b.ref} stream=${stream}`);
        const respText = stream ? await rResp.text() : JSON.stringify(await rResp.json());
        assert.ok(respText.includes(b.expected), `openai-responses -> ${b.ref} stream=${stream}: ${respText}`);

        // 4. Gemini client -> backend
        const action = stream ? 'streamGenerateContent' : 'generateContent';
        const rGem = await fetch(`${ctx.base}/v1beta/models/${b.ref}:${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': TOKEN },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        });
        assert.equal(rGem.status, 200, `gemini -> ${b.ref} stream=${stream}`);
        const gemText = stream ? await rGem.text() : JSON.stringify(await rGem.json());
        assert.ok(gemText.includes(b.expected), `gemini -> ${b.ref} stream=${stream}: ${gemText}`);
      }
    }
  } finally {
    await ctx.close();
  }
});

test('universal endpoints enforce auth, Origin, Host, and serve native model lists', async () => {
  const ctx = await setupMatrix();
  try {
    // Missing auth token rejected with native error envelopes
    const unauthChat = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'oai/gpt-test', messages: [] }),
    });
    assert.equal(unauthChat.status, 401);

    const unauthResp = await fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'oai/gpt-test', input: 'hi' }),
    });
    assert.equal(unauthResp.status, 401);

    const unauthGem = await fetch(`${ctx.base}/v1beta/models/oai/gpt-test:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
    });
    assert.equal(unauthGem.status, 401);
    const gemErr = await unauthGem.json();
    assert.equal(gemErr.error.status, 'UNAUTHENTICATED');

    // Cross-origin rejected
    const badOrigin = await fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' },
      body: JSON.stringify({ model: 'oai/gpt-test', input: 'hi' }),
    });
    assert.equal(badOrigin.status, 403);

    // OpenAI and Gemini model list formats
    const oaiList = await (await fetch(`${ctx.base}/v1/models?format=openai`)).json();
    assert.equal(oaiList.object, 'list');
    assert.ok(oaiList.data.some((m) => m.id === 'oai/gpt-test'));

    const gemList = await (await fetch(`${ctx.base}/v1beta/models`)).json();
    assert.ok(Array.isArray(gemList.models));
    assert.ok(gemList.models.some((m) => m.name === 'models/gem/gemini-test'));

    // Default /v1/models remains Anthropic-shaped (backwards compatible)
    const anthList = await (await fetch(`${ctx.base}/v1/models`)).json();
    assert.ok(Array.isArray(anthList.data));
    assert.equal(anthList.object, undefined);

    // Gemini ?key=<token> query auth works
    const gemQuery = await fetch(`${ctx.base}/v1beta/models/oai/gpt-test:generateContent?key=${TOKEN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
    });
    assert.equal(gemQuery.status, 200);
  } finally {
    await ctx.close();
  }
});

test('Responses previous_response_id stitches multi-turn context across stateless OpenAI Chat backend', async () => {
  const ctx = await setupMatrix();
  try {
    const r1 = await (await fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'oai/gpt-test', input: 'remember secret-42' }),
    })).json();
    assert.ok(r1.id.startsWith('resp_'));

    ctx.seen.length = 0;
    const r2 = await fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'oai/gpt-test', previous_response_id: r1.id, input: 'what was the secret?' }),
    });
    assert.equal(r2.status, 200);
    assert.equal(ctx.seen.length, 1);
    const sentMessages = ctx.seen[0].body.messages;
    assert.ok(sentMessages.some((m) => String(m.content).includes('secret-42')));
    assert.ok(sentMessages.some((m) => String(m.content).includes('from-openai')));
    assert.ok(sentMessages.some((m) => String(m.content).includes('what was the secret?')));
  } finally {
    await ctx.close();
  }
});

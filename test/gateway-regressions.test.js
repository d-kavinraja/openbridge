// Regression tests for the seven issues seen across simultaneous Claude Code
// sessions behind openbridge: serve-lane live progress, chunk-safe DSML
// stripping, context-window metadata diagnostics, mid-conversation system
// messages, native relay header pass-through, and concurrent isolation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';

import {
  anthropicPromptText,
  modelContextLimit,
  parseServeToolCalls,
  serveChat,
} from '../src/opencode.js';
import {
  anthropicToOpenai,
  createAnthropicSseSink,
  createDsmlStripper,
  createThinkStripper,
  detectAutoModeRequest,
  foldInlineSystemMessages,
  openaiToAnthropic,
  parseSseEvents,
  startProxy,
  stripDsmlTags,
  stripThinkTags,
} from '../src/proxy.js';
import { autoModeCompatibilityWarning, missingContextWindowNote } from '../src/runner.js';
import { createPreflight } from '../src/ui.js';
import {
  createServeToolBridge,
  MAX_PENDING_CALLS,
  mergeServeBridgeConfigContent,
  OPENCODE_BUILTIN_TOOL_PERMISSIONS,
  serveBridgeOpencodeConfig,
  serveBridgeTools,
} from '../src/serve-tool-bridge.js';

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const portOf = (server) => server.address().port;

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
          const raw = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = () => JSON.parse(raw);
          } catch {
            json = () => null;
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const jsonResponse = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

const DSML_CLOSE = '<\u200b/\uff5cDSML\uff5c calls>';
const DSML_OPEN = '<\u200b\uff5cDSML\uff5cfunction_calls>';

// ---------------------------------------------------------------------------
// 1. Chunk-safe DSML stripping (streaming + non-streaming)
// ---------------------------------------------------------------------------

test('DSML framing tags are stripped from complete text in both escapings', () => {
  assert.equal(stripThinkTags(`before ${DSML_CLOSE} after`), 'before  after');
  assert.equal(stripDsmlTags(`${DSML_OPEN}\nbody\n</\uff5cDSML\uff5cfunction_calls>`), '\nbody\n');
  // ASCII bars and no zero-width characters are covered too.
  assert.equal(stripDsmlTags('a </|DSML|invoke> b < | DSML | > c'), 'a  b  c');
  // Legitimate "<" text and HTML/XML code snippets are untouched.
  assert.equal(stripDsmlTags('if (a < b) return <div>ok</div>'), 'if (a < b) return <div>ok</div>');
  assert.equal(stripThinkTags('compare a < b and x </ y'), 'compare a < b and x </ y');
});

test('streaming sink strips a DSML closing tag split across SSE chunk boundaries', () => {
  const events = [];
  const sink = createAnthropicSseSink((name, data) => events.push({ name, data }), {
    requestBody: { messages: [{ role: 'user', content: 'hi' }] },
  });
  for (const chunk of ['visible\n\n<\u200b/', '\uff5cDSML\uff5c', ' calls>\n\nend']) {
    sink.handleDelta({ choices: [{ index: 0, delta: { content: chunk } }] });
  }
  sink.handleDelta({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sink.finish();
  const text = events
    .filter((e) => e.name === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'visible\n\n\n\nend');
  assert.ok(!text.includes('DSML'));
  assert.ok(!text.includes('\uff5c'));
});

test('chunk-safe strippers never delay or drop ordinary "<" code output', () => {
  const events = [];
  const sink = createAnthropicSseSink((name, data) => events.push({ name, data }), {
    requestBody: { messages: [{ role: 'user', content: 'hi' }] },
  });
  for (const chunk of ['if (a < b) return ', '<div>', 'x <', '  y']) {
    sink.handleDelta({ choices: [{ index: 0, delta: { content: chunk } }] });
  }
  sink.handleDelta({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sink.finish();
  const text = events
    .filter((e) => e.name === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'if (a < b) return <div>x <  y');

  // The same holds for the bare chunk-safe strippers: every chunk that ends
  // with an unambiguous "<" fragment flushes it instead of holding it.
  const stripper = createDsmlStripper();
  assert.equal(stripper.push('a < b '), 'a < b ');
  assert.equal(stripper.push('<div>'), '<div>');
  const think = createThinkStripper();
  assert.equal(think.push('1 < 2'), '1 < 2');
});

test('non-streaming translation strips DSML framing too', () => {
  const anth = openaiToAnthropic(
    {
      id: 'chatcmpl-dsml',
      model: 'm',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `hello ${DSML_CLOSE} world` } }],
      usage: {},
    },
    'm',
  );
  assert.equal(anth.content[0].text, 'hello  world');
});

// ---------------------------------------------------------------------------
// 2. Serve-lane live progress and usage
// ---------------------------------------------------------------------------

function makeServeFetch({ sessions }) {
  let created = 0;
  const bySession = new Map(sessions);
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') {
      created += 1;
      return jsonResponse({ data: { id: `ses_${created}` } });
    }
    const sessionMatch = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!sessionMatch) return jsonResponse({ error: 'not found' }, 404);
    const sid = sessionMatch[1];
    const rest = sessionMatch[2] || '';
    if (rest === '/model' || rest === '/permission') return jsonResponse({ data: {} });
    if (rest === '/prompt' && method === 'POST') return jsonResponse({ data: { id: 'msg_1' } });
    if (rest === '' && method === 'DELETE') return jsonResponse({});
    if (rest === '/message' && method === 'GET') {
      const plan = bySession.get(sid) || { polls: [] };
      plan.calls = (plan.calls || 0) + 1;
      const frame = plan.polls[Math.min(plan.calls - 1, plan.polls.length - 1)];
      return jsonResponse({ data: frame });
    }
    return jsonResponse({}, 200);
  };
}

test('serve lane streams intermediate text and usage deltas before the run completes', async (t) => {
  const sessions = [
    [
      'ses_1',
      {
        polls: [
          [{ type: 'assistant', id: 'msg_a', time: { created: 1 }, content: [{ type: 'text', text: 'Hello ' }] }],
          [{ type: 'assistant', id: 'msg_a', time: { created: 1 }, content: [{ type: 'text', text: 'Hello world, here is the answer.' }] }],
          [
            { type: 'assistant', id: 'msg_a', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'Hello world, here is the answer.' }] },
            { type: 'idle', outcome: 'idle' },
          ],
        ],
      },
    ],
  ];
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 5000 }),
    fetchImpl: makeServeFetch({ sessions }),
    serveKeepaliveGraceMs: 5,
    serveKeepaliveMs: 10,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  const events = parseSseEvents(res.raw);
  assert.equal(events.find((e) => e.event === 'message_start').data.message.model, 'claude-code/opencode/iceman-free');
  const deltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text);
  // Text streamed in more than one delta (live progress), not one final blob.
  assert.ok(deltas.length >= 2, `expected incremental text deltas, got ${JSON.stringify(deltas)}`);
  assert.equal(deltas.join(''), 'Hello world, here is the answer.');
  const messageDelta = events.find((e) => e.event === 'message_delta');
  assert.ok(messageDelta.data.usage.output_tokens > 0, 'usage carries a running output token estimate');
  assert.equal(messageDelta.data.delta.stop_reason, 'end_turn');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('serve lane streams narration live but keeps <openbridge_tool_call> tags out of text', async (t) => {
  const first = 'Let me read that file.';
  const second = `Let me read that file.${'<openbridge_tool_call>{"name":"Read","input":{"file_path":"package.json"}}</openbridge_tool_call>'}`;
  const sessions = [
    [
      'ses_1',
      {
        polls: [
          [{ type: 'assistant', id: 'msg_t', time: { created: 1 }, content: [{ type: 'text', text: first }] }],
          [
            { type: 'assistant', id: 'msg_t', time: { created: 1 }, content: [{ type: 'text', text: second }] },
            { type: 'idle', outcome: 'idle' },
          ],
        ],
      },
    ],
  ];
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 5000 }),
    fetchImpl: makeServeFetch({ sessions }),
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 64,
      tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'read package.json' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  const events = parseSseEvents(res.raw);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Let me read that file.');
  assert.ok(!text.includes('openbridge_tool_call'));
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.ok(toolStart, 'streamed response contains a tool_use block');
  assert.equal(toolStart.data.content_block.name, 'Read');
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
});

const SIMULTANEOUS_TAGS = ['alpha', 'beta', 'gamma'];
const SIMULTANEOUS_PLANS = Object.fromEntries(
  SIMULTANEOUS_TAGS.map((tag) => [
    tag,
    {
      polls: [
        [{ type: 'assistant', id: `msg_${tag}`, time: { created: 1 }, content: [{ type: 'text', text: `${tag} part one. ` }] }],
        [
          { type: 'assistant', id: `msg_${tag}`, time: { created: 1 }, content: [{ type: 'text', text: `${tag} part one. ${tag} part two.` }] },
          { type: 'idle', outcome: 'idle' },
        ],
      ],
    },
  ]),
);

function promptTagFromBody(body) {
  const content = Array.isArray(body?.messages) ? body.messages.at(-1)?.content : '';
  return typeof content === 'string' ? content : '';
}

async function runSimultaneousTagSimulation(t, { requestOrder = SIMULTANEOUS_TAGS, holdAlphaUntilOthers = false } = {}) {
  let created = 0;
  const state = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') {
      created += 1;
      const id = `ses_${created}`;
      state.set(id, { polls: 0, plan: null });
      return jsonResponse({ data: { id } });
    }
    const m = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!m || !state.has(m[1])) return jsonResponse({}, 404);
    const st = state.get(m[1]);
    const rest = m[2] || '';
    if (rest === '/model' || rest === '/permission') return jsonResponse({ data: rest === '/permission' ? [] : {} });
    if (rest === '/prompt' && method === 'POST') {
      let payload = {};
      try { payload = JSON.parse(init.body || '{}'); } catch { /* malformed body */ }
      const text = typeof payload?.text === 'string' ? payload.text : '';
      const tag = SIMULTANEOUS_TAGS.find((candidate) => text.includes(candidate));
      if (!tag) return jsonResponse({ error: 'no fake plan tag in prompt' }, 400);
      st.plan = SIMULTANEOUS_PLANS[tag];
      return jsonResponse({ data: { id: 'msg_1' } });
    }
    if (rest === '/message' && method === 'GET') {
      if (!st.plan) return jsonResponse({ error: 'fake session has no assigned plan' }, 500);
      st.polls += 1;
      const frame = st.plan.polls[Math.min(st.polls - 1, st.plan.polls.length - 1)];
      return jsonResponse({ data: frame });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const otherTagsStarted = new Set();
  let releaseAlpha;
  const twoOthersStarted = new Promise((resolve) => { releaseAlpha = resolve; });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => {
      if (holdAlphaUntilOthers) {
        const tag = promptTagFromBody(args.body);
        if (tag === 'alpha') {
          return twoOthersStarted.then(() => serveChat({ ...args, pollMs: 5, timeoutMs: 5000 }));
        }
        otherTagsStarted.add(tag);
        if (otherTagsStarted.size >= 2) releaseAlpha();
      }
      return serveChat({ ...args, pollMs: 5, timeoutMs: 5000 });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());

  const results = await Promise.all(
    requestOrder.map((tag) =>
      request(proxy.port, {
        body: {
          model: 'claude-code/opencode/iceman-free',
          stream: true,
          max_tokens: 64,
          messages: [{ role: 'user', content: tag }],
        },
      }).then((res) => ({ tag, res })),
    ),
  );
  for (const { tag, res } of results) {
    assert.equal(res.status, 200, res.raw);
    const text = parseSseEvents(res.raw)
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    assert.match(text, new RegExp(`^${tag} part one\\. ${tag} part two\\.$`));
    for (const other of SIMULTANEOUS_TAGS.filter((x) => x !== tag)) {
      assert.ok(!text.includes(other), `${tag} response must not contain ${other} output`);
    }
  }
}

test('three simultaneous serve-lane streams stay isolated (no cross-tab blocking or bleed)', async (t) => {
  await runSimultaneousTagSimulation(t);
});

test('three simultaneous serve-lane streams stay isolated when request and session order differ', async (t) => {
  await runSimultaneousTagSimulation(t, { holdAlphaUntilOthers: true });
  await runSimultaneousTagSimulation(t, {
    requestOrder: [...SIMULTANEOUS_TAGS].reverse(),
    holdAlphaUntilOthers: true,
  });
});

// ---------------------------------------------------------------------------
// 3. Post-compaction short user reply ("2") beside mid-conversation system notes
// ---------------------------------------------------------------------------

const COMPACTION_TURN = [
  { role: 'user', content: [{ type: 'text', text: '<system-reminder>git status after compaction</system-reminder>' }] },
  { role: 'system', content: "Today's date is 2026-12-20." },
  { role: 'assistant', content: 'I don\'t have a live request in this turn.' },
  { role: 'user', content: '2' },
  {
    role: 'system',
    content: [{ type: 'text', text: 'The following skills were invoked EARLIER in this session (before the conversation was compacted), not on the current turn.' }],
  },
];

test('mid-conversation system notes fold into the user turn and the user reply stays last (OpenAI)', () => {
  const openai = anthropicToOpenai({ model: 'claude-code/x/m', messages: COMPACTION_TURN }, { model: 'm' });
  const last = openai.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.ok(typeof last.content === 'string' ? last.content.endsWith('2') : JSON.stringify(last.content).endsWith('"2"'));
  assert.ok(JSON.stringify(openai.messages).includes('skills were invoked EARLIER'));
  // No system message lands after the user reply.
  const lastSystem = openai.messages.map((m) => m.role).lastIndexOf('system');
  assert.ok(lastSystem < openai.messages.length - 1 - (openai.messages.length - 1 - openai.messages.map((m) => m.role).lastIndexOf('user')));
  const trailing = openai.messages.slice(openai.messages.map((m) => m.role).lastIndexOf('user'));
  assert.ok(trailing.every((m) => m.role === 'user'));
});

test('a leading system message stays a system message (identity sanitising preserved)', () => {
  const openai = anthropicToOpenai(
    {
      model: 'claude-code/nvidia/glm-5.3',
      system: 'You are Claude Code.',
      messages: [
        { role: 'system', content: 'You are powered by the model named Old Model. The exact model ID is old-model.' },
        { role: 'user', content: 'hello' },
      ],
    },
    { model: 'glm-5.3' },
  );
  assert.ok(!JSON.stringify(openai).includes('old-model'));
  assert.ok(openai.messages.some((m) => m.role === 'system'));
  assert.equal(openai.messages.find((m) => m.role === 'user').content, 'hello');
  assert.equal(foldInlineSystemMessages(COMPACTION_TURN).at(-1).role, 'user');
});

test('serve-lane prompt keeps the user reply last and labels folded notes as system-reminder', () => {
  const prompt = anthropicPromptText({ model: 'claude-code/x/m', messages: COMPACTION_TURN });
  assert.match(prompt, /skills were invoked EARLIER in this session/i);
  const lastBlock = prompt.split('\n').slice(-1)[0];
  assert.equal(lastBlock.trim(), '2');
  assert.ok(!/User:\n2[\s\S]*User:\nThe following skills were invoked/.test(prompt));
});

// ---------------------------------------------------------------------------
// 4. Native relay header pass-through (feature pass-through)
// ---------------------------------------------------------------------------

test('native relay forwards anthropic-* / x-claude-code-* headers and keeps auth headers ours', async (t) => {
  const seen = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_n","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      );
    });
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'real-token',
    model: 'claude-sonnet-5',
    haikuModel: 'claude-sonnet-5',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  const safeguards = { refused_calls: [], skipped_calls: [], classifier_facts: [] };
  const res = await request(proxy.port, {
    body: {
      model: 'claude-sonnet-5',
      max_tokens: 16,
      stream: true,
      safeguards,
      messages: [{ role: 'user', content: 'hi' }],
    },
    headers: {
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'dangerous-tool-use-2026-09-03,evaluate-safeguards-2026-11-21',
      'x-claude-code-compaction': 'auto',
      authorization: 'Bearer client-junk',
      'x-api-key': 'client-junk',
      cookie: 'session=secret',
    },
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(seen.length, 1);
  const sent = seen[0];
  assert.equal(sent.headers['anthropic-beta'], 'dangerous-tool-use-2026-09-03,evaluate-safeguards-2026-11-21');
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers['x-claude-code-compaction'], 'auto');
  assert.equal(sent.headers.authorization, 'Bearer real-token');
  assert.equal(sent.headers.cookie, undefined);
  assert.deepEqual(sent.body.safeguards, safeguards);
});

// ---------------------------------------------------------------------------
// 5. Context-window metadata: cross-provider fallback + diagnostic note
// ---------------------------------------------------------------------------

test('modelContextLimit falls back to the same model id under another provider', () => {
  const models = [
    { id: 'opencode/deepseek-v4.1-flash', provider: 'opencode', modelId: 'deepseek-v4.1-flash', context: 1000000 },
    { id: 'console-freepi/deepseek-v4.1-flash', provider: 'console-freepi', modelId: 'deepseek-v4.1-flash' },
    { id: 'opencode/unknown-model', provider: 'opencode', modelId: 'unknown-model' },
  ];
  assert.equal(modelContextLimit(models, 'opencode', 'deepseek-v4.1-flash'), 1000000);
  assert.equal(modelContextLimit(models, 'console-freepi', 'deepseek-v4.1-flash'), 1000000);
  assert.equal(modelContextLimit(models, 'opencode', 'unknown-model'), null);
  assert.equal(modelContextLimit(models, 'nvidia', 'poolside/laguna-xs-2.1'), null);
});

test('missingContextWindowNote names the model and the override variable only when metadata is absent', () => {
  assert.equal(missingContextWindowNote('claude-code/nvidia/m', 16384), null);
  assert.equal(missingContextWindowNote('claude-code/nvidia/m', 1000000), null);
  const note = missingContextWindowNote('claude-code/opencode/subq-savant-1.4-free', null);
  assert.match(note, /claude-code\/opencode\/subq-savant-1\.4-free/);
  assert.match(note, /CLAUDE_CODE_MAX_CONTEXT_TOKENS/);
  assert.match(missingContextWindowNote('claude-code/x/m', 0), /claude-code\/x\/m/);
});

// ---------------------------------------------------------------------------
// 6. Follow-up: thinking/tool progress, live tool_use, running output_tokens
// ---------------------------------------------------------------------------

/** Raw streaming request helper: invokes onData(chunk) as SSE bytes arrive. */
function streamRequest(port, body, onData) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => {
          chunks.push(c);
          try {
            onData?.(c.toString('utf8'));
          } catch {
            /* observer must never break the test request */
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, raw, events: parseSseEvents(raw) });
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const sseText = (text) => [
  { type: 'assistant', id: 'msg_a', time: { created: 1 }, content: [{ type: 'text', text }] },
];
const sseParts = (parts, { idle = false, completed = false } = {}) => {
  const items = [
    { type: 'assistant', id: 'msg_a', time: { created: 1, ...(completed ? { completed: 2 } : {}) }, content: parts },
  ];
  if (idle) items.push({ type: 'idle', outcome: 'idle' });
  return items;
};

test('serveChat forwards reasoning and internal tool parts via onProgress before any text', async () => {
  const polls = [
    sseParts([
      { type: 'reasoning', text: 'Let me think about this. ' },
      { id: 'tool_1', type: 'tool', tool: 'glob', state: { status: 'running' } },
    ]),
    sseParts([
      { type: 'reasoning', text: 'Let me think about this. More detail.' },
      { id: 'tool_1', type: 'tool', tool: 'glob', state: { status: 'completed' } },
      { type: 'text', text: 'Here is the answer.' },
    ]),
    sseParts(
      [
        { type: 'reasoning', text: 'Let me think about this. More detail.' },
        { id: 'tool_1', type: 'tool', tool: 'glob', state: { status: 'completed' } },
        { type: 'text', text: 'Here is the answer.' },
      ],
      { idle: true, completed: true },
    ),
  ];
  let pollsMade = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_progress' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonResponse({ data: {} });
    if (u.pathname.endsWith('/permission')) return jsonResponse({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      const frame = polls[Math.min(pollsMade, polls.length - 1)];
      pollsMade += 1;
      return jsonResponse({ data: frame });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const events = [];
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'iceman-free',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
    onProgress: (event) => events.push(event),
  });
  assert.equal(answer.text, 'Here is the answer.');
  const firstText = events.findIndex((e) => e.type === 'text');
  const thinkingIdx = events.findIndex((e) => e.type === 'thinking');
  const toolIdx = events.findIndex((e) => e.type === 'tool');
  assert.ok(thinkingIdx >= 0, 'reasoning parts are forwarded as thinking progress');
  assert.ok(toolIdx >= 0, 'internal tool parts are forwarded as tool progress');
  assert.ok(thinkingIdx < firstText, 'thinking arrives before the visible text');
  assert.equal(events[thinkingIdx].delta, 'Let me think about this. ');
  assert.equal(events.filter((e) => e.type === 'tool' && e.state === 'running').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool' && e.state === 'completed').length, 1, 'tool state change emits once');
  assert.equal(events.filter((e) => e.type === 'tool').length, 2, 'unchanged tool state is not repeated across polls');
});

test('serveChat re-sends a text delta whose onProgress callback threw', async () => {
  const polls = [
    sseParts([{ type: 'text', text: 'Here is' }]),
    sseParts([{ type: 'text', text: 'Here is the answer.' }], { idle: true, completed: true }),
  ];
  let pollsMade = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_throw' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonResponse({ data: {} });
    if (u.pathname.endsWith('/permission')) return jsonResponse({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      const frame = polls[Math.min(pollsMade, polls.length - 1)];
      pollsMade += 1;
      return jsonResponse({ data: frame });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const delivered = [];
  const forwarded = [];
  let failNext = true;
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'iceman-free',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
    onProgress: (event) => {
      if (event.type !== 'text') return;
      if (failNext) {
        failNext = false;
        throw new Error('consumer went away');
      }
      delivered.push(event.delta);
    },
    onText: (delta) => forwarded.push(delta),
  });
  assert.equal(answer.text, 'Here is the answer.');
  assert.equal(
    delivered.join(''),
    'Here is the answer.',
    'a throwing progress callback must not drop text deltas',
  );
  assert.equal(
    forwarded.join(''),
    'Here is the answer.',
    'a retried onProgress delta must not be replayed to onText',
  );
});

test('serve lane emits message_start + thinking_delta before visible text arrives', async (t) => {
  const sessions = [
    [
      'ses_1',
      {
        polls: [
          sseParts([{ type: 'reasoning', text: 'Considering the architecture. ' }]),
          sseParts([{ type: 'reasoning', text: 'Considering the architecture. Done thinking.' }]),
          sseParts(
            [
              { type: 'reasoning', text: 'Considering the architecture. Done thinking.' },
              { type: 'text', text: 'Answer body.' },
            ],
            { idle: true, completed: true },
          ),
        ],
      },
    ],
  ];
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'subq-savant-1.4-free' },
    models: [{ id: 'opencode/subq-savant-1.4-free', provider: 'opencode', modelId: 'subq-savant-1.4-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 5000 }),
    fetchImpl: makeServeFetch({ sessions }),
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'claude-code/opencode/subq-savant-1.4-free', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200, res.raw);
  const events = parseSseEvents(res.raw);
  const thinkingStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'thinking');
  assert.ok(thinkingStart, 'a thinking block is opened for reasoning-only progress');
  const thinkingText = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'thinking_delta')
    .map((e) => e.data.delta.thinking)
    .join('');
  assert.match(thinkingText, /Considering the architecture\./);
  const textStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'text');
  assert.ok(thinkingStart.data.index < textStart.data.index, 'thinking block precedes the text block');
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Answer body.');
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('serve lane emits a completed <openbridge_tool_call> as tool_use immediately, without finishing the run', async (t) => {
  const tag = '<openbridge_tool_call>{"name":"Read","input":{"file_path":"package.json"}}</openbridge_tool_call>';
  let releaseIdle;
  const idleGate = new Promise((resolve) => { releaseIdle = resolve; });
  let poll = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_1' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonResponse({ data: {} });
    if (u.pathname.endsWith('/permission')) return jsonResponse({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      poll += 1;
      if (poll === 1) return jsonResponse({ data: sseParts([{ type: 'text', text: 'Reading the file. ' }]) });
      if (poll === 2) return jsonResponse({ data: sseParts([{ type: 'text', text: `Reading the file. ${tag}` }]) });
      await Promise.race([idleGate, new Promise((r) => setTimeout(r, 4000))]);
      return jsonResponse({ data: sseParts([{ type: 'text', text: `Reading the file. ${tag}` }], { idle: true, completed: true }) });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 8000 }),
    fetchImpl,
  });
  t.after(() => proxy.close());

  let sawToolUse = false;
  const res = await streamRequest(
    proxy.port,
    {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 64,
      tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'read package.json' }],
    },
    (chunk) => {
      if (!sawToolUse && chunk.includes('"tool_use"')) {
        sawToolUse = true;
        releaseIdle();
      }
    },
  );
  assert.equal(res.status, 200, res.raw);
  assert.ok(sawToolUse, 'the tool_use block arrived before the serve run reached idle');
  const events = res.events;
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.equal(toolStarts.length, 1, 'the tool call is emitted exactly once (no duplicate at finish)');
  assert.equal(toolStarts[0].data.content_block.name, 'Read');
  const argDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json);
  assert.deepEqual(argDeltas.map((s) => JSON.parse(s)), [{ file_path: 'package.json' }]);
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Reading the file. ');
  assert.ok(!text.includes('openbridge_tool_call'));
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('serve lane reports invalid live tool arguments and cleans up without waiting for idle', async (t) => {
  let polls = 0;
  let deleted = false;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    if (path === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_1' } });
    if (method === 'DELETE') { deleted = true; return jsonResponse({}); }
    if (path.endsWith('/message')) {
      polls += 1;
      return jsonResponse({ data: sseParts([{ type: 'text', text: 'Reading. <openbridge_tool_call>{"name":"Read","input":[]}</openbridge_tool_call>' }]) });
    }
    return jsonResponse({ data: path.endsWith('/permission') ? [] : {} });
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 3000 }), fetchImpl,
  });
  t.after(() => proxy.close());
  const res = await streamRequest(proxy.port, {
    model: 'claude-code/opencode/iceman-free', stream: true, max_tokens: 64,
    tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'read' }],
  });
  assert.equal(polls, 1);
  assert.equal(deleted, true);
  assert.ok(res.events.some((event) => event.event === 'error'));
  assert.equal(res.events.some((event) => event.data?.content_block?.type === 'tool_use'), false);
});

test('serve lane emits running output_tokens progress updates on a long turn', async (t) => {
  let polls = 0;
  let sawProgress = false;
  let received = '';
  let releaseIdle;
  const idleGate = new Promise((resolve) => { releaseIdle = resolve; });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_1' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonResponse({ data: {} });
    if (u.pathname.endsWith('/permission')) return jsonResponse({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      if (polls === 1) return jsonResponse({ data: sseParts([{ type: 'text', text: 'Streaming some answer text. ' }]) });
      await Promise.race([idleGate, new Promise((r) => setTimeout(r, 4000))]);
      return jsonResponse({
        data: sseParts([{ type: 'text', text: 'Streaming some answer text. And more of it.' }], { idle: true, completed: true }),
      });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, pollMs: 5, timeoutMs: 8000 }),
    fetchImpl,
    serveProgressUsageMs: 15,
  });
  t.after(() => proxy.close());

  const res = await streamRequest(
    proxy.port,
    {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    },
    (chunk) => {
      received += chunk;
      const updates = parseSseEvents(received).filter((e) => e.event === 'message_delta');
      if (!sawProgress && updates.some((e) => e.data.delta?.stop_reason === null && e.data.usage?.output_tokens > 0)) {
        sawProgress = true;
        releaseIdle();
      }
    },
  );
  assert.equal(res.status, 200, res.raw);
  assert.ok(sawProgress, 'a mid-stream message_delta with running usage arrives before finish');
  const messageDeltas = res.events.filter((e) => e.event === 'message_delta');
  // A client keeps consuming text until it sees a stop reason, even after a usage update.
  let text = '';
  for (const { event, data } of res.events) {
    if (event === 'message_delta' && data.delta.stop_reason != null) break;
    if (data.delta?.type === 'text_delta') text += data.delta.text;
  }
  assert.equal(text, 'Streaming some answer text. And more of it.');
  assert.equal(messageDeltas.filter((e) => e.data.delta.stop_reason != null).length, 1);
  const progress = messageDeltas.filter((e) => e.data.delta?.stop_reason === null);
  assert.ok(progress.length >= 1, 'progress message_delta events carry a running token estimate');
  assert.ok(progress.every((e) => e.data.usage.output_tokens > 0), 'running output_tokens is non-zero');
  const final = messageDeltas.at(-1);
  assert.equal(final.data.delta.stop_reason, 'end_turn');
  assert.ok(final.data.usage.output_tokens >= progress.at(-1).data.usage.output_tokens);
  assert.equal(res.events.at(-1).event, 'message_stop');
});

test('direct OpenAI streaming emits complete tool_use blocks live before finish with no index collision or DSML leak', async (t) => {
  let releaseFinish;
  const finishGate = new Promise((resolve) => { releaseFinish = resolve; });
  const upstream = await startServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ id: 'cc1', choices: [{ index: 0, delta: { content: 'Checking. ' }, finish_reason: null }] });
      send({ id: 'cc1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, finish_reason: null }] });
      send({ id: 'cc1', choices: [{ index: 0, delta: { content: `between ${DSML_CLOSE} text` }, finish_reason: null }] });
      send({ id: 'cc1', choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'search_web', arguments: '{"q":"bridge"}' } }] }, finish_reason: null }] });
      await Promise.race([finishGate, new Promise((r) => setTimeout(r, 4000))]);
      send({ id: 'cc1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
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

  let sawBothTools = false;
  let seen = '';
  const res = await streamRequest(
    proxy.port,
    { model: 'claude-code/zen-main', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    (chunk) => {
      seen += chunk;
      if (!sawBothTools && (seen.match(/"type":"tool_use"/g) || []).length >= 2) {
        sawBothTools = true;
        releaseFinish();
      }
    },
  );
  assert.equal(res.status, 200, res.raw);
  assert.ok(sawBothTools, 'both tool_use blocks arrive before the upstream sends finish_reason');
  const events = res.events;
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.deepEqual(toolStarts.map((e) => [e.data.content_block.name, e.data.content_block.id]), [
    ['get_weather', 'call_a'],
    ['search_web', 'call_b'],
  ]);
  const starts = events.filter((e) => e.event === 'content_block_start').map((e) => e.data.index);
  assert.deepEqual(starts, [0, 1, 2, 3], 'block indexes are unique and ordered without collisions');
  const text = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Checking. between  text');
  assert.ok(!text.includes('DSML'));
  const argDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => JSON.parse(e.data.delta.partial_json));
  assert.deepEqual(argDeltas, [{ city: 'Paris' }, { q: 'bridge' }]);
  assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
});

const THREE_MODEL_IDS = ['iceman-free', 'subq-savant-1.4-free', 'deepseek-v4.1-flash'];
const THREE_MODEL_PLANS = {
  'iceman-free': { chunks: ['Iceman narration one. ', 'Iceman narration two. ', '<openbridge_tool_call>{"name":"Bash","input":{"command":"ls"}}</openbridge_tool_call>'] },
  'subq-savant-1.4-free': { chunks: ['Savant narration one. ', 'Savant narration two. ', 'Savant final answer.'] },
  'deepseek-v4.1-flash': { chunks: ['DeepSeek start. ', `DeepSeek ${DSML_CLOSE} continues. `, 'DeepSeek final answer.'] },
};

async function runThreeModelSimulation(t, { requestOrder = THREE_MODEL_IDS, holdIcemanUntilOthers = false } = {}) {
  let seq = 0;
  const state = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') {
      seq += 1;
      const id = `ses_${seq}`;
      state.set(id, { polls: 0, plan: null });
      return jsonResponse({ data: { id } });
    }
    const m = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!m || !state.has(m[1])) return jsonResponse({}, 404);
    const st = state.get(m[1]);
    const rest = m[2] || '';
    if (rest === '/model' && method === 'POST') {
      let payload = {};
      try { payload = JSON.parse(init.body || '{}'); } catch { /* malformed body */ }
      const modelId = payload?.model?.id;
      const plan = THREE_MODEL_PLANS[modelId];
      if (!plan) return jsonResponse({ error: `no fake plan for model ${String(modelId)}` }, 400);
      st.plan = plan;
      return jsonResponse({ data: {} });
    }
    if (rest === '/prompt' && method === 'POST') return jsonResponse({ data: {} });
    if (rest === '/permission') return jsonResponse({ data: [] });
    if (rest === '/message' && method === 'GET') {
      if (!st.plan) return jsonResponse({ error: 'fake session has no assigned plan' }, 500);
      st.polls += 1;
      const step = Math.min(st.polls, st.plan.chunks.length);
      const text = st.plan.chunks.slice(0, step).join('');
      const done = st.polls >= st.plan.chunks.length;
      await new Promise((r) => setTimeout(r, 15));
      return jsonResponse({ data: sseParts([{ type: 'text', text }], { idle: done, completed: done }) });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const otherModelsStarted = new Set();
  let releaseIceman;
  const twoOthersStarted = new Promise((resolve) => { releaseIceman = resolve; });
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: THREE_MODEL_IDS.map((id) => ({ id: `opencode/${id}`, provider: 'opencode', modelId: id, free: true })),
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => {
      if (holdIcemanUntilOthers) {
        if (args.modelId === 'iceman-free') {
          return twoOthersStarted.then(() => serveChat({ ...args, pollMs: 5, timeoutMs: 8000 }));
        }
        otherModelsStarted.add(args.modelId);
        if (otherModelsStarted.size >= 2) releaseIceman();
      }
      return serveChat({ ...args, pollMs: 5, timeoutMs: 8000 });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());

  const tools = [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
  const responses = await Promise.all(
    requestOrder.map((model) =>
      request(proxy.port, {
        body: {
          model: `claude-code/opencode/${model}`,
          stream: true,
          max_tokens: 64,
          tools,
          messages: [{ role: 'user', content: `run a security audit with ${model}` }],
        },
      }).then((res) => ({ model, res })),
    ),
  );
  const summaries = {};
  for (const { model, res } of responses) {
    assert.equal(res.status, 200, `${model}: ${res.raw}`);
    const events = parseSseEvents(res.raw);
    const text = events
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
    const md = events.find((e) => e.event === 'message_delta');
    summaries[model] = { text, tools: toolStarts.map((e) => e.data.content_block.name), stop: md.data.delta.stop_reason, out: md.data.usage.output_tokens };
    assert.ok(md.data.usage.output_tokens > 0, `${model}: output tokens present`);
    assert.ok(!text.includes('DSML') && !text.includes('openbridge_tool_call'), `${model}: no markup leak`);
  }
  return summaries;
}

function assertThreeModelIsolation(summaries) {
  assert.match(summaries['iceman-free'].text, /Iceman narration one\. Iceman narration two\./);
  assert.ok(!summaries['iceman-free'].text.includes('Savant'));
  assert.equal(summaries['iceman-free'].tools[0], 'Bash');
  assert.equal(summaries['iceman-free'].stop, 'tool_use');
  assert.match(summaries['subq-savant-1.4-free'].text, /Savant final answer\./);
  assert.equal(summaries['subq-savant-1.4-free'].tools.length, 0);
  assert.equal(summaries['subq-savant-1.4-free'].stop, 'end_turn');
  assert.match(summaries['deepseek-v4.1-flash'].text, /DeepSeek start\. DeepSeek  continues\. DeepSeek final answer\./);
  assert.ok(!summaries['deepseek-v4.1-flash'].text.includes('Savant'));
  assert.ok(!summaries['deepseek-v4.1-flash'].text.includes('Iceman'));
}

test('concurrent 3-model simulation: live deltas, tool_use and isolated output for iceman/savant/deepseek', async (t) => {
  assertThreeModelIsolation(await runThreeModelSimulation(t));
});

test('concurrent 3-model simulation stays isolated when request and session order differ', async (t) => {
  assertThreeModelIsolation(await runThreeModelSimulation(t, { holdIcemanUntilOthers: true }));
  assertThreeModelIsolation(await runThreeModelSimulation(t, {
    requestOrder: [...THREE_MODEL_IDS].reverse(),
    holdIcemanUntilOthers: true,
  }));
});

// ---------------------------------------------------------------------------
// 7. Structured serve tool bridge (OpenCode MCP) + auto-mode pass-through
// ---------------------------------------------------------------------------

/** Minimal Streamable HTTP MCP client step: POST one JSON-RPC message. */
function mcpPost(url, message, { signal } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(message),
    ...(signal ? { signal } : {}),
  });
}

test('serve bridge config publishes declared tools and keeps the user config intact', () => {
  const tools = serveBridgeTools([
    { name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'Bash', description: 'duplicate is ignored', input_schema: {} },
    { name: 'mcp__srv__tool', description: 'namespaced tool', input_schema: { type: 'object' } },
    { description: 'missing name' },
  ]);
  assert.deepEqual(tools.map((t) => t.name), ['Bash', 'mcp__srv__tool']);
  assert.equal(tools[0].inputSchema.properties.command.type, 'string');

  const config = serveBridgeOpencodeConfig('http://127.0.0.1:9/mcp');
  const server = config.mcp.servers.openbridge;
  assert.equal(server.type, 'remote');
  assert.equal(server.url, 'http://127.0.0.1:9/mcp');
  assert.equal(server.oauth, false);
  assert.equal(server.protocol, 'legacy');
  const agent = config.agents.openbridge;
  assert.equal(agent.mode, 'primary');
  assert.equal(agent.hidden, true);
  assert.deepEqual(agent.permissions, OPENCODE_BUILTIN_TOOL_PERMISSIONS);
  for (const action of ['shell', 'read', 'edit', 'webfetch', 'websearch']) {
    assert.ok(agent.permissions.some((entry) => entry.action === action && entry.effect === 'ask'), `${action} asks instead of being omitted`);
  }
  assert.ok(agent.permissions.some((entry) => entry.action === 'question' && entry.effect === 'deny'));
  assert.ok(agent.permissions.some((entry) => entry.action === 'openbridge_*' && entry.effect === 'allow'));

  const merged = mergeServeBridgeConfigContent(
    JSON.stringify({ providers: { opencode: { settings: { baseURL: 'http://127.0.0.1:1/v1' } } }, mcp: { servers: { other: { type: 'remote', url: 'x' } } } }),
    'http://127.0.0.1:9/mcp',
  );
  assert.equal(merged.ok, true);
  const parsed = JSON.parse(merged.content);
  assert.equal(parsed.providers.opencode.settings.baseURL, 'http://127.0.0.1:1/v1');
  assert.ok(parsed.mcp.servers.other, 'existing MCP servers are preserved');
  assert.ok(parsed.mcp.servers.openbridge, 'bridge MCP server is added');
  assert.ok(parsed.agents.openbridge, 'bridge agent is added');

  assert.equal(mergeServeBridgeConfigContent('', 'http://x/mcp').ok, true);
  assert.equal(mergeServeBridgeConfigContent('{not json', 'http://x/mcp').ok, false);
  assert.equal(mergeServeBridgeConfigContent('[1,2]', 'http://x/mcp').ok, false);
});

test('serve tool bridge speaks MCP: initialize, tools/list and gated tools/call held until detach', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());

  const init = await mcpPost(url, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const initJson = await init.json();
  assert.equal(initJson.result.protocolVersion, '2025-11-25');
  assert.ok(initJson.result.capabilities.tools);
  const notif = await mcpPost(url, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202);
  const emptyList = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual((await emptyList.json()).result.tools, []);

  const calls = [];
  const detach = bridge.registerSession('ses_a', {
    tools: [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
    onToolCall: (call) => calls.push(call),
  });

  const list = await mcpPost(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listed = (await list.json()).result.tools;
  assert.deepEqual(listed.map((x) => x.name), ['Bash']);
  assert.equal(listed[0].inputSchema.properties.command.type, 'string');

  // A tool call for this session is held open and handed to the turn handler.
  let heldResolved = false;
  const held = mcpPost(url, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'Bash', arguments: { command: 'ls -la' }, _meta: { 'ai.opencode/sessionID': 'ses_a' } },
  }).then(async (r) => {
    heldResolved = true;
    return r.json();
  });
  for (let i = 0; i < 50 && !calls.length; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Bash');
  assert.deepEqual(calls[0].input, { command: 'ls -la' });
  assert.match(calls[0].id, /^toolu_/);
  assert.equal(heldResolved, false, 'the MCP call is not answered while Claude Code owns execution');
  detach();
  const heldJson = await held;
  assert.equal(heldJson.result.isError, true);
  assert.equal(calls.length, 1, 'detach does not re-fire the handler');

  // Calls for an unknown session or undeclared tool are refused immediately.
  const orphan = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_missing' } },
  });
  assert.equal((await orphan.json()).result.isError, true);
  const detachB = bridge.registerSession('ses_b', { tools: [{ name: 'Read', input_schema: { type: 'object' } }], onToolCall: () => {} });
  const undeclared = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_b' } },
  });
  const undeclaredJson = await undeclared.json();
  assert.equal(undeclaredJson.result.isError, true);
  assert.match(undeclaredJson.result.content[0].text, /not available in this session/);
  detachB();
});

test('serve tool bridge rejects batch tools/call without handing it off', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  const detach = bridge.registerSession('ses_batch', {
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
    onToolCall: (call) => calls.push(call),
  });

  const response = mcpPost(url, [
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'Bash', arguments: { command: 'batch' }, _meta: { 'ai.opencode/sessionID': 'ses_batch' } },
    },
  ]);
  const json = await (await response).json();
  assert.equal(json.id, null);
  assert.equal(json.error.code, -32600);
  assert.deepEqual(calls, []);
  detach();
});

test('serve tool bridge scopes tools/list to the requesting session', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const detachA = bridge.registerSession('ses_a', {
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
  });
  const detachB = bridge.registerSession('ses_b', {
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
  });

  const listA = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: { _meta: { 'ai.opencode/sessionID': 'ses_a' } },
  });
  const listB = await mcpPost(url, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: { _meta: { 'ai.opencode/sessionID': 'ses_b' } },
  });
  assert.deepEqual((await listA.json()).result.tools.map((tool) => tool.name), ['Bash']);
  assert.deepEqual((await listB.json()).result.tools.map((tool) => tool.name), ['Read']);
  const ambiguous = await mcpPost(url, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual((await ambiguous.json()).result.tools, [], 'unscoped listing cannot expose multiple sessions');
  const unknown = await mcpPost(url, {
    jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: { 'ai.opencode/sessionID': 'unknown' } },
  });
  assert.deepEqual((await unknown.json()).result.tools, []);
  detachA();
  detachB();
});

test('serve tool bridge ignores a stale detach after a session id is replaced', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const oldDetach = bridge.registerSession('ses_reused', {
    tools: [{ name: 'Old', input_schema: { type: 'object' } }],
  });
  const calls = [];
  const newDetach = bridge.registerSession('ses_reused', {
    tools: [{ name: 'New', input_schema: { type: 'object' } }],
    onToolCall: (call) => calls.push(call),
  });
  oldDetach();

  const pending = mcpPost(url, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'New', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_reused' } },
  });
  for (let i = 0; i < 50 && !calls.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.length, 1, 'the replacement session remains attached');
  assert.equal(calls[0].name, 'New');
  newDetach();
  assert.equal((await (await pending).json()).result.isError, true);
});

test('serve tool bridge settles duplicate JSON-RPC ids independently on detach', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  const detach = bridge.registerSession('ses_duplicate', {
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
    onToolCall: (call) => calls.push(call),
  });
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = mcpPost(
    url,
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'Bash', arguments: { command: 'first' }, _meta: { 'ai.opencode/sessionID': 'ses_duplicate' } },
    },
    { signal: firstController.signal },
  );
  const second = mcpPost(
    url,
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'Bash', arguments: { command: 'second' }, _meta: { 'ai.opencode/sessionID': 'ses_duplicate' } },
    },
    { signal: secondController.signal },
  );
  const settled = Promise.all([first.then((response) => response.json()), second.then((response) => response.json())]);
  try {
    for (let i = 0; i < 50 && calls.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(calls.length, 2, 'both duplicate calls reached the active session');
    detach();
    const [firstJson, secondJson] = await settled;
    assert.match(firstJson.result.content[0].text, /handed to the Claude Code client/);
    assert.match(secondJson.result.content[0].text, /handed to the Claude Code client/);
    assert.equal(firstJson.id, 9);
    assert.equal(secondJson.id, 9);
    assert.equal(firstJson.result.isError, true);
    assert.equal(secondJson.result.isError, true);
  } finally {
    firstController.abort();
    secondController.abort();
    await settled.catch(() => {});
  }
});

test('serve tool bridge bounds pending calls per session', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  const detach = bridge.registerSession('ses_limit', {
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
    onToolCall: (call) => calls.push(call),
  });
  const pending = [];
  for (let id = 0; id < MAX_PENDING_CALLS; id += 1) {
    pending.push(
      mcpPost(url, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_limit' } },
      }),
    );
  }
  for (let i = 0; i < 400 && calls.length < MAX_PENDING_CALLS; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.length, MAX_PENDING_CALLS);
  const overflow = await mcpPost(url, {
    jsonrpc: '2.0',
    id: MAX_PENDING_CALLS,
    method: 'tools/call',
    params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_limit' } },
  });
  const overflowJson = await overflow.json();
  assert.equal(overflowJson.result.isError, true);
  assert.match(overflowJson.result.content[0].text, /too many pending/);
  detach();
  const settled = await Promise.all(pending.map((request) => request.then((response) => response.json())));
  assert.equal(settled.length, MAX_PENDING_CALLS);
  assert.ok(settled.every((response) => response.result.isError));
});

test('serve tool bridge frees a pending slot when the MCP client disconnects', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  const detach = bridge.registerSession('ses_disconnect', {
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
    onToolCall: (call) => calls.push(call),
  });
  const controllers = [];
  const pending = [];
  for (let id = 0; id < MAX_PENDING_CALLS; id += 1) {
    const controller = new AbortController();
    controllers.push(controller);
    pending.push(mcpPost(url, {
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_disconnect' } },
    }, { signal: controller.signal }).catch((err) => err));
  }
  try {
    for (let i = 0; i < 400 && calls.length < MAX_PENDING_CALLS; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(calls.length, MAX_PENDING_CALLS);
    controllers[0].abort();
    await pending[0];
    for (let i = 0; i < 50; i += 1) {
      const next = mcpPost(url, {
        jsonrpc: '2.0', id: 'new', method: 'tools/call',
        params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_disconnect' } },
      });
      const outcome = await Promise.race([next.then((response) => response.json()), new Promise((resolve) => setTimeout(() => resolve(null), 20))]);
      if (outcome === null) {
        pending.push(next);
        break;
      }
      assert.match(outcome.result.content[0].text, /too many pending/);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(calls.length, MAX_PENDING_CALLS + 1, 'the disconnected call releases capacity');
  } finally {
    detach();
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(pending);
  }
});

test('serveChat ends the run on a bridge tool call, returns tool_use, and cleans up the session', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  t.after(() => bridge.close());
  await bridge.ensureStarted();
  let createdBody = null;
  let deleteCalled = false;
  let approveId = null;
  let mcpResult = null;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const payload = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/api/session' && method === 'POST') {
      createdBody = payload;
      approveId = payload.title;
      return jsonResponse({ data: { id: 'ses_bridge' } });
    }
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt') || u.pathname.endsWith('/permission')) {
      return jsonResponse({ data: u.pathname.endsWith('/permission') ? [] : {} });
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      if (!mcpResult) {
        mcpResult = mcpPost(bridge.url, {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'Bash', arguments: { command: 'ls' }, _meta: { 'ai.opencode/sessionID': 'ses_bridge' } },
        });
      }
      return jsonResponse({ data: [{ type: 'assistant', id: 'msg_1', time: { created: 1 }, content: [{ type: 'text', text: 'Running the command. ' }] }] });
    }
    if (method === 'DELETE') {
      deleteCalled = true;
      return jsonResponse({});
    }
    return jsonResponse({}, 404);
  };
  const started = Date.now();
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'mock-1',
    body: { messages: [{ role: 'user', content: 'ls' }], tools: [{ name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }] },
    fetchImpl,
    pollMs: 10,
    timeoutMs: 4000,
    toolBridge: bridge,
  });
  assert.ok(Date.now() - started < 2000, 'the run ends on the tool call instead of waiting for idle');
  assert.equal(createdBody.agent, 'openbridge', 'the session uses the restricted bridge agent');
  assert.equal(answer.text, 'Running the command.');
  assert.equal(answer.toolCalls?.length, 1);
  assert.equal(answer.toolCalls[0].name, 'Bash');
  assert.deepEqual(answer.toolCalls[0].input, { command: 'ls' });
  assert.equal(deleteCalled, true, 'the serve session is deleted in cleanup');
  const mcpResp = await mcpResult;
  const mcpJson = await mcpResp.json();
  assert.equal(mcpJson.result.isError, true, 'the pending MCP call is settled when the turn ends');
  await bridge.close();
});

test('serveChat falls back to a plain session when the bridge agent is rejected', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 2000 });
  t.after(() => bridge.close());
  await bridge.ensureStarted();
  const sessionBodies = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const payload = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/api/session' && method === 'POST') {
      sessionBodies.push(payload);
      if (payload.agent) return jsonResponse({ _tag: 'InvalidRequestError', message: 'Agent not found: "openbridge"' }, 400);
      return jsonResponse({ data: { id: 'ses_plain' } });
    }
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt') || u.pathname.endsWith('/permission')) {
      return jsonResponse({ data: u.pathname.endsWith('/permission') ? [] : {} });
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const done = polls > 1;
      return jsonResponse({
        data: [
          { type: 'assistant', id: 'msg_1', time: { created: 1, ...(done ? { completed: 2 } : {}) }, content: [{ type: 'text', text: 'Plain answer.' }] },
          ...(done ? [{ type: 'idle', outcome: 'idle' }] : []),
        ],
      });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const logs = [];
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'mock-1',
    body: { messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'Bash', input_schema: { type: 'object' } }] },
    fetchImpl,
    pollMs: 5,
    timeoutMs: 3000,
    log: (line) => logs.push(line),
    toolBridge: bridge,
  });
  assert.equal(sessionBodies.length, 2);
  assert.equal(sessionBodies[0].agent, 'openbridge');
  assert.equal(sessionBodies[1].agent, undefined);
  assert.equal(answer.text, 'Plain answer.');
  assert.equal(answer.toolCalls, undefined);
  assert.ok(logs.some((l) => /rejected the openbridge bridge agent/.test(l)));
  await bridge.close();
});

test('serve lane forwards bridge tool calls as tool_use blocks (including identical repeated calls)', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 5000 });
  await bridge.ensureStarted();
  t.after(() => bridge.close());
  let deleteCount = 0;
  let sessionSeq = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const payload = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/api/session' && method === 'POST') {
      const id = `ses_${(sessionSeq += 1)}`;
      payload.__id = id;
      return jsonResponse({ data: { id } });
    }
    const m = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!m) return jsonResponse({}, 404);
    const sid = m[1];
    const rest = m[2] || '';
    if (rest === '/model' || rest === '/prompt' || rest === '/permission') return jsonResponse({ data: rest === '/permission' ? [] : {} });
    if (rest === '/message' && method === 'GET') {
      if (!fetchImpl.fired?.has(sid)) {
        fetchImpl.fired = fetchImpl.fired || new Set();
        fetchImpl.fired.add(sid);
        // Two identical calls in one step must both surface to Claude Code.
        mcpPost(bridge.url, {
          jsonrpc: '2.0',
          id: `a_${sid}`,
          method: 'tools/call',
          params: { name: 'Bash', arguments: { command: 'ls' }, _meta: { 'ai.opencode/sessionID': sid } },
        });
        mcpPost(bridge.url, {
          jsonrpc: '2.0',
          id: `b_${sid}`,
          method: 'tools/call',
          params: { name: 'Bash', arguments: { command: 'ls' }, _meta: { 'ai.opencode/sessionID': sid } },
        });
      }
      return jsonResponse({ data: [{ type: 'assistant', id: `msg_${sid}`, time: { created: 1 }, content: [{ type: 'text', text: 'Checking the directory. ' }] }] });
    }
    if (method === 'DELETE') {
      deleteCount += 1;
      return jsonResponse({});
    }
    return jsonResponse({}, 404);
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'mock-1' },
    models: [{ id: 'opencode/mock-1', provider: 'opencode', modelId: 'mock-1', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => serveChat({ ...args, toolBridge: bridge, pollMs: 10, timeoutMs: 4000 }),
    fetchImpl,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/mock-1',
      stream: true,
      max_tokens: 64,
      tools: [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'ls twice' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  const events = parseSseEvents(res.raw);
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.equal(toolStarts.length, 2, 'two identical bridged calls are both emitted');
  assert.deepEqual(toolStarts.map((e) => e.data.content_block.name), ['Bash', 'Bash']);
  assert.notEqual(toolStarts[0].data.content_block.id, toolStarts[1].data.content_block.id, 'each call gets a unique id');
  const args = events
    .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map((e) => JSON.parse(e.data.delta.partial_json));
  assert.deepEqual(args, [{ command: 'ls' }, { command: 'ls' }]);
  const md = events.filter((e) => e.event === 'message_delta').at(-1);
  assert.equal(md.data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
  assert.ok(deleteCount >= 1);
});

test('native relay passes safeguard_results back unchanged in the final message_delta', async (t) => {
  const seen = [];
  const upstreamEvents =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_keep_me","name":"Bash","input":{}}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5},"safeguard_results":{"results":[{"tool_use_id":"toolu_keep_me","verdict":"allow"}]}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(upstreamEvents);
    });
  });
  t.after(() => upstream.close());
  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'claude-sonnet-5',
    haikuModel: 'claude-sonnet-5',
    allowNativeAnthropic: true,
  });
  t.after(() => proxy.close());

  const safeguards = { refused_calls: [], skipped_calls: [], classifier_facts: [{ id: 'f1' }] };
  const res = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 16, stream: true, safeguards, messages: [{ role: 'user', content: 'run ls' }] },
    headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'dangerous-tool-use-2026-09-03' },
  });
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(seen[0].safeguards, safeguards);
  // The relay is a byte-for-byte stream: safeguard_results and tool_use ids survive.
  assert.ok(res.raw.includes('"safeguard_results":{"results":[{"tool_use_id":"toolu_keep_me","verdict":"allow"}]}'));
  assert.ok(res.raw.includes('"id":"toolu_keep_me"'));
});

test('a safeguards body field on the OpenAI translation lane is ignored, never rejected', () => {
  const out = anthropicToOpenai(
    {
      model: 'm',
      max_tokens: 16,
      safeguards: { refused_calls: [], skipped_calls: [] },
      messages: [{ role: 'user', content: 'hi' }],
    },
    { model: 'target-model' },
  );
  assert.equal(out.model, 'target-model');
  assert.equal(out.safeguards, undefined);
  assert.deepEqual(out.messages, [{ role: 'user', content: 'hi' }]);
});

test('parseServeToolCalls tolerates case/prefix tool names and salvages common JSON slips', () => {
  const tools = [{ name: 'Bash' }, { name: 'Read' }];
  const text =
    'Checking. <openbridge_tool_call>```json\n{"name":"openbridge_bash","parameters":{"command":"ls -la",}}\n```</openbridge_tool_call> ' +
    '<openbridge_tool_call>{"name":"RUN_SOMETHING","input":{}}</openbridge_tool_call>';
  const parsed = parseServeToolCalls(text, tools);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, 'Bash');
  assert.deepEqual(parsed.toolCalls[0].input, { command: 'ls -la' });
  assert.equal(parsed.text, 'Checking.');
});

test('serveChat rejects invalid tagged arguments and deletes the session before a later successful turn', async () => {
  let sequence = 0;
  const deleted = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    if (path === '/api/session' && method === 'POST') return jsonResponse({ data: { id: `ses_${++sequence}` } });
    if (method === 'DELETE') { deleted.push(path); return jsonResponse({}); }
    if (path.endsWith('/message')) {
      const input = path.includes('ses_1') ? '[]' : '{"command":"ok"}';
      const text = `<openbridge_tool_call>${JSON.stringify({ name: 'Bash', input })}</openbridge_tool_call>`;
      return jsonResponse({ data: [
        { type: 'assistant', id: 'msg', time: { created: 1, completed: 2 }, content: [{ type: 'text', text }] },
        { type: 'idle', outcome: 'succeeded', time: { created: 3 } },
      ] });
    }
    return jsonResponse({ data: path.endsWith('/permission') ? [] : {} });
  };
  const options = {
    server: { url: 'http://serve.test', password: 'pw' }, modelId: 'mock', fetchImpl,
    body: { messages: [{ role: 'user', content: 'run' }], tools: [{ name: 'Bash', input_schema: { type: 'object' } }] },
    pollMs: 5, timeoutMs: 3000,
  };
  await assert.rejects(serveChat(options), /arguments must be a JSON object/i);
  assert.deepEqual(deleted, ['/api/session/ses_1']);
  const answer = await serveChat(options);
  assert.deepEqual(answer.toolCalls[0].input, { command: 'ok' });
  assert.deepEqual(deleted, ['/api/session/ses_1', '/api/session/ses_2']);
});

test('serveChat progress ignores bridge MCP tool parts but keeps real internal tool steps', async () => {
  const polls = [
    [
      {
        type: 'assistant',
        id: 'msg_1',
        time: { created: 1 },
        content: [
          { id: 'p1', type: 'tool', name: 'openbridge_Bash', state: { status: 'running' } },
          { id: 'p2', type: 'tool', tool: 'glob', state: { status: 'running' } },
        ],
      },
    ],
    [
      {
        type: 'assistant',
        id: 'msg_1',
        time: { created: 1, completed: 2 },
        content: [
          { id: 'p1', type: 'tool', name: 'openbridge_Bash', state: { status: 'running' } },
          { id: 'p2', type: 'tool', tool: 'glob', state: { status: 'completed' } },
          { type: 'text', text: 'Done.' },
        ],
      },
      { type: 'idle', outcome: 'idle' },
    ],
  ];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_x' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt') || u.pathname.endsWith('/permission')) {
      return jsonResponse({ data: u.pathname.endsWith('/permission') ? [] : {} });
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      const frame = polls[Math.min(n, polls.length - 1)];
      n += 1;
      return jsonResponse({ data: frame });
    }
    return jsonResponse({});
  };
  const events = [];
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'mock-1',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    fetchImpl,
    pollMs: 5,
    timeoutMs: 3000,
    onProgress: (e) => events.push(e),
  });
  assert.equal(answer.text, 'Done.');
  const toolEvents = events.filter((e) => e.type === 'tool');
  assert.deepEqual(toolEvents.map((e) => `${e.name}:${e.state}`), ['glob:running', 'glob:completed']);
});

test('serveChat bridge mode rejects internal OpenCode tool permissions and keeps the run going', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 2000 });
  t.after(() => bridge.close());
  await bridge.ensureStarted();
  let polls = 0;
  let permissionCalls = 0;
  const replies = [];
  const logs = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const payload = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/api/session' && method === 'POST') return jsonResponse({ data: { id: 'ses_perm' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonResponse({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') {
      permissionCalls += 1;
      return jsonResponse({ data: permissionCalls === 1 ? [{ id: 'perm_1', action: 'shell', resources: ['ls -la'] }] : [] });
    }
    if (u.pathname.endsWith('/permission/perm_1/reply') && method === 'POST') {
      replies.push(payload);
      return jsonResponse({});
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const done = polls > 1;
      return jsonResponse({
        data: [
          { type: 'assistant', id: 'msg_1', time: { created: 1, ...(done ? { completed: 2 } : {}) }, content: [{ type: 'text', text: done ? 'Done via bridge.' : 'Thinking.' }] },
          ...(done ? [{ type: 'idle', outcome: 'idle' }] : []),
        ],
      });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'mock-1',
    body: { messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'Bash', input_schema: { type: 'object' } }] },
    fetchImpl,
    pollMs: 5,
    timeoutMs: 3000,
    log: (line) => logs.push(line),
    toolBridge: bridge,
  });
  assert.equal(answer.text, 'Done via bridge.');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].decision, 'reject');
  assert.match(replies[0].message, /disabled in this headless OpenBridge session/);
  assert.ok(logs.some((l) => /rejected internal OpenCode tool request/.test(l)));
});

test('free OpenCode models skip the native tool bridge and use the prompt tool channel', async (t) => {
  const seenArgs = [];
  let sessionCreateBody = null;
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') {
      sessionCreateBody = JSON.parse(init.body || '{}');
      return jsonResponse({ data: { id: 'ses_free' } });
    }
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt') || u.pathname.endsWith('/permission')) {
      return jsonResponse({ data: u.pathname.endsWith('/permission') ? [] : {} });
    }
    if (u.pathname.endsWith('/message') && method === 'GET') {
      polls += 1;
      const done = polls > 1;
      const text = 'Let me check. <openbridge_tool_call>{"name":"Bash","input":{"command":"ls"}}</openbridge_tool_call>';
      return jsonResponse({
        data: [
          { type: 'assistant', id: 'msg_free', time: { created: 1, ...(done ? { completed: 2 } : {}) }, content: [{ type: 'text', text: done ? text : 'Let me check. ' }] },
          ...(done ? [{ type: 'idle', outcome: 'idle' }] : []),
        ],
      });
    }
    if (method === 'DELETE') return jsonResponse({});
    return jsonResponse({}, 404);
  };
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: (args) => {
      seenArgs.push(args);
      return serveChat({ ...args, pollMs: 5, timeoutMs: 4000 });
    },
    fetchImpl,
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 64,
      tools: [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'ls' }],
    },
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(seenArgs.length, 1);
  assert.equal(seenArgs[0].toolBridge, undefined, 'no native bridge for OpenCode free-tier models');
  assert.equal(sessionCreateBody.agent, undefined, 'plain OpenCode session is used');
  const events = parseSseEvents(res.raw);
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
  assert.equal(toolStarts.length, 1);
  assert.equal(toolStarts[0].data.content_block.name, 'Bash');
  assert.equal(events.filter((e) => e.event === 'message_delta').at(-1).data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).event, 'message_stop');
});

test('non-free OpenCode models receive the native tool bridge', async (t) => {
  let gotBridge = null;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'mock-1' },
    models: [{ id: 'opencode/mock-1', provider: 'opencode', modelId: 'mock-1' }],
    startOpencodeServerImpl: async () => ({ url: 'http://serve.test', password: 'pw', exited: false, close() {} }),
    chatImpl: (args) => {
      gotBridge = args.toolBridge || gotBridge;
      throw new Error('stop here');
    },
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: {
      model: 'claude-code/opencode/mock-1',
      stream: true,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.ok(res.status >= 400);
  assert.ok(gotBridge && typeof gotBridge.ensureStarted === 'function', 'the proxy tool bridge is passed to serveChat');
});

// ---------------------------------------------------------------------------
// 8. Issue #213: Auto Mode safety-check detection, once-per-launch warning,
//    launch/doctor visibility
// ---------------------------------------------------------------------------

test('detectAutoModeRequest recognizes safeguards body and auto-mode anthropic-beta headers', () => {
  assert.deepEqual(detectAutoModeRequest({ headers: {} }, { messages: [] }), {
    requested: false,
    hasBodySafeguards: false,
    hasBetaFlag: false,
  });
  assert.deepEqual(detectAutoModeRequest({ headers: {} }, { safeguards: { tool_use_id: 'tu_1' } }), {
    requested: true,
    hasBodySafeguards: true,
    hasBetaFlag: false,
  });
  assert.deepEqual(
    detectAutoModeRequest({ headers: { 'anthropic-beta': 'prompt-caching-2024-07-31, dangerous-tool-use-2026-09-03' } }, {}),
    { requested: true, hasBodySafeguards: false, hasBetaFlag: true },
  );
  assert.deepEqual(
    detectAutoModeRequest({ headers: { 'anthropic-beta': 'evaluate-safeguards-2026-11-21' } }, {}),
    { requested: true, hasBodySafeguards: false, hasBetaFlag: true },
  );
  assert.equal(
    detectAutoModeRequest({ headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } }, {}).requested,
    false,
  );
});

test('serve and OpenAI lanes log and warn once per launch on Auto Mode safeguards requests', async (t) => {
  const logs = [];
  const warns = [];
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_1',
          model: 'laguna-xs-2.1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
      );
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', compat: 'openai', integrationID: 'opencode', viaServe: true }],
      ['nvidia', { baseUrl: `http://127.0.0.1:${portOf(upstream)}`, token: 'tok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [
      { id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true },
      { id: 'nvidia/laguna-xs-2.1', provider: 'nvidia', modelId: 'laguna-xs-2.1' },
    ],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'ok', modelId: 'iceman-free', sessionId: 'ses_auto_1' }),
    logger: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());

  const autoReq = (model) =>
    request(proxy.port, {
      body: { model, max_tokens: 16, safeguards: { tool_use_id: 'tu_1' }, messages: [{ role: 'user', content: 'run ls' }] },
      headers: { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' },
    });

  // First Auto Mode request (serve lane) triggers one log + one warn.
  const r1 = await autoReq('claude-code/opencode/iceman-free');
  assert.equal(r1.status, 200);
  // Second request (OpenAI translation lane) must NOT repeat the warning.
  const r2 = await autoReq('claude-code/nvidia/laguna-xs-2.1');
  assert.equal(r2.status, 200);

  const autoLogs = logs.filter((m) => /Auto Mode/i.test(m));
  assert.equal(autoLogs.length, 1, `expected 1 auto-mode log, got: ${JSON.stringify(autoLogs)}`);
  assert.match(autoLogs[0], /claude-code\/opencode\/iceman-free/);
  assert.match(autoLogs[0], /acceptEdits|shift\+tab/i);
  assert.equal(warns.filter((m) => /Auto Mode/i.test(m)).length, 1);
});

test('Auto Mode warning respects setQuiet(true) on stderr while still logging via logger', async (t) => {
  const logs = [];
  const warns = [];
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode', viaServe: true }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'ok', modelId: 'iceman-free', sessionId: 'ses_auto_2' }),
    logger: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());
  proxy.setQuiet(true);

  const res = await request(proxy.port, {
    body: { model: 'claude-code/opencode/iceman-free', max_tokens: 16, messages: [{ role: 'user', content: 'run ls' }] },
    headers: { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' },
  });
  assert.equal(res.status, 200);
  assert.equal(logs.filter((m) => /Auto Mode/i.test(m)).length, 1);
  assert.equal(warns.length, 0, 'stderr warn suppressed when interactive TUI owns terminal');
});

test('serve warns once per model about unsupported effort and thinking settings', async (t) => {
  const logs = [];
  const warns = [];
  const proxy = await startProxy({
    providers: new Map([['opencode', { integrationID: 'opencode', viaServe: true }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'ok' }),
    logger: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());

  const send = async (model, settings) => {
    const res = await request(proxy.port, {
      body: {
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
        ...settings,
      },
    });
    assert.equal(res.status, 200);
  };
  const first = 'claude-code/opencode/iceman-free';
  await send(first, { output_config: { format: { type: 'json_schema' } } });
  const warnings = () => logs.filter((m) => m.includes('effort') && m.includes('thinking'));
  assert.equal(warnings().length, 0);
  await send(first, { tools: [], output_config: { effort: 'high' } });
  assert.equal(warnings().length, 1);
  assert.equal(warns.length, 0);
  await send(first, { output_config: { effort: 'high' } });
  await send(first, { thinking: { type: 'adaptive' } });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /opencode serve.*iceman-free.*effort.*thinking/);

  proxy.setQuiet(true);
  await send('claude-code/opencode/big-pickle', { thinking: { type: 'enabled', budget_tokens: 4096 } });
  assert.equal(warns.length, 1);
  assert.equal(warnings().length, 2);
  assert.match(warnings()[1], /big-pickle/);
});

test('native Anthropic Claude relay emits zero Auto Mode warnings', async (t) => {
  const logs = [];
  const warns = [];
  const upstream = await startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  t.after(() => upstream.close());

  const proxy = await startProxy({
    baseUrl: `http://127.0.0.1:${portOf(upstream)}`,
    token: 'tok',
    model: 'claude-sonnet-5',
    haikuModel: 'claude-sonnet-5',
    allowNativeAnthropic: true,
    logger: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  t.after(() => proxy.close());

  const res = await request(proxy.port, {
    body: { model: 'claude-sonnet-5', max_tokens: 16, safeguards: { tool_use_id: 'tu_1' }, messages: [{ role: 'user', content: 'hi' }] },
    headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'dangerous-tool-use-2026-09-03' },
  });
  assert.equal(res.status, 200);
  assert.equal(logs.filter((m) => /Auto Mode/i.test(m)).length, 0);
  assert.equal(warns.length, 0);
});

test('autoModeCompatibilityWarning and ui.summary autoModeNote reflect lane capability', () => {
  assert.equal(
    autoModeCompatibilityWarning({
      model: 'claude-code/anthropic/claude-sonnet-4-5',
      anthropicNative: true,
      viaServe: false,
      protocol: 'anthropic-messages',
    }),
    null,
  );
  const serveWarn = autoModeCompatibilityWarning({
    model: 'claude-code/opencode/iceman-free',
    anthropicNative: false,
    viaServe: true,
    protocol: 'serve',
  });
  assert.match(serveWarn, /opencode\/iceman-free/);
  assert.match(serveWarn, /shift\+tab|acceptEdits/);

  const openaiWarn = autoModeCompatibilityWarning({
    model: 'claude-code/nvidia/laguna-xs-2.1',
    anthropicNative: false,
    viaServe: false,
    protocol: 'openai-chat',
  });
  assert.match(openaiWarn, /nvidia\/laguna-xs-2\.1/);

  const chunks = [];
  const ui = createPreflight({ enabled: false, stream: { write: (s) => chunks.push(s) } });
  ui.summary({
    installation: { installed: true, version: PACKAGE_VERSION },
    catalog: { total: 10, free: 2 },
    session: { mode: 'new', model: 'claude-code/opencode/iceman-free' },
    autoModeNote: 'unavailable (non-Claude lane; use shift+tab or acceptEdits)',
  });
  assert.match(chunks.join(''), /auto mode: unavailable/i);
});

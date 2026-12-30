// Isolation, parsing, and load behavior of the CLI subprocess backends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startProxy } from '../src/proxy.js';
import { createCanonicalRequest } from '../src/protocols/ir.js';
import { PROTOCOLS, buildUpstreamRequest, dispatchUniversalRequest } from '../src/protocols/index.js';
import { buildClaudeArgs, invokeClaudeCliBackend } from '../src/backends/claude-cli.js';
import { buildAgyInput, buildPrintArgs, invokePrintBackend, parsePrintOutput, parseToolReply, splitByBytes } from '../src/backends/print-cli.js';
import { classifyCliFailure, createLimiter } from '../src/backends/subprocess.js';
import { clampEffort, parseSupportedEfforts } from '../src/protocols/effort.js';
import { buildCodexModelCatalog, resolveClientAdapter } from '../src/clients/index.js';

const ask = (text = 'hi', extra = {}) => createCanonicalRequest({
  messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...extra,
});

/** A fake CLI: `script` gets the child and what was written to stdin. */
function fakeCli(script, seen = {}) {
  return (binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => { seen.killed = true; child.emit('close', null, 'SIGTERM'); };
    Object.assign(seen, { args, cwd: options.cwd, env: options.env });
    let stdin = '';
    child.stdin.on('data', c => { stdin += c; });
    child.stdin.on('end', () => { seen.stdin = stdin; script(child, seen); });
    return child;
  };
}
const finish = async (child, lines, code = 0) => {
  child.stdout.end(lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''));
  child.stderr.end();
  await delay(5);
  child.emit('close', code, null);
};

test('inner CLIs start with their own tools switched off', () => {
  const claude = buildClaudeArgs({ mcpConfigPath: 'mcp.json', modelId: 'haiku' });
  assert.equal(claude[claude.indexOf('--tools') + 1], 'ToolSearch');
  assert.equal(claude[claude.indexOf('--setting-sources') + 1], '');
  assert.ok(claude.includes('--strict-mcp-config'));
  // "@C:/file" mentions attach files even with no tools unless Read is denied.
  assert.ok(JSON.parse(claude[claude.indexOf('--settings') + 1]).permissions.deny.includes('Read'));

  const codex = buildPrintArgs('codex', 'default');
  for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'computer_use', 'browser_use']) {
    assert.equal(codex[codex.indexOf(feature) - 1], '--disable', feature);
  }
  assert.ok(codex.includes('--ignore-user-config') && codex.includes('read-only'));
  assert.ok(!codex.includes('--model'));

  const agy = buildPrintArgs('agy', 'some-model');
  const { deny, allow } = JSON.parse(agy[agy.indexOf('--settings') + 1]).permissions;
  assert.deepEqual(allow, []);
  for (const rule of ['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)']) assert.ok(deny.includes(rule), rule);
  assert.deepEqual(agy.slice(-2), ['--model', 'some-model']);
});

test('inner CLIs run in a private directory that is removed afterwards', async () => {
  const seen = {};
  const spawnImpl = fakeCli((child) => {
    seen.existed = existsSync(seen.cwd);
    finish(child, [{ event: 'result', result: { status: 'SUCCESS', response: 'done' } }]);
  }, seen);
  const res = await invokePrintBackend({ request: ask('hello'), id: 'agy', binary: 'agy', env: {}, spawnImpl });
  assert.equal(res.content[0].text, 'done');
  assert.notEqual(seen.cwd, process.cwd());
  assert.ok(seen.existed);
  assert.equal(existsSync(seen.cwd), false);
  assert.match(JSON.parse(seen.stdin).message.content, /hello/);
});

test('claude-cli backend restates the client working directory at the prompt end (#240)', async () => {
  const seen = {};
  const spawnImpl = fakeCli((child) => {
    finish(child, [{ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }]);
  }, seen);
  const res = await invokeClaudeCliBackend({ request: ask('hello'), spawnImpl, clientCwd: '/real/project' });
  assert.equal(res.content[0].text, 'done');
  assert.notEqual(seen.cwd, '/real/project', 'the throwaway cwd isolation stays');
  assert.ok(seen.stdin.trimEnd().endsWith('The client\'s real working directory is /real/project. Transcript and tool paths are relative to it; ignore any other working directory stated after this prompt.'));
});

test('claude-cli backend reuses a stable temp directory per session (#239)', async () => {
  const cwds = [];
  const spawnImpl = fakeCli((child) => {
    finish(child, [{ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }]);
  }, {});
  // fakeCli records options on `seen`; capture cwd through a wrapping spawn.
  const capturingSpawn = (binary, args, options) => { cwds.push(options.cwd); return spawnImpl(binary, args, options); };
  await invokeClaudeCliBackend({ request: ask('one'), spawnImpl: capturingSpawn, sessionId: 'sess-stable-1' });
  await invokeClaudeCliBackend({ request: ask('two'), spawnImpl: capturingSpawn, sessionId: 'sess-stable-1' });
  await invokeClaudeCliBackend({ request: ask('three'), spawnImpl: capturingSpawn, sessionId: 'sess-stable-2' });
  assert.equal(cwds[0], cwds[1], 'same session reuses the same backend directory so the prompt tail stays stable');
  assert.notEqual(cwds[0], cwds[2], 'different sessions stay isolated');
  assert.ok(existsSync(cwds[0]), 'stable session directory outlives a single turn');
});

test('dispatch forwards clientCwd and sessionId to subprocess backends (#239/#240)', async () => {
  let captured = null;
  const res = {
    writableEnded: false,
    writeHead() {},
    write() { return true; },
    end() { this.writableEnded = true; },
  };
  const outcome = await dispatchUniversalRequest({
    clientProtocol: 'anthropic',
    body: { model: 'claude-cli/haiku', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    route: { provider: 'claude-cli', modelId: 'haiku' },
    provider: {
      invoke: async (opts) => {
        captured = opts;
        return { content: [{ type: 'text', text: 'ok' }], usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    res,
    sessionId: 'sess-dispatch-1',
    clientCwd: '/real/project',
  });
  assert.equal(outcome.ok, true);
  assert.equal(captured.clientCwd, '/real/project');
  assert.equal(captured.sessionId, 'sess-dispatch-1');
});

test('tool replies: prose, fences, parallel calls, nested braces, and lookalikes', () => {
  const tools = [{ name: 'read' }, { name: 'write' }];
  const call = (name, input) => JSON.stringify({ openbridge_tool: name, input });
  const tricky = { text: 'if (a) { return "}\\"{"; }', path: 'C:\\tmp\\x' };

  let parts = parseToolReply('I will look.\n' + call('read', { a: 1 }) + '\n' + call('write', tricky), tools);
  assert.deepEqual(parts.map(p => p.name || p.text), ['I will look.', 'read', 'write']);
  assert.deepEqual(parts[2].input, tricky);
  assert.notEqual(parts[1].id, parts[2].id);

  parts = parseToolReply('```json\n' + call('read', {}) + '\n```', tools);
  assert.deepEqual(parts.map(p => p.type), ['tool_use']);

  for (const text of [call('unknown', {}), '{"openbridge_tool":"read","input":{', '{"openbridge_tool":"read","input":[1]}', '{"a":1}', 'plain']) {
    assert.deepEqual(parseToolReply(text, tools), [{ type: 'text', text }]);
  }
  assert.deepEqual(parseToolReply(call('read', {}), []).map(p => p.type), ['text']);
});

test('usage is reported and cached tokens are not counted twice', () => {
  const codex = parsePrintOutput('codex', [
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 5 } },
  ].map(e => JSON.stringify(e)).join('\n'));
  assert.deepEqual(codex.usage, { inputTokens: 20, outputTokens: 5, cacheReadTokens: 80 });
  assert.equal(codex.text, 'ok');
});

test('failures map to statuses and never repeat raw CLI output', async () => {
  for (const [message, status] of [
    ['You’ve hit your usage limit. Try again at 6:06 AM.', 429],
    ['The model is not supported', 400],
    ['Please log in', 401],
    ['Unknown feature flag: apps', 502],
    ['secret-prompt-text exploded', 502],
  ]) {
    const err = classifyCliFailure('codex', message);
    assert.equal(err.statusCode, status, message);
    assert.ok(!err.message.includes('secret-prompt-text'));
  }
  assert.equal(classifyCliFailure('codex', 'usage limit').retryable, false);

  const spawnImpl = fakeCli(child => finish(child, [{ type: 'turn.failed', error: { message: 'usage limit' } }], 1));
  await assert.rejects(invokePrintBackend({ request: ask(), id: 'codex', binary: 'codex', env: {}, spawnImpl }), { statusCode: 429 });

  // Claude Code can report a failed turn with exit code 0.
  const claudeSpawn = fakeCli(child => finish(child, [{ type: 'result', is_error: true, result: 'usage limit reached' }]));
  await assert.rejects(invokeClaudeCliBackend({ request: ask(), spawnImpl: claudeSpawn }), { statusCode: 429 });
});

test('Claude is stopped before it reacts to placeholder tool results', async () => {
  const seen = {};
  const spawnImpl = fakeCli(async (child) => {
    const config = JSON.parse((await import('node:fs')).readFileSync(seen.args[seen.args.indexOf('--mcp-config') + 1], 'utf8'));
    const write = o => child.stdout.write(JSON.stringify(o) + '\n');
    write({ type: 'stream_event', event: { type: 'message_start' } });
    write({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Reading both.' } } });
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading both.' }] } });
    for (const name of ['a.txt', 'b.txt']) {
      await fetch(config.mcpServers.openbridge.url, {
        method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { name } } }),
      });
    }
    child.stdout.write([
      { type: 'stream_event', event: { type: 'message_start' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'WRONG: invented result' }] } },
    ].map(o => JSON.stringify(o) + '\n').join(''));
  }, seen);
  const streamed = [];
  const res = await invokeClaudeCliBackend({
    request: ask('go', { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }), spawnImpl, onText: t => streamed.push(t),
  });
  assert.ok(seen.killed);
  assert.deepEqual(res.content.map(p => p.text || p.input.name), ['Reading both.', 'a.txt', 'b.txt']);
  assert.equal(res.stopReason, 'tool_use');
  assert.deepEqual(streamed, ['Reading both.']);
});

test('limiter: bounded, first come first served, and aborted waiters free no slots', async () => {
  const limiter = createLimiter(2);
  let running = 0;
  let peak = 0;
  const order = [];
  const job = (i, signal) => limiter.run(async () => {
    peak = Math.max(peak, ++running);
    order.push(i);
    await delay(5);
    running--;
    if (i === 1) throw new Error('job failed');
  }, signal);
  const controller = new AbortController();
  const jobs = Array.from({ length: 12 }, (_, i) => job(i, i % 5 === 4 ? controller.signal : null));
  const settled = Promise.allSettled(jobs);
  controller.abort(new Error('gone'));
  const results = await settled;
  assert.equal(peak, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 5, 6, 7, 8, 10, 11]);
  assert.deepEqual(results.flatMap((r, i) => (r.status === 'rejected' ? [i] : [])), [1, 4, 9]);
  assert.deepEqual([limiter.active, limiter.queued], [0, 0]);
  await assert.rejects(limiter.run(() => {}, AbortSignal.abort()));
  assert.equal(limiter.active, 0);
});

test('unset temperature and top_p stay unset; explicit zero is kept', () => {
  for (const proto of ['anthropic', 'openai-chat', 'openai-responses', 'gemini']) {
    const body = req => JSON.stringify(buildUpstreamRequest({ baseUrl: 'http://x/v1' }, proto, 'm', req).body);
    assert.doesNotMatch(body(ask()), /temperature|top_?p/i, proto);
    assert.match(body(ask('hi', { temperature: 0 })), /"temperature":0/, proto);
  }
});

async function gateway(t, invoke) {
  const proxy = await startProxy({
    providers: new Map([['cli', { baseUrl: 'subprocess://cli', token: 'local', compat: 'openai-responses', invoke }]]),
    defaultRoute: { provider: 'cli', modelId: 'm' },
    models: [{ provider: 'cli', modelId: 'm', id: 'cli/m', name: 'm' }],
    authToken: 'tok', recordStats: false,
  });
  t.after(() => proxy.close());
  return (path, body, signal) => fetch(`http://127.0.0.1:${proxy.port}${path}`, {
    method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
  });
}
const ROUTES = [
  ['/v1/messages', { model: 'cli/m', max_tokens: 9, messages: [{ role: 'user', content: 'hi' }] }],
  ['/v1/chat/completions', { model: 'cli/m', messages: [{ role: 'user', content: 'hi' }] }],
  ['/v1/responses', { model: 'cli/m', input: 'hi' }],
];

test('exhausted accounts return a non-retryable 429 on every protocol', async (t) => {
  let calls = 0;
  const post = await gateway(t, async () => { calls++; throw classifyCliFailure('codex', 'usage limit'); });
  for (const [path, body] of ROUTES) {
    for (const stream of [false, true]) {
      const res = await post(path, { ...body, stream });
      assert.equal(res.status, 429, path);
      assert.equal(res.headers.get('x-should-retry'), 'false', path);
      await res.text();
    }
  }
  assert.equal(calls, 6);
});

test('live text is streamed once, and a late failure ends the stream with an error', async (t) => {
  const post = await gateway(t, async ({ onText, request }) => {
    onText?.('part one, ');
    await delay(5);
    onText?.('part two');
    if (request.messages[0].content[0].text === 'fail') throw new Error('died late');
    return { content: [{ type: 'text', text: 'part one, part two' }, { type: 'tool_use', id: 'c1', name: 'read', input: { a: 1 } }], stopReason: 'tool_use' };
  });
  for (const [path, body] of ROUTES) {
    const raw = await (await post(path, { ...body, stream: true })).text();
    // Responses repeats the full text in its closing events by design.
    const deltas = path === '/v1/responses' ? raw.split('\n\n').filter(e => e.startsWith('event: response.output_text.delta')).join('') : raw;
    assert.equal(deltas.split('part one, ').length - 1, 1, path);
    assert.match(raw, /read/, path);
  }
  const failed = await (await post('/v1/responses', { model: 'cli/m', input: 'fail', stream: true })).text();
  assert.match(failed, /response\.failed/);
  assert.doesNotMatch(failed, /response\.completed/);
});

test('a client that disconnects cancels its CLI run', async (t) => {
  let cancelled = 0;
  const post = await gateway(t, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { cancelled++; reject(signal.reason); }, { once: true });
  }));
  for (const [path, body] of ROUTES) {
    await assert.rejects(post(path, { ...body, stream: true }, AbortSignal.timeout(60)));
  }
  for (let i = 0; i < 50 && cancelled < ROUTES.length; i++) await delay(10);
  assert.equal(cancelled, ROUTES.length);
});

test('slow CLIs get early headers and keepalives; Gemini gets no SSE comments', async () => {
  const { dispatchUniversalRequest } = await import('../src/protocols/index.js');
  for (const clientProtocol of ['openai-responses', 'gemini']) {
    let out = '';
    let headAt = null;
    const res = {
      headersSent: false, writableEnded: false,
      writeHead() { this.headersSent = true; headAt = out.length; }, flushHeaders() {},
      write(c) { out += c; }, end(c) { if (c) out += c; this.writableEnded = true; },
    };
    let headersBeforeAnswer = false;
    await dispatchUniversalRequest({
      clientProtocol, res, keepAliveMs: 10, streamHint: true, route: { provider: 'cli', modelId: 'm' },
      body: clientProtocol === 'gemini' ? { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } : { input: 'hi', stream: true },
      provider: { invoke: async () => { await delay(60); headersBeforeAnswer = res.headersSent; return { text: 'answer' }; } },
    });
    assert.equal(headAt, 0);
    assert.ok(headersBeforeAnswer);
    assert.match(out, /answer/);
    assert.equal(/^: keepalive/m.test(out), clientProtocol !== 'gemini');
  }
});

test('Codex additional_tools, namespaces, and freeform tools survive a round trip', () => {
  const toolNames = new Map();
  const responses = PROTOCOLS['openai-responses'];
  const req = responses.toCanonicalRequest({
    input: [
      { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [
        { type: 'custom', name: 'exec', description: 'Run code', format: { type: 'grammar', syntax: 'lark', definition: 'start: SOURCE' } },
        { type: 'function', name: 'wait', parameters: { type: 'object', properties: {} } },
      ] }] },
      { type: 'message', role: 'user', content: 'go' },
      { type: 'custom_tool_call', call_id: 'c0', namespace: 'functions', name: 'exec', input: 'let x = "1";' },
      { type: 'custom_tool_call_output', call_id: 'c0', output: [{ type: 'input_text', text: 'fine' }, { type: 'input_text', text: 'two' }] },
    ],
    tools: [{ type: 'function', name: 'wait2', parameters: {} }, { type: 'function', name: 'wait2', parameters: {} }, { type: 'web_search' }],
  }, { toolNames });
  assert.deepEqual(req.tools.map(x => x.name), ['wait2', 'functions__exec', 'functions__wait']);
  assert.match(req.tools[1].description, /start: SOURCE/);
  assert.deepEqual(req.messages[1].content[0].input, { input: 'let x = "1";' });
  assert.equal(req.messages[2].content[0].content, 'fine\ntwo');

  const code = 'await tools.exec("a \\"b\\"\n");';
  const response = { id: 'x', content: [{ type: 'tool_use', id: 'c1', name: 'functions__exec', input: { input: code } }], stopReason: 'tool_use' };
  const [item] = responses.fromCanonicalResponse(response, 'm', toolNames).output;
  assert.deepEqual([item.type, item.namespace, item.name, item.input], ['custom_tool_call', 'functions', 'exec', code]);
  assert.ok(!('custom' in item) && !('arguments' in item));

  const chunks = [];
  const { emit } = responses.createStreamEmitter(c => chunks.push(c), { toolNames });
  emit({ type: 'tool_use_start', index: 0, id: 'c1', name: 'functions__exec' });
  const json = JSON.stringify({ input: code });
  emit({ type: 'tool_use_delta', index: 0, argumentsDelta: json.slice(0, 9) });
  emit({ type: 'tool_use_delta', index: 0, argumentsDelta: json.slice(9) });
  emit({ type: 'done', stopReason: 'tool_use' });
  const events = chunks.map(c => JSON.parse(c.split('data: ')[1]));
  assert.equal(events.find(e => e.type === 'response.custom_tool_call_input.done').input, code);
  assert.equal(events.at(-1).response.output[0].input, code);
  assert.ok(!events.some(e => e.type.includes('function_call_arguments')));
});

test('a stream cut off mid tool call reports failure without null output items', () => {
  const chunks = [];
  const { emit } = PROTOCOLS['openai-responses'].createStreamEmitter(c => chunks.push(c), {});
  emit({ type: 'tool_use_start', index: 0, id: 'a', name: 'read' });
  emit({ type: 'text_delta', text: 'hi' });
  emit({ type: 'error', message: 'cut' });
  const last = JSON.parse(chunks.at(-1).split('data: ')[1]);
  assert.equal(last.type, 'response.failed');
  assert.ok(last.response.output.every(Boolean));
});

test('launchers: Codex drops connector tools, OpenCode v2 gets a private server', () => {
  const codex = resolveClientAdapter('codex');
  const args = codex.buildArgs({ args: ['exec', 'hi'], model: 'agy/default', port: 1 });
  assert.equal(args[args.indexOf('apps') - 1], '--disable');
  assert.ok(!codex.buildArgs({ args: ['--enable', 'apps'], model: 'm', port: 1 }).includes('--disable'));

  const opencode = resolveClientAdapter('opencode');
  const build = (list, majorVersion) => opencode.buildArgs({ args: list, majorVersion });
  assert.deepEqual(build(['run', 'hi'], 2), ['run', '--standalone', 'hi']);
  assert.deepEqual(build([], 2), ['--standalone']);
  assert.deepEqual(build(['run', '--server', 'u', 'hi'], 2), ['run', '--server', 'u', 'hi']);
  assert.deepEqual(build(['service', 'status'], 2), ['service', 'status']);
  assert.deepEqual(build(['run', 'hi'], 1), ['run', 'hi']);
  const config = JSON.parse(opencode.buildEnv({ env: {}, port: 1, token: 't', model: 'agy/x' }).OPENCODE_CONFIG_CONTENT);
  assert.equal(config.model, 'openbridge/agy/x');
  assert.ok(config.provider.openbridge.models['agy/x']);
});

test('launchers: OpenCode run passes explicit -m model so continued sessions switch models', () => {
  const opencode = resolveClientAdapter('opencode');
  const build = (args, extra = {}) => opencode.buildArgs({ args, ...extra });

  assert.deepEqual(
    build(['run', '--continue', 'Say hi again.'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'Say hi again.'],
  );
  assert.deepEqual(
    build(['run', '--continue', 'Say hi again.'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 1,
    }),
    ['run', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'Say hi again.'],
  );
  assert.deepEqual(
    build(['run', '--continue', 'Say hi again.'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: null,
    }),
    ['run', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'Say hi again.'],
  );
  assert.deepEqual(
    build(['run', '--standalone', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '-m', 'openbridge/claude-cli/sonnet', '--standalone', '--continue', 'hi'],
  );
  assert.deepEqual(
    build(['run', '--server', 'http://127.0.0.1:4096', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '-m', 'openbridge/claude-cli/sonnet', '--server', 'http://127.0.0.1:4096', '--continue', 'hi'],
  );
  // Explicit -m / --model on `opencode run` itself still wins.
  assert.deepEqual(
    build(['run', '--continue', '-m', 'openbridge/claude-cli/opus', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--continue', '-m', 'openbridge/claude-cli/opus', 'hi'],
  );
  assert.deepEqual(
    build(['run', '--continue', '--model', 'openbridge/claude-cli/opus', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--continue', '--model', 'openbridge/claude-cli/opus', 'hi'],
  );
  assert.deepEqual(
    build(['run', '--continue', '--model=openbridge/claude-cli/opus', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--continue', '--model=openbridge/claude-cli/opus', 'hi'],
  );
  // Positional args after `--` are not flags.
  assert.deepEqual(
    build(['run', '--continue', '--', '-m', 'explain -m'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', '--continue', '--', '-m', 'explain -m'],
  );
  assert.deepEqual(
    build(['run', '--', '--standalone', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: false,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--', '--standalone', 'hi'],
  );
  // Without an explicit OpenBridge -m, do not override a continued session's saved model.
  assert.deepEqual(
    build(['run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: false,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--continue', 'hi'],
  );
  // TUI launches (v2 has no --model) and other subcommands never get -m.
  assert.deepEqual(
    build([], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['--standalone'],
  );
  assert.deepEqual(
    build(['--continue'], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['--standalone', '--continue'],
  );
  assert.deepEqual(
    build(['.'], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['--standalone', '.'],
  );
  assert.deepEqual(
    build(['service', 'status'], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['service', 'status'],
  );
});

test('launchers: glued -m<value> is treated as an explicit model flag', () => {
  const opencode = resolveClientAdapter('opencode');
  const oc = (args, extra = {}) => opencode.buildArgs({ args, ...extra });

  // OpenCode: glued -m on `run` must suppress adapter injection (last-wins otherwise).
  assert.deepEqual(
    oc(['run', '--continue', '-mopenbridge/claude-cli/opus', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['run', '--standalone', '--continue', '-mopenbridge/claude-cli/opus', 'hi'],
  );
  assert.deepEqual(
    oc(['run', '-mopenbridge/claude-cli/opus', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 1,
    }),
    ['run', '-mopenbridge/claude-cli/opus', '--continue', 'hi'],
  );

  // Codex: glued -m suppresses the adapter's own -m injection.
  const codex = resolveClientAdapter('codex');
  assert.deepEqual(
    codex.buildArgs({ args: ['exec', '-mopenbridge/claude-cli/opus', 'hi'], model: 'agy/default', port: 1, explicitModel: true }),
    [
      '-c', 'model_provider="openbridge"',
      '-c', 'model_providers.openbridge.name="OpenBridge"',
      '-c', 'model_providers.openbridge.base_url="http://127.0.0.1:1/v1"',
      '-c', 'model_providers.openbridge.env_key="OPENAI_API_KEY"',
      '-c', 'model_providers.openbridge.wire_api="responses"',
      '--disable', 'apps',
      'exec', '-mopenbridge/claude-cli/opus', 'hi',
    ],
  );

  // Gemini: glued -m suppresses the adapter's own -m injection.
  const gemini = resolveClientAdapter('gemini');
  assert.deepEqual(
    gemini.buildArgs({ args: ['-mopenbridge/claude-cli/opus', 'hi'], model: 'agy/default', explicitModel: true }),
    ['-mopenbridge/claude-cli/opus', 'hi'],
  );
});

test('launchers: OpenCode run after global flags gets -m and preserves globals', () => {
  const opencode = resolveClientAdapter('opencode');
  const build = (args, extra = {}) => opencode.buildArgs({ args, ...extra });

  assert.deepEqual(
    build(['--print-logs', 'run', '--continue', 'Say hi again.'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--print-logs', 'run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'Say hi again.'],
  );
  assert.deepEqual(
    build(['--log-level', 'debug', 'run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--log-level', 'debug', 'run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'hi'],
  );
  assert.deepEqual(
    build(['--log-level=debug', 'run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--log-level=debug', 'run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'hi'],
  );
  // Multiple globals before run.
  assert.deepEqual(
    build(['--print-logs', '--log-level', 'debug', 'run', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--print-logs', '--log-level', 'debug', 'run', '--standalone', '-m', 'openbridge/claude-cli/sonnet', 'hi'],
  );
  // --server is a global value flag; it also suppresses --standalone.
  assert.deepEqual(
    build(['--server', 'http://127.0.0.1:4096', 'run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--server', 'http://127.0.0.1:4096', 'run', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'hi'],
  );
  assert.deepEqual(
    build(['--server=http://127.0.0.1:4096', 'run', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--server=http://127.0.0.1:4096', 'run', '-m', 'openbridge/claude-cli/sonnet', 'hi'],
  );
  // Existing --standalone global before run should not be duplicated.
  assert.deepEqual(
    build(['--standalone', 'run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--standalone', 'run', '-m', 'openbridge/claude-cli/sonnet', '--continue', 'hi'],
  );
  // User's own -m after run still wins (separated and glued).
  assert.deepEqual(
    build(['--print-logs', 'run', '--continue', '-m', 'openbridge/claude-cli/opus', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: true,
      majorVersion: 2,
    }),
    ['--print-logs', 'run', '--standalone', '--continue', '-m', 'openbridge/claude-cli/opus', 'hi'],
  );
  // No explicit OpenBridge model: preserve globals, add only standalone.
  assert.deepEqual(
    build(['--print-logs', 'run', '--continue', 'hi'], {
      model: 'claude-cli/sonnet',
      explicitModel: false,
      majorVersion: 2,
    }),
    ['--print-logs', 'run', '--standalone', '--continue', 'hi'],
  );
});

test('launchers: OpenCode global-flag TUI/non-run shapes stay conservative', () => {
  const opencode = resolveClientAdapter('opencode');
  const build = (args, extra = {}) => opencode.buildArgs({ args, ...extra });

  // TUI with global flags before a path/empty arg list.
  assert.deepEqual(build(['--print-logs'], { majorVersion: 2 }), ['--standalone', '--print-logs']);
  assert.deepEqual(build(['--print-logs', '.'], { majorVersion: 2 }), ['--standalone', '--print-logs', '.']);
  assert.deepEqual(build(['--log-level', 'debug'], { majorVersion: 2 }), ['--standalone', '--log-level', 'debug']);
  // Non-run subcommand after a global flag is not treated as `run`.
  assert.deepEqual(
    build(['--print-logs', 'service', 'status'], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['--print-logs', 'service', 'status'],
  );
  // Unknown leading flag: keep today's conservative behavior (no run detection).
  assert.deepEqual(
    build(['--unknown', 'run', '--continue', 'hi'], { model: 'claude-cli/sonnet', explicitModel: true, majorVersion: 2 }),
    ['--standalone', '--unknown', 'run', '--continue', 'hi'],
  );
  // --help/--version are terminals: do not misread a later token as a subcommand.
  assert.deepEqual(build(['--help', 'run'], { majorVersion: 2 }), ['--standalone', '--help', 'run']);
  assert.deepEqual(build(['--version'], { majorVersion: 2 }), ['--standalone', '--version']);
});

test('effort: every client spelling is understood and every upstream gets its own', () => {
  const read = (proto, body) => PROTOCOLS[proto].toCanonicalRequest(body, {}).effort;
  assert.equal(read('anthropic', { output_config: { effort: 'max' }, thinking: { type: 'adaptive' } }), 'max');
  assert.equal(read('anthropic', { thinking: { type: 'enabled', budget_tokens: 10000 } }), 'medium');
  assert.equal(read('anthropic', { thinking: { type: 'disabled' } }), 'none');
  assert.equal(read('openai-responses', { input: 'x', reasoning: { effort: 'xhigh' } }), 'xhigh');
  assert.equal(read('openai-chat', { messages: [], reasoning_effort: 'high' }), 'high');
  assert.equal(read('gemini', { generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } }), 'xhigh');
  assert.equal(read('gemini', { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } }), null);
  for (const proto of Object.keys(PROTOCOLS)) {
    assert.equal(read(proto, {}), null, proto);
    assert.doesNotMatch(JSON.stringify(PROTOCOLS[proto].fromCanonicalRequest(ask(), { model: 'm' })), /effort|thinking/i, proto);
  }
  const sent = (proto, effort) => PROTOCOLS[proto].fromCanonicalRequest(ask('hi', { effort }), { model: 'm' });
  assert.deepEqual(sent('anthropic', 'max').output_config, { effort: 'max' });
  assert.deepEqual(sent('anthropic', 'minimal').output_config, { effort: 'low' });
  assert.deepEqual(sent('openai-responses', 'max').reasoning, { effort: 'max' });
  assert.equal(sent('openai-chat', 'xhigh').reasoning_effort, 'xhigh');
  assert.equal(sent('gemini', 'max').generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
});

test('effort: steps down to the closest supported level', () => {
  assert.equal(clampEffort('max', ['low', 'medium', 'high']), 'high');
  assert.equal(clampEffort('xhigh', ['low', 'high', 'max']), 'high');
  assert.equal(clampEffort('none', ['low', 'high']), 'low');
  assert.equal(clampEffort('max', []), null);
  assert.deepEqual(parseSupportedEfforts('gemini-4-carbon has no "max" effort (available: low, medium, high)'), ['low', 'medium', 'high']);
  assert.deepEqual(parseSupportedEfforts("'xhigh' is not supported with this model. Supported values are: 'minimal', 'low', and 'high'."), ['minimal', 'low', 'high']);
  assert.deepEqual(parseSupportedEfforts('Unrecognized request argument supplied: reasoning_effort'), []);
});

test('effort: an upstream rejection is retried once and remembered', async () => {
  const { dispatchUniversalRequest } = await import('../src/protocols/index.js');
  for (const [message, expected] of [
    ["Unsupported value 'max'. Supported values are: 'low', 'medium', 'high'.", ['max', 'high', 'high']],
    ['Unrecognized request argument supplied: reasoning_effort', ['max', undefined, undefined]],
  ]) {
    const sent = [];
    const provider = { baseUrl: 'http://up/v1', token: 't', compat: 'openai' };
    const fetchImpl = async (_url, { body }) => {
      sent.push(JSON.parse(body).reasoning_effort);
      return sent.at(-1) === 'max'
        ? new Response(JSON.stringify({ error: { message } }), { status: 400 })
        : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    };
    for (let i = 0; i < 2; i++) {
      const res = { writeHead(status) { this.status = status; }, end() {} };
      await dispatchUniversalRequest({
        clientProtocol: 'anthropic', provider, fetchImpl, res, route: { provider: 'up', modelId: 'm' },
        body: { messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'max' } },
      });
      assert.equal(res.status, 200);
    }
    assert.deepEqual(sent, expected);
  }
});

test('effort: CLI backends pass it on, and AGY learns each model\'s limit', async () => {
  const args = buildClaudeArgs({ mcpConfigPath: 'x', effort: 'max' });
  assert.equal(args[args.indexOf('--effort') + 1], 'max');
  assert.ok(!buildClaudeArgs({ mcpConfigPath: 'x' }).includes('--effort'));
  assert.ok(buildPrintArgs('codex', 'default', 'xhigh').includes('model_reasoning_effort="xhigh"'));

  const used = [];
  const spawnImpl = (binary, list, options) => fakeCli((child) => {
    const effort = list.includes('--effort') ? list[list.indexOf('--effort') + 1] : null;
    used.push(effort);
    if (effort === 'max') {
      child.stderr.write('error: m has no "max" effort (available: low, medium, high)');
      finish(child, [], 1);
    } else finish(child, [{ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }]);
  })(binary, list, options);
  const learned = new Map();
  const retries = [];
  const call = (modelId, effort) => invokePrintBackend({
    request: ask('hi', { effort }), modelId, id: 'agy', binary: 'agy', env: {}, spawnImpl, learned, onRetry: (reason) => retries.push(reason),
  });
  await call('m', 'max');
  await call('m', 'max');
  await call('gemini-4-neon-low', 'max');
  await call('m', null);
  assert.deepEqual(used, ['max', 'high', 'high', null, null]);
  assert.deepEqual(retries, ['effort_rejected']);
});

test('long AGY prompts are sent whole, and oversized ones fail clearly', async () => {
  const text = Array.from({ length: 9000 }, (_, i) => `línea ${i} 🦊 some words here`).join('\n') + 'x'.repeat(200_000) + '🦊'.repeat(50_000);
  const pieces = splitByBytes(text, 180_000);
  assert.ok(pieces.length > 2 && pieces.every(p => Buffer.byteLength(p) <= 180_000));
  assert.equal(pieces.join(''), text);

  const seen = {};
  const reply = turns => fakeCli(child => finish(child, Array.from({ length: turns }, (_, i) => (
    { event: 'result', result: { status: 'SUCCESS', response: i === turns - 1 ? 'final' : 'OK' } }))), seen);
  const run = (spawnImpl, body = text) => invokePrintBackend({ request: ask(body), id: 'agy', binary: 'agy', env: {}, spawnImpl });
  const { turns } = buildAgyInput(text);
  assert.equal((await run(reply(turns + 1))).content[0].text, 'final');
  assert.ok(seen.stdin.trim().split('\n').length >= turns);
  assert.ok(seen.stdin.trim().split('\n').every(l => Buffer.byteLength(JSON.parse(l).message.content) < 192 * 1024));
  await assert.rejects(run(reply(1)), { statusCode: 502 }); // an "OK" for part one is not the answer

  await assert.rejects(run(reply(1), 'x'.repeat(2_000_000)), { statusCode: 400, message: /prompt is too long/ });
  await assert.rejects(invokePrintBackend({ request: ask('x'.repeat(1_100_000)), id: 'codex', binary: 'codex', env: {} }), { code: 'context_length_exceeded' });
});

test('clients are told the real context window', () => {
  const claude = resolveClientAdapter('claude').buildEnv({ env: {}, port: 1, token: 't', model: 'codex/default', contextTokens: 230000 });
  assert.equal(claude.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '230000');
  assert.equal(claude.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '230000');
  assert.ok(resolveClientAdapter('codex').buildArgs({ args: [], model: 'm', port: 1, contextTokens: 180000 }).includes('model_context_window=180000'));
  const config = JSON.parse(resolveClientAdapter('opencode').buildEnv({ env: {}, port: 1, token: 't', model: 'agy/x', contextTokens: 180000 }).OPENCODE_CONFIG_CONTENT);
  const model = config.provider.openbridge.models['agy/x'];
  assert.equal(model.limit.context, 180000);
  assert.ok(model.variants.max);
});

test('codex model catalog covers claude-cli models so /model and apply_patch work (#242)', () => {
  const models = [
    { provider: 'claude-cli', modelId: 'haiku', id: 'claude-cli/haiku', name: 'Claude CLI (haiku)', context: 900000 },
    { provider: 'claude-cli', modelId: 'sonnet', id: 'claude-cli/sonnet', name: 'Claude CLI (sonnet)', context: 900000 },
    { provider: 'ollama', modelId: 'llama', id: 'ollama/llama', name: 'Llama', context: 128000 },
  ];
  const catalog = buildCodexModelCatalog(models, { model: 'claude-cli/claude-sonnet-5-6', contextTokens: 900000 });
  assert.deepEqual(catalog.models.map((m) => m.slug), ['claude-cli/haiku', 'claude-cli/sonnet', 'claude-cli/claude-sonnet-5-6']);
  const haiku = catalog.models[0];
  assert.equal(haiku.context_window, 900000);
  assert.equal(haiku.max_context_window, 900000);
  assert.equal(haiku.supports_search_tool, false);
  assert.equal(haiku.apply_patch_tool_type, 'freeform');
  assert.ok(haiku.truncation_policy.limit > 0);

  const codex = resolveClientAdapter('codex');
  const args = codex.buildArgs({ args: [], model: 'claude-cli/haiku', port: 1, contextTokens: 900000, models, modelCatalogPath: '/tmp/ob-catalog/catalog.json' });
  assert.ok(args.includes('model_catalog_json="/tmp/ob-catalog/catalog.json"'));
  // A user-supplied catalog wins and is never duplicated.
  const userArgs = codex.buildArgs({ args: ['-c', 'model_catalog_json="/mine.json"'], model: 'claude-cli/haiku', port: 1, contextTokens: 900000, models, modelCatalogPath: '/tmp/ob-catalog/catalog.json' });
  assert.equal(userArgs.filter((a) => a.includes('model_catalog_json')).length, 1);
  // No claude-cli models -> no catalog flag.
  assert.deepEqual(buildCodexModelCatalog([], {}), { models: [] });
  assert.ok(!codex.buildArgs({ args: [], model: 'ollama/llama', port: 1, contextTokens: 128000, models: [models[2]], modelCatalogPath: '/tmp/x.json' }).some((a) => a.includes('model_catalog_json')));
});

test('--effort is validated and accepted before any client', async () => {
  const { parseCli } = await import('../bin/cli.js');
  assert.equal(parseCli(['--source', 'agy', '--effort', 'MAX', 'claude']).flags.effort, 'max');
  assert.equal(parseCli(['--effort=low', 'serve']).flags.effort, 'low');
  assert.throws(() => parseCli(['--effort', 'huge', 'claude']), /Invalid --effort/);
  assert.deepEqual(parseCli(['claude', '--effort', 'high']).claudeArgs, ['--effort', 'high']);
});

test('--source Claude launches honor explicit permission options only', async () => {
  const { parseCli, withRequestedPermissions } = await import('../bin/cli.js');
  const args = ['-p', 'hi'];
  const run = (flags, env = {}, list = args) => withRequestedPermissions(list, { flags, env, model: 'agy/default' });
  assert.deepEqual(run({}).args, args);
  assert.deepEqual(run({ permissionMode: 'plan' }).args.slice(-4), ['--permission-mode', 'plan', '-p', 'hi']);
  const allowed = run({ allowedTools: ['Bash(npm test:*)'] }).args;
  assert.deepEqual(JSON.parse(allowed[allowed.indexOf('--settings') + 1]).permissions.allow, ['Bash(npm test:*)']);
  assert.ok(run({}, { OPENBRIDGE_PERMISSION_MODE: 'plan' }).args.includes('plan'));
  const custom = run({ permissionMode: 'plan' }, {}, ['--settings', 'mine.json']);
  assert.equal(custom.args.filter(a => a === '--settings').length, 1);
  assert.match(custom.note, /takes precedence/);
  assert.equal(parseCli(['--source', 'agy', '--permission-mode', 'plan', 'claude']).flags.permissionMode, 'plan');
});

test('a background auth failure never writes over the running client', async (t) => {
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"bad key"}}');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'openbridge-quiet-'));
  t.after(() => {
    upstream.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  // Stands in for Claude Code: sends one request through the gateway, then exits.
  const client = join(dir, 'client.mjs');
  writeFileSync(client, `
    const res = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN },
      body: JSON.stringify({ model: 'ollama/llama3.2', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await res.text();
    console.log('client saw', res.status);
  `);
  const launcher = join(dir, 'launch.mjs');
  const root = new URL('..', import.meta.url);
  writeFileSync(launcher, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (file, args, options) => spawn(process.execPath, [${JSON.stringify(client)}], options);
    syncBuiltinESMExports();
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(new URL('bin/cli.js', root)))}, '--source', 'env', '-m', 'ollama/llama3.2', 'claude'];
    await import(${JSON.stringify(new URL('bin/cli.js', root).href)});
  `);
  const child = spawn(process.execPath, [launcher], {
    env: {
      ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_PATH: process.execPath,
      OLLAMA_HOST: `http://127.0.0.1:${upstream.address().port}`,
    },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', c => { out += c; });
  child.stderr.on('data', c => { err += c; });
  await new Promise(r => child.on('close', r));
  assert.match(out, /client saw (401|502)/);
  assert.equal(err, '');
});

test('only clients with a short model option treat glued -m as an override', () => {
  const opts = { model: 'auto', explicitModel: true };
  for (const name of ['codex', 'gemini', 'opencode']) {
    const prefix = name === 'opencode' ? ['run'] : [];
    const args = [...prefix, '-mcustom', 'hello'];
    assert.deepEqual(resolveClientAdapter(name).buildArgs({ ...opts, args }), args);
  }
  const args = ['-m', 'message'];
  assert.deepEqual(resolveClientAdapter('aider').buildArgs({ ...opts, args }), ['--model', 'openai/auto', ...args]);
});

test('OpenCode inserts run options after global flags, never inside a prompt', () => {
  const client = resolveClientAdapter('opencode');
  const build = (args) => client.buildArgs({ args, model: 'x', explicitModel: true, majorVersion: 2 });
  const prefix = ['--print-logs', '--log-level', 'DEBUG', 'run'];
  assert.deepEqual(build([...prefix, '--continue']), [...prefix, '--standalone', '-m', 'openbridge/x', '--continue']);
  assert.deepEqual(build(['--log-level=INFO', 'run', '-muser']), ['--log-level=INFO', 'run', '--standalone', '-muser']);
  assert.deepEqual(build(['--print-logs', 'models', 'run']), ['--print-logs', 'models', 'run']);
  assert.deepEqual(build(['--', 'run']), ['--standalone', '--', 'run']);
  assert.deepEqual(build(['run', '--', '-mtext']), ['run', '--standalone', '-m', 'openbridge/x', '--', '-mtext']);
});

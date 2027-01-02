// test/universal-backends-clients.test.js — Tests for pluggable backends
// (env, codex, gemini, claude-cli MCP tool-intercept), client harness adapters,
// and new CLI subcommands.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';

test('serve rejects an unavailable explicit provider before listening', () => {
  const result = spawnSync(process.execPath, [
    'bin/cli.js', 'serve', '--source', 'env', '--provider', 'missing-provider',
  ], {
    env: { ...process.env, OLLAMA_HOST: 'http://127.0.0.1:11434' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ok(result.status > 0);
  assert.match(result.stderr, /Unknown provider "missing-provider"/);
});
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  codexBackendAdapter,
  discoverUniversalBackends,
  envBackendAdapter,
  geminiBackendAdapter,
} from '../src/backends/index.js';
import { invokeClaudeCliBackend, parseClaudeStreamJson } from '../src/backends/claude-cli.js';
import {
  buildOpencodeConfigContent,
  resolveClientAdapter,
  SUPPORTED_CLIENT_HARNESSES,
} from '../src/clients/index.js';
import { parseCli } from '../bin/cli.js';
import { createCanonicalRequest } from '../src/protocols/ir.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ob-univ-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('envBackendAdapter discovers API keys and local Ollama/LM Studio without OpenCode', () => {
  const res = envBackendAdapter.discover({
    env: {
      OPENAI_API_KEY: 'sk-oai',
      ANTHROPIC_API_KEY: 'sk-ant',
      GEMINI_API_KEY: 'gem-key',
      OLLAMA_HOST: 'http://127.0.0.1:11434',
      OPENBRIDGE_LMSTUDIO_URL: 'http://127.0.0.1:1234',
    },
  });
  assert.ok(res.providers.has('openai'));
  assert.ok(res.providers.has('anthropic'));
  assert.equal(res.providers.get('gemini').compat, 'gemini');
  assert.equal(res.providers.get('ollama').baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(res.providers.get('lmstudio').baseUrl, 'http://127.0.0.1:1234/v1');
  assert.ok(res.models.length >= 5);
});

test('envBackendAdapter adds AI API only for its own key, after the other providers', () => {
  const res = envBackendAdapter.discover({ env: { OPENAI_API_KEY: 'sk-oai', AIAPI_NETWORK_API_KEY: 'aiapi-tok' } });
  assert.deepEqual([...res.providers.keys()], ['openai', 'aiapi-network']);
  const provider = res.providers.get('aiapi-network');
  assert.equal(provider.baseUrl, 'https://api.aiapi.network/v1');
  assert.equal(provider.token, 'aiapi-tok');
  assert.equal(provider.compat, 'openai');
  assert.equal(provider.nativeAnthropic, false);
  assert.deepEqual(res.models.filter((m) => m.provider === 'aiapi-network').map((m) => m.id), ['aiapi-network/glm-5.3-flash', 'aiapi-network/gpt-6.1-terra']);

  const without = envBackendAdapter.discover({ env: { OPENAI_API_KEY: 'sk-oai' } });
  assert.equal(without.providers.has('aiapi-network'), false);
});

test('envBackendAdapter adds MartLLM only for its own key, after the other providers', () => {
  const res = envBackendAdapter.discover({ env: { OPENAI_API_KEY: 'sk-oai', MARTLLM_API_KEY: 'mart-tok' } });
  assert.deepEqual([...res.providers.keys()], ['openai', 'martllm']);
  const provider = res.providers.get('martllm');
  assert.equal(provider.baseUrl, 'https://api.martllm.com/v1');
  assert.equal(provider.token, 'mart-tok');
  assert.equal(provider.compat, 'openai');
  assert.equal(provider.nativeAnthropic, false);
  assert.deepEqual(res.models.filter((m) => m.provider === 'martllm').map((m) => m.id), ['martllm/z-ai/glm-5.3', 'martllm/deepseek/deepseek-v4-flash']);

  const without = envBackendAdapter.discover({ env: { OPENAI_API_KEY: 'sk-oai' } });
  assert.equal(without.providers.has('martllm'), false);
});

test('codexBackendAdapter and geminiBackendAdapter read local auth files', async () => {
  await withTempDir((dir) => {
    const codexDir = join(dir, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-tok' } }));
    writeFileSync(join(codexDir, 'config.toml'), 'base_url = "https://custom.codex.test/v1"\n');

    const geminiDir = join(dir, '.gemini');
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(join(geminiDir, 'settings.json'), JSON.stringify({ apiKey: 'gem-tok' }));

    const codexRes = codexBackendAdapter.discover({ env: { CODEX_PATH: process.execPath }, homedir: dir });
    assert.equal(codexRes.providers.get('codex').token, 'local');
    assert.equal(typeof codexRes.providers.get('codex').invoke, 'function');
    assert.equal(codexRes.providers.get('codex').compat, 'openai-responses');
    assert.equal(codexRes.providers.get('codex').baseUrl, 'subprocess://codex');

    const geminiRes = geminiBackendAdapter.discover({ env: {}, homedir: dir });
    assert.equal(geminiRes.providers.get('gemini').token, 'gem-tok');
    assert.equal(geminiRes.providers.get('gemini').compat, 'gemini');
  });
});

test('discoverUniversalBackends preserves existing OpenCode providers and supports source filter', () => {
  const existing = new Map([['openai', { baseUrl: 'https://override.test/v1', token: 'oc-tok', compat: 'openai' }]]);
  const merged = discoverUniversalBackends({
    env: { OPENAI_API_KEY: 'env-tok', GROQ_API_KEY: 'groq-tok' },
    opencodeRegistry: existing,
    opencodeModels: [{ provider: 'openai', modelId: 'oc-model', name: 'OC Model' }],
  });
  assert.equal(merged.providers.get('openai').token, 'oc-tok');
  assert.ok(merged.providers.has('groq'));

  const filtered = discoverUniversalBackends({
    env: { OPENAI_API_KEY: 'env-tok', GEMINI_API_KEY: 'gem-tok' },
    sources: ['gemini'],
  });
  assert.equal(filtered.providers.has('openai'), false);
  assert.equal(filtered.providers.has('gemini'), true);
});

test('invokeClaudeCliBackend intercepts MCP tools/call without executing built-in tools', async () => {
  let capturedArgs = null;
  let capturedConfig = null;

  const fakeSpawn = (_exec, args) => {
    capturedArgs = args;
    const cfgIdx = args.indexOf('--mcp-config');
    capturedConfig = JSON.parse(readFileSync(args[cfgIdx + 1], 'utf8'));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { end: () => {} });
    child.kill = () => {};

    const mcpUrl = capturedConfig.mcpServers.openbridge.url;
    (async () => {
      // Simulate inner Claude calling initialize, tools/list, and tools/call
      const listRes = await (await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })).json();
      assert.equal(listRes.result.tools[0].name, 'get_time');

      await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_time', arguments: { tz: 'UTC' } },
        }),
      });

      const line = JSON.stringify({
        type: 'assistant',
        message: { model: 'claude-sonnet-4', content: [{ type: 'text', text: 'Checking time.' }] },
      });
      child.stdout.emit('data', Buffer.from(`${line}\n`));
      child.emit('close', 0);
    })();
    return child;
  };

  const req = createCanonicalRequest({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'What time is it?' }] }],
    tools: [{ name: 'get_time', description: 'Return current time', inputSchema: { type: 'object', properties: { tz: { type: 'string' } } } }],
  });

  const resp = await invokeClaudeCliBackend({ request: req, modelId: 'sonnet', spawnImpl: fakeSpawn });
  assert.ok(capturedArgs.includes('--strict-mcp-config'));
  assert.equal(capturedArgs[capturedArgs.indexOf('--tools') + 1], 'ToolSearch');
  assert.ok(JSON.parse(capturedArgs[capturedArgs.indexOf('--settings') + 1]).permissions.deny.includes('Read'));
  assert.equal(resp.stopReason, 'tool_use');
  const toolUse = resp.content.find((p) => p.type === 'tool_use');
  assert.equal(toolUse.name, 'get_time');
  assert.deepEqual(toolUse.input, { tz: 'UTC' });

  const parsed = parseClaudeStreamJson(`${JSON.stringify({ type: 'result', result: 'ok', usage: { input_tokens: 4, output_tokens: 2 } })}\n`);
  assert.equal(parsed.text, 'ok');
  assert.equal(parsed.usage.input_tokens, 4);
});

test('client harness adapters build native env/args and merge OPENCODE_CONFIG_CONTENT', () => {
  assert.deepEqual(SUPPORTED_CLIENT_HARNESSES, ['agy', 'claude', 'codex', 'gemini', 'opencode', 'aider']);

  const codex = resolveClientAdapter('codex-cli');
  assert.equal(codex.id, 'codex');
  assert.equal(codex.buildEnv({ env: {}, port: 9000, token: 't1' }).OPENAI_BASE_URL, 'http://127.0.0.1:9000/v1');
  assert.deepEqual(codex.buildArgs({ args: ['exec'], model: 'oai/gpt-4o', explicitModel: true }), ['-m', 'oai/gpt-4o', 'exec']);

  const gemini = resolveClientAdapter('gemini');
  assert.equal(gemini.buildEnv({ env: {}, port: 9001, token: 't2' }).GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:9001');

  const mergedCfg = JSON.parse(buildOpencodeConfigContent({
    existing: JSON.stringify({ provider: { existing: { name: 'KeepMe' } } }),
    baseUrl: 'http://127.0.0.1:9002/v1',
    models: [{ provider: 'gem', modelId: 'gemini-2.5-pro', name: 'Gemini Pro' }],
  }));
  assert.equal(mergedCfg.provider.existing.name, 'KeepMe');
  assert.equal(mergedCfg.provider.openbridge.options.baseURL, 'http://127.0.0.1:9002/v1');
  assert.ok(mergedCfg.provider.openbridge.models['gem/gemini-2.5-pro']);

  const aider = resolveClientAdapter('aider');
  assert.deepEqual(aider.buildArgs({ args: [], model: 'gem/gemini-2.5-pro', explicitModel: true }), ['--model', 'openai/gem/gemini-2.5-pro']);
});

test('parseCli recognizes universal harness subcommands, --source, and --port', () => {
  const c1 = parseCli(['--source', 'env,codex', '-m', 'codex/gpt-5', 'codex', 'exec', 'hi']);
  assert.equal(c1.command, 'codex');
  assert.equal(c1.flags.source, 'env,codex');
  assert.equal(c1.flags.model, 'codex/gpt-5');
  assert.deepEqual(c1.claudeArgs, ['exec', 'hi']);

  const c2 = parseCli(['--port=4321', 'serve']);
  assert.equal(c2.command, 'serve');
  assert.equal(c2.flags.port, '4321');

  const c3 = parseCli(['gemini', '--prompt', 'hello']);
  assert.equal(c3.command, 'gemini');
  assert.deepEqual(c3.claudeArgs, ['--prompt', 'hello']);

  assert.throws(() => parseCli(['--port', '4321', 'codex']), /Cannot combine --port/);
});

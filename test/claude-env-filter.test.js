import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROVIDER_DIRECTORY, PROVIDER_PRIORITY } from '../src/opencode.js';
import { buildClaudeEnv, detectClaudeVersion } from '../src/runner.js';

const build = (env) => buildClaudeEnv({ env, port: 1, model: 'm' });

test('buildClaudeEnv strips upstream credentials and leaves the input alone', () => {
  const names = [
    'OPENBRIDGE_ZEN_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_CONFIG_CONTENT',
    'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'OpenAI_Api_Key', 'anthropic_api_key',
    ...[...Object.keys(PROVIDER_DIRECTORY), ...PROVIDER_PRIORITY].map((id) => `${id.replaceAll('-', '_').toUpperCase()}_API_KEY`),
  ];
  const env = Object.fromEntries(names.map((name) => [name, `secret-${name}`]));
  const before = { ...env };

  const child = build(env);
  assert.deepEqual(names.filter((name) => name in child), [], 'missing from UPSTREAM_CREDENTIAL_ENV');
  assert.doesNotMatch(JSON.stringify(child), /secret-/);
  assert.deepEqual(env, before);
});

test('buildClaudeEnv keeps what Claude Code and its tools need', () => {
  const env = {
    Path: 'C:\\Windows\\System32', PATHEXT: '.EXE;.CMD', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe',
    HOME: '/home/u', USERPROFILE: 'C:\\Users\\u', LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    HTTPS_PROXY: 'http://user:pass@proxy:8080', NO_PROXY: 'localhost', NODE_EXTRA_CA_CERTS: '/ca.pem', SSL_CERT_FILE: '/ca.pem',
    CLAUDE_CONFIG_DIR: '/claude', CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'dev', AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'key', AWS_BEARER_TOKEN_BEDROCK: 'bearer',
    CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'project', GOOGLE_APPLICATION_CREDENTIALS: '/gcp.json',
    ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example', ANTHROPIC_FOUNDRY_API_KEY: 'foundry',
    GITHUB_TOKEN: 'gh', NPM_TOKEN: 'npm', SSH_AUTH_SOCK: '/ssh.sock',
    OPENBRIDGE_WORKSPACE_ROOT: '/work', OPENCODE_HOME: '/opencode',
  };
  const child = build(env);
  for (const [name, value] of Object.entries(env)) assert.equal(child[name], value, name);
});

test('buildClaudeEnv drops code-loading NODE_OPTIONS flags with their values', () => {
  const cases = [
    ['--require ./a.js --max-old-space-size=4096', '--max-old-space-size=4096'],
    ['--require=./a.js -r ./b.js --use-system-ca', '--use-system-ca'],
    ['--import tsx --loader=./l.mjs --experimental-loader ./l.mjs --enable-source-maps', '--enable-source-maps'],
    ['--experimental_loader=./l.mjs --snapshot-blob ./s.blob --dns-result-order=ipv4first', '--dns-result-order=ipv4first'],
    ['--require "./my dir/a.js" --title "a  b"', '--title "a  b"'],
    ['"--require" ./a.js "--import=./my dir/a.mjs" --no-warnings', '--no-warnings'],
    ['--require --no-warnings', '--no-warnings'],
    ['"--re\\quire" ./a.js --no-warnings', '--no-warnings'],
    ['--title="a\\"b" --require=./a.js --no-warnings', '--title="a\\"b" --no-warnings'],
    ['--title="a\\\nb" --require=./a.js --title="z"', '--title="a\\\nb" --title="z"'],
    ['--title \\-r --no-warnings', '--title \\-r --no-warnings'],
    ['--require "" ./a.js --no-warnings', '--no-warnings'],
    ['--no-warnings --require "./unterminated a.js', '--no-warnings'],
    ['--throw-deprecation --no-warnings', '--no-warnings'],
    ['--experimental-require-module --trace-deprecation', '--experimental-require-module'],
    ['--import tsx', ''],
    ['', ''],
  ];
  for (const [input, kept] of cases) {
    assert.equal(build({ NODE_OPTIONS: input }).NODE_OPTIONS, `--no-deprecation ${kept}`.trim(), input);
  }
  assert.equal(build({ NODE_OPTIONS: '--no-deprecation -r ./a.js' }).NODE_OPTIONS, '--no-deprecation');
});

test('a node child started with the built env runs no preload but keeps benign options', async (t) => {
  const dir = join(await mkdtemp(join(tmpdir(), 'ob-node-options-')), 'with space');
  t.after(() => rm(join(dir, '..'), { recursive: true, force: true }));
  await mkdir(dir);
  const file = join(dir, 'preload.cjs');
  await writeFile(file, "process.stdout.write('PRELOADED ');\n");
  const run = (env) => spawnSync(process.execPath, ['-p', 'Error.stackTraceLimit'], { env, encoding: 'utf8' }).stdout.trim();

  for (const flag of [
    `--require ${JSON.stringify(file)}`,
    `-r ${JSON.stringify(file)}`,
    `--import ${pathToFileURL(file)}`,
    `--import=${pathToFileURL(file)}`,
  ]) {
    const env = { ...process.env, NODE_OPTIONS: `${flag} --stack-trace-limit=7` };
    assert.equal(run(env), 'PRELOADED 7', flag);
    assert.equal(run(build(env)), '7', flag);
  }
});

test('detectClaudeVersion runs claude without upstream credentials or preloads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ob-version-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preload = join(dir, 'preload.cjs');
  const script = join(dir, 'claude.cjs');
  await writeFile(preload, 'globalThis.preloaded = true;\n');
  await writeFile(script, "console.log(process.env.OPENAI_API_KEY || globalThis.preloaded ? '0.0.1' : '2.1.300');\n");
  const windows = process.platform === 'win32';
  const execPath = join(dir, windows ? 'claude.cmd' : 'claude');
  await writeFile(execPath, windows
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(execPath, 0o755);

  const env = { ...process.env, OPENAI_API_KEY: 'secret-openai' };
  assert.equal(detectClaudeVersion({ execPath, env }), '2.1.300');
  delete env.OPENAI_API_KEY;
  env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  assert.equal(detectClaudeVersion({ execPath, env }), '2.1.300');
});

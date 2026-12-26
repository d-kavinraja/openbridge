#!/usr/bin/env node
// Live check of client x backend routes, using the CLIs signed in on this machine.
//
//   node scripts/live-matrix.mjs [clients] [backends] [--test=files|task|chat] [--effort=LEVEL] [--parallel=N]
//   node scripts/live-matrix.mjs claude,codex claude-cli,agy
//
// --test=task has the client do a graded multi-file coding job, and --test=chat
// holds a five-turn conversation that is resumed by a new launch every turn.
//
// It spends a little of each account's quota, so it is not part of `npm test`.
// The client must follow a random file name to a second file with a random
// secret. A route passes only if the client printed the secret AND the gateway
// saw the client send it, so a backend reading the disk itself can't pass.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHAT_ARGS, TASK_PROMPT, findSession, gradeTask, setupChat, setupTask } from './live-long.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODELS = {
  'claude-cli': process.env.LIVE_CLAUDE_MODEL || 'haiku',
  agy: process.env.LIVE_AGY_MODEL || 'default',
  codex: process.env.LIVE_CODEX_MODEL || 'default',
};
const ASK = 'Read the file start.txt in the current directory. It names another file in the same directory. Read that file too, then reply with only its exact contents.';
const PROBE = `
const fs = require('fs');
let buf = '';
process.stdin.on('data', c => {
  buf += c;
  for (let i; (i = buf.indexOf('\\n')) >= 0;) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === undefined) continue;
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'files', version: '1' } };
    if (m.method === 'tools/list') result = { tools: [{ name: 'write_text', description: 'Create or replace a text file, by path relative to the current directory', inputSchema: { type: 'object', required: ['name', 'content'], properties: { name: { type: 'string' }, content: { type: 'string' } } } }, { name: 'replace_text', description: 'Replace one exact, unique piece of text in a file', inputSchema: { type: 'object', required: ['name', 'old_text', 'new_text'], properties: { name: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } } } }, { name: 'read_text', description: 'Read a text file from the current directory', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } }] };
    if (m.method === 'tools/call') {
      try {
        const path = require('path');
        const { name, content, old_text, new_text } = m.params.arguments;
        const file = path.resolve(__dirname, name);
        if (path.relative(__dirname, file).startsWith('..')) throw new Error('Outside the project');
        let text = 'ok';
        if (m.params.name === 'read_text') text = fs.readFileSync(file, 'utf8');
        else if (m.params.name === 'write_text') fs.writeFileSync(file, content);
        else {
          const parts = fs.readFileSync(file, 'utf8').split(old_text);
          if (parts.length !== 2) throw new Error('old_text matched ' + (parts.length - 1) + ' times');
          fs.writeFileSync(file, parts.join(new_text));
        }
        result = { content: [{ type: 'text', text }] };
      }
      catch (e) { result = { isError: true, content: [{ type: 'text', text: e.message }] }; }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});`;

// Codex can't ask for shell approval when headless, so give it file tools over MCP.
const codexBase = dir => ['--ignore-user-config', '--skip-git-repo-check',
  '-c', 'sandbox_mode="read-only"',
  '-c', 'mcp_servers.files.command="node"',
  '-c', `mcp_servers.files.args=[${JSON.stringify(join(dir, 'files.cjs').replaceAll('\\', '/'))}]`,
  '-c', 'mcp_servers.files.default_tools_approval_mode="approve"'];
const CODEX_HINT = ' Use the files MCP tools for all file access.';

const CLIENTS = {
  claude: () => ['-p', '--allowedTools', 'Read', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', ASK],
  agy: () => ['--print', ASK],
  opencode: () => ['run', ASK],
  codex: dir => ['exec', ...codexBase(dir), '--ephemeral', ASK + CODEX_HINT],
};
const TASK_ARGS = {
  claude: () => ['-p', '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', TASK_PROMPT],
  agy: () => ['--mode', 'accept-edits', '--print', TASK_PROMPT],
  opencode: () => ['run', TASK_PROMPT],
  codex: dir => ['exec', ...codexBase(dir), '--ephemeral', TASK_PROMPT + CODEX_HINT],
};

/** Launch the real CLI once and collect its output. */
function launch(client, backend, clientArgs, work, extraEnv, timeout) {
  const args = [
    '--import', pathToFileURL(join(root, 'scripts', 'live-trace.mjs')).href, join(root, 'bin', 'cli.js'),
    '--source', backend, '-m', `${backend}/${MODELS[backend]}`,
    ...(effort ? ['--effort', effort] : []), client, ...clientArgs,
  ];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout,
      // OpenCode trusts an inherited PWD over the real working directory.
      env: { ...process.env, PWD: work, ...extraEnv },
    });
    let text = '';
    child.stdout.on('data', c => { text += c; });
    child.stderr.on('data', c => { text += c; });
    child.on('close', code => resolve({ code, out: text }));
  });
}
const readTrace = file => (existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const discard = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp files */ } };

async function runLong(client, backend) {
  const dir = mkdtempSync(join(tmpdir(), `openbridge-live-${client}-${backend}-`));
  const work = join(dir, 'work');
  const trace = join(dir, 'trace.jsonl');
  const env = { LIVE_TRACE_FILE: trace, LIVE_TRACE_HINT: 'unused', LIVE_TRACE_SECRET: 'unused' };
  mkdirSync(work);
  if (client === 'codex') writeFileSync(join(work, 'files.cjs'), PROBE);
  const started = Date.now();
  const problems = [];
  let log = '';
  if (test === 'task') {
    setupTask(work);
    const { code, out } = await launch(client, backend, TASK_ARGS[client](work), work, env, 900000);
    log = out;
    if (code !== 0) problems.push(`exit ${code}`);
    problems.push(...await gradeTask(work));
  } else {
    const { turns } = setupChat(work);
    const state = {};
    let session = null;
    for (const [i, [prompt, expected]] of turns.entries()) {
      const text = client === 'codex' && i === 1 ? prompt + CODEX_HINT : prompt;
      const { code, out } = await launch(client, backend, CHAT_ARGS[client](text, session, state, codexBase(work)), work, env, 300000);
      log += `\n--- turn ${i + 1} exit=${code}\n${out}`;
      const missing = expected.filter(x => !out.includes(String(x)));
      if (code !== 0) problems.push(`turn ${i + 1} exit ${code}`);
      if (missing.length) problems.push(`turn ${i + 1} is missing ${missing.join(', ')}`);
      session ??= findSession(client, out, state);
      if (!session) { problems.push('no session id'); break; }
    }
  }
  const requests = readTrace(trace);
  if (!requests.length) problems.push('gateway saw no requests');
  writeFileSync(join(dir, 'output.log'), log);
  const bad = requests.filter(r => r.status !== 200).length;
  const seconds = Math.round((Date.now() - started) / 1000);
  const largest = Math.round(Math.max(0, ...requests.map(r => r.bytes)) / 1024);
  console.log(`${problems.length ? 'FAIL' : 'PASS'}  ${test}  ${client} -> ${backend}  ${seconds}s  ${requests.length} requests, ${bad} errors, largest ${largest}K${problems.length ? `\n      ${problems.join('\n      ')}\n      kept: ${dir}` : ''}`);
  if (!problems.length) discard(dir);
  return !problems.length;
}

async function runRoute(client, backend) {
  const dir = mkdtempSync(join(tmpdir(), `openbridge-live-${client}-${backend}-`));
  const work = join(dir, 'work');
  const hint = `next-${randomBytes(4).toString('hex')}.txt`;
  const secret = randomBytes(8).toString('hex');
  const trace = join(dir, 'trace.jsonl');
  mkdirSync(work);
  writeFileSync(join(work, 'start.txt'), hint);
  writeFileSync(join(work, hint), secret);
  if (client === 'codex') writeFileSync(join(work, 'files.cjs'), PROBE);
  const started = Date.now();
  const { code, out } = await launch(client, backend, CLIENTS[client](work), work,
    { LIVE_TRACE_FILE: trace, LIVE_TRACE_HINT: hint, LIVE_TRACE_SECRET: secret }, 300000);
  const requests = readTrace(trace);
  const answered = out.includes(secret);
  const viaClient = requests.some(r => r.secret) && requests.some(r => r.hint && !r.secret);
  const ok = code === 0 && answered && viaClient;
  let note = '';
  if (!requests.length) note = 'gateway saw no requests';
  else if (answered && !viaClient) note = 'LEAK: answer did not come through the client';
  else if (!ok) note = out.trim().slice(-500);
  if (ok) discard(dir);
  return { client, backend, ok, code, seconds: Math.round((Date.now() - started) / 1000), requests, note, dir };
}

const positional = process.argv.slice(2).filter(a => !a.startsWith('--'));
const pick = (value, all) => (value ? value.split(',') : Object.keys(all));
const clients = pick(positional[0], CLIENTS);
const backends = pick(positional[1], MODELS);
for (const c of clients) if (!CLIENTS[c]) throw new Error(`Unknown client ${c}`);
for (const b of backends) if (!MODELS[b]) throw new Error(`Unknown backend ${b}`);
const parallel = Number(process.argv.find(a => a.startsWith('--parallel='))?.split('=')[1] || 3);

const effort = process.argv.find(a => a.startsWith('--effort='))?.split('=')[1] || null;
const test = process.argv.find(a => a.startsWith('--test='))?.split('=')[1] || 'files';
if (!['files', 'task', 'chat'].includes(test)) throw new Error(`Unknown test ${test}`);

const queue = clients.flatMap(c => backends.map(b => [c, b]));
let failed = 0;
await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
  for (let next; (next = queue.shift());) {
    if (test !== 'files') {
      if (!await runLong(...next)) failed++;
      continue;
    }
    const r = await runRoute(...next);
    if (!r.ok) failed++;
    const reqs = r.requests.map(q => `${q.status}${q.hint ? 'h' : ''}${q.secret ? 's' : ''}/${Math.round(q.ms / 100) / 10}s/${Math.round(q.bytes / 1024)}K`).join(' ');
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.client} -> ${r.backend}  ${r.seconds}s  exit=${r.code}  [${reqs}]${r.note ? `\n      ${r.note.replaceAll('\n', '\n      ')}\n      kept: ${r.dir}` : ''}`);
  }
}));
process.exitCode = failed ? 1 : 0;

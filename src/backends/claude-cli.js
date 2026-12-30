// src/backends/claude-cli.js — Generalized MCP tool-intercept backend adapter
// for running Claude Code CLI (`claude -p`) as a backend for any harness.
//
// Starts a tiny single-request loopback HTTP MCP server exposing the caller's
// tool declarations, passes `--mcp-config <temp> --strict-mcp-config` plus a
// `--tools` allowlist so the inner Claude process never executes tools itself. Intercepted `tools/call` requests become canonical
// `tool_use` blocks returned to the outer harness.

import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSafe } from '../spawn.js';
import { clampEffort } from '../protocols/effort.js';
import { createCanonicalResponse, createResponseId } from '../protocols/ir.js';
import { sanitizeJsonSchema, sanitizeToolName } from '../protocols/sanitize.js';
import { classifyCliFailure } from './subprocess.js';

// `--tools` is an allowlist, so tools added in later Claude Code releases stay
// off. ToolSearch only loads the caller's own tool schemas on demand.
// The Read rule is separate: without it an "@C:/path" anywhere in the
// transcript makes Claude Code attach that file, even with every tool off.
const INNER_SETTINGS = JSON.stringify({
  permissions: { deny: ['Read', 'Edit', 'Bash', 'PowerShell', 'WebFetch'] },
  disableAllHooks: true,
});
const INNER_SYSTEM_PROMPT = [
  'You are the model behind another coding client.',
  'The message is a transcript that includes the client\'s own system instructions; follow them and continue as the assistant.',
  'The mcp__openbridge__ tools belong to that client: call them directly when needed, and it will run them and send back the results.',
  'You run in an empty throwaway directory. Ignore any working directory, platform or date you are told about outside the transcript — except a real working directory restated at the very end of the prompt in an [OpenBridge] note, which is authoritative for where the client\'s files live.',
  'Text such as [Tool call ...] in the transcript is history. Never write it yourself.',
].join(' ');

/** Build the locked-down argument list for the inner `claude -p` run. */
export function buildClaudeArgs({ mcpConfigPath, modelId = null, effort = null }) {
  const level = clampEffort(effort, ['low', 'medium', 'high', 'xhigh', 'max']);
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--setting-sources', '',
    '--settings', INNER_SETTINGS,
    '--system-prompt', INNER_SYSTEM_PROMPT,
    '--mcp-config', mcpConfigPath,
    '--strict-mcp-config',
    '--tools', 'ToolSearch',
    '--allowedTools', 'mcp__openbridge',
    ...(modelId && modelId !== 'default' ? ['--model', modelId] : []),
    ...(level ? ['--effort', level] : []),
  ];
}

/** Serialize a CanonicalRequest into a clean text prompt for `claude -p`. */
export function serializeCanonicalPrompt(req) {
  const sections = [];
  if (req?.system) sections.push(`System instructions:\n${req.system}`);

  for (const msg of req?.messages || []) {
    const roleLabel = msg.role === 'assistant' ? 'Assistant' : msg.role === 'tool' ? 'ToolResult' : 'User';
    const lines = [];
    for (const part of msg.content || []) {
      if (part.type === 'text' && part.text) lines.push(part.text);
      else if (part.type === 'tool_use') {
        lines.push(`[Tool call ${part.id || ''} -> ${part.name}(${JSON.stringify(part.input || {})})]`);
      } else if (part.type === 'tool_result') {
        lines.push(`[Tool result ${part.toolCallId || ''}]: ${part.content || ''}`);
      } else if (part.type === 'image') {
        // Say so instead of letting the model answer as if nothing was attached.
        lines.push('[Image attached by the user, but this CLI backend cannot pass images on.]');
      }
    }
    if (lines.length) sections.push(`${roleLabel}:\n${lines.join('\n')}`);
  }
  return sections.join('\n\n') || 'Hello.';
}

/**
 * Start a lightweight single-turn loopback MCP server exposing `tools` and
 * capturing any `tools/call` without executing it.
 */
function startSingleTurnMcpBridge(tools = []) {
  const capturedCalls = [];
  const nameMap = new Map();
  const mcpTools = (Array.isArray(tools) ? tools : []).map((t) => {
    const clean = sanitizeToolName(t.name, nameMap);
    return {
      name: clean,
      description: t.description || '',
      inputSchema: sanitizeJsonSchema(t.inputSchema, 'anthropic'),
    };
  });

  const endpoint = '/mcp/' + randomUUID();
  const server = http.createServer((req, res) => {
    if (req.url !== endpoint) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    let bytes = 0;
    req.on('data', c => {
      bytes += c.length;
      if (bytes > 8 * 1024 * 1024) {
        if (!res.writableEnded) res.writeHead(413).end();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      const reply = (result) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      };
      if (msg.method === 'initialize') {
        reply({
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'openbridge-claude-backend', version: '1.0.0' },
        });
      } else if (msg.method === 'tools/list') {
        reply({ tools: mcpTools });
      } else if (msg.method === 'tools/call') {
        const params = msg.params || {};
        if (!mcpTools.some(t => t.name === params.name)) {
          reply({ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] });
          return;
        }
        const origName = nameMap.get(params.name) || params.name || 'tool';
        capturedCalls.push({
          type: 'tool_use',
          id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          name: origName,
          input: params.arguments && typeof params.arguments === 'object' ? params.arguments : {},
        });
        reply({
          content: [{ type: 'text', text: 'Tool call forwarded to caller harness. Stop now and await tool result.' }],
          isError: false,
        });
      } else if (msg.id !== undefined) {
        reply({});
      } else {
        res.writeHead(204);
        res.end();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}${endpoint}`,
        capturedCalls,
        close: () => new Promise(r => {
          server.close(() => r());
          server.closeAllConnections();
        }),
      });
    });
  });
}

const MAX_STABLE_BACKEND_DIRS = 64;
// Per-process salt: directory names must be stable within this process
// (prompt-tail cache) but not predictable/guessable from a session id.
const STABLE_DIR_SALT = randomUUID();
let stableDirExitHookRegistered = false;
const stableBackendDirs = new Map();

function registerStableDirExitHook() {
  if (stableDirExitHookRegistered) return;
  stableDirExitHookRegistered = true;
  process.once('exit', () => {
    for (const entry of stableBackendDirs.values()) {
      try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
    stableBackendDirs.clear();
  });
}

/**
 * Stable per-session backend directory (#239): the inner CLI appends its
 * environment block (including this cwd) after the prompt, so a fresh
 * random directory every turn busts the prompt cache tail. Entries are
 * LRU-touched and refcounted: in-flight directories are never evicted.
 * Returns { dir, first } — `first` means no other invoke of this session
 * is currently running, so the caller may wipe contents written by an
 * earlier turn (a persistent cwd must not resurrect turn-1 files or a
 * planted CLAUDE.md as instructions on turn 2).
 */
function acquireStableBackendDir(sessionId) {
  registerStableDirExitHook();
  const key = String(sessionId);
  const hit = stableBackendDirs.get(key);
  if (hit) {
    stableBackendDirs.delete(key);
    hit.refs += 1;
    stableBackendDirs.set(key, hit);
    return { dir: hit.dir, first: hit.refs === 1 };
  }
  const tag = createHash('sha256').update(`${STABLE_DIR_SALT}:${key}`).digest('hex').slice(0, 16);
  const dir = join(tmpdir(), `openbridge-claude-backend-${tag}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  stableBackendDirs.set(key, { dir, refs: 1 });
  while (stableBackendDirs.size > MAX_STABLE_BACKEND_DIRS) {
    let evicted = false;
    for (const [oldestKey, entry] of stableBackendDirs) {
      if (entry.refs > 0) continue;
      stableBackendDirs.delete(oldestKey);
      try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* already gone */ }
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
  return { dir, first: true };
}

function releaseStableBackendDir(sessionId) {
  const entry = stableBackendDirs.get(String(sessionId));
  if (entry) entry.refs = Math.max(0, entry.refs - 1);
}

/**
 * Invoke `claude -p` as a tool-intercepted backend and return a
 * CanonicalResponse. Supports injectable `spawnImpl` for hermetic testing.
 */
export async function invokeClaudeCliBackend({
  request,
  modelId = null,
  execPath = 'claude',
  env = process.env,
  signal = null,
  timeoutMs = 600000,
  spawnImpl = spawnSafe,
  onText = null,
  clientCwd = null,
  sessionId = null,
} = {}) {
  signal?.throwIfAborted();
  const bridge = await startSingleTurnMcpBridge(request?.toolChoice?.type === 'none' ? [] : request?.tools || []);
  const stable = sessionId ? acquireStableBackendDir(sessionId) : null;
  const tmpDir = stable?.dir || join(tmpdir(), `openbridge-claude-backend-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  if (stable?.first) {
    // First in-flight invoke for this session this turn: wipe anything a
    // previous turn left behind so it cannot leak into this turn.
    try { for (const entry of readdirSync(tmpDir)) rmSync(join(tmpDir, entry), { recursive: true, force: true }); } catch { /* fresh dir */ }
  }
  const mcpConfigPath = stable ? join(tmpDir, `mcp-${randomUUID()}.json`) : join(tmpDir, 'mcp.json');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        openbridge: { type: 'http', url: bridge.url },
      },
    }),
    { mode: 0o600 },
  );

  // The inner CLI runs in a throwaway cwd and appends its own environment
  // block after this prompt; restating the client's real directory as the
  // final line keeps file writes anchored to the project (#240) and is
  // byte-stable across turns of a launch (#239 prompt-tail stability).
  const prompt = `${serializeCanonicalPrompt(request)}\n\n[OpenBridge] The client's real working directory is ${clientCwd || process.cwd()}. Transcript and tool paths are relative to it; ignore any other working directory stated after this prompt.`;
  const args = buildClaudeArgs({ mcpConfigPath, modelId, effort: request?.effort });

  try {
    const output = await new Promise((resolve, reject) => {
      let stdout = '';
      let settled = false;
      let timer;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(val);
      };

      const child = spawnImpl(execPath, args, {
        // Not the caller's directory, so no project files or CLAUDE.md leak in.
        cwd: tmpDir,
        // Load small tool sets up front; defer only the ones that would fill the context.
        env: { ...env, ENABLE_TOOL_SEARCH: 'auto' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const onAbort = () => {
        try { child.kill(); } catch { /* ignore */ }
        done(Object.assign(new Error('Claude CLI backend aborted'), { statusCode: 499 }));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        done(Object.assign(new Error(`Claude CLI backend timed out after ${timeoutMs}ms`), { statusCode: 504 }));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      child.stdout?.setEncoding?.('utf8');
      let pending = '';
      const onLine = (line) => {
        if (settled || !line.includes('"stream_event"')) return;
        let event;
        try { event = JSON.parse(line).event; } catch { return; }
        if (event?.type === 'message_start' && bridge.capturedCalls.length) {
          // Every call of the turn is in. The next turn would only react to our
          // placeholder results, so stop before paying for it.
          done(null, stdout.slice(0, stdout.lastIndexOf(line)));
          try { child.kill(); } catch { /* ignore */ }
        } else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          onText?.(event.delta.text);
        }
      };
      child.stdout?.on('data', (chunk) => {
        if (settled) return;
        const text = chunk.toString('utf8');
        stdout += text;
        if (stdout.length > 32 * 1024 * 1024) {
          done(Object.assign(new Error('Claude CLI output limit exceeded'), { statusCode: 502 }));
          try { child.kill(); } catch { /* ignore */ }
          return;
        }
        const lines = (pending + text).split('\n');
        pending = lines.pop();
        lines.forEach(onLine);
      });
      child.stderr?.resume?.();
      child.stdin?.on('error', err => {
        if (err.code !== 'EPIPE') done(err);
      });
      child.on('error', (err) => done(Object.assign(err, { statusCode: 502 })));
      child.on('close', (code) => {
        if (code !== 0 && !bridge.capturedCalls.length) {
          done(classifyCliFailure('claude', parseClaudeStreamJson(stdout).failure));
          return;
        }
        done(null, stdout);
      });

      try {
        child.stdin?.end(prompt);
      } catch {
        /* ignore broken pipe */
      }
    });

    const parsed = parseClaudeStreamJson(output);
    const calls = bridge.capturedCalls;
    if (parsed.failure && !calls.length) throw classifyCliFailure('claude', parsed.failure);
    const content = [
      ...(parsed.text || !calls.length ? [{ type: 'text', text: parsed.text }] : []),
      ...calls,
    ];
    return createCanonicalResponse({
      id: createResponseId('msg'),
      model: modelId || parsed.model || 'claude-cli',
      content,
      stopReason: calls.length ? 'tool_use' : 'end_turn',
      usage: parsed.usage,
    });
  } finally {
    await bridge.close().catch(() => {});
    try {
      if (stable) {
        rmSync(mcpConfigPath, { force: true });
        releaseStableBackendDir(sessionId);
      }
      else rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* ignore */ }
  }
}

/**
 * Extract assistant text, model, usage, and any failure from
 * `claude -p --output-format stream-json` output.
 */
export function parseClaudeStreamJson(raw = '') {
  let text = '';
  let model = '';
  let usage = null;
  let failure = '';
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      if (obj.message.model) model = obj.message.model;
      if (obj.message.usage) usage = obj.message.usage;
      for (const block of obj.message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      }
    } else if (obj.type === 'result') {
      if (obj.is_error) failure = String(obj.result || obj.subtype || 'failed');
      else if (!text && typeof obj.result === 'string') text = obj.result;
      if (obj.usage) usage = obj.usage;
    }
  }
  return { text, model, usage, failure };
}

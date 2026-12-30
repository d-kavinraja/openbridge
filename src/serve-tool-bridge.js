// OpenBridge serve-lane tool bridge.
//
// `opencode serve` only accepts a text prompt per session, but OpenCode v2
// exposes MCP servers to its agent as native tools. This module runs a small
// in-process MCP (stateless Streamable HTTP / legacy handshake) server that
// publishes the Claude Code client's own tool definitions to OpenCode. When
// OpenCode's model calls one of them (`tools/call`), the call is recorded and
// handed to the active Claude Code turn as a normal Anthropic `tool_use` block
// instead of being executed inside OpenCode; Claude Code keeps permission
// checks and execution, and the next turn continues with the tool_result.
//
// Nothing is ever executed here, and a tool call is only accepted for the
// session whose Claude Code request declared that tool. Every request must carry
// the bridge's own random token, which only the serve child's config receives.

import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { constantTimeEqual, isJsonContentType, isLoopbackHostHeader } from './request-guards.js';
import { VERSION } from './version.js';

export const SERVE_BRIDGE_SERVER_NAME = 'openbridge';
export const SERVE_BRIDGE_AGENT = 'openbridge';
export const DEFAULT_PENDING_TIMEOUT_MS = 120000;
export const MAX_RPC_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_CALLS = 64;
const SUPPORTED_PROTOCOL_VERSION = '2025-11-25';

// Built-in OpenCode action names verified with `opencode debug agents` (v2.6.7).
// Keep every non-interactive built-in at `ask` rather than `deny`: denying or
// omitting built-in tools causes OpenCode's free Zen tier to return a misleading
// FreeUsageLimitError. The serve loop auto-rejects these permission requests so
// they cannot execute inside OpenCode and still respects openbridge_* as the only
// allowed MCP action for the native bridge agent. Keep `question` denied so the
// headless question loop terminates cleanly.
export const OPENCODE_BUILTIN_TOOL_PERMISSIONS = [
  { action: 'execute', resource: '*', effect: 'deny' },
  { action: 'browser', resource: '*', effect: 'ask' },
  { action: 'changed-files', resource: '*', effect: 'ask' },
  { action: 'edit', resource: '*', effect: 'ask' },
  { action: 'external_directory', resource: '*', effect: 'ask' },
  { action: 'glob', resource: '*', effect: 'ask' },
  { action: 'grep', resource: '*', effect: 'ask' },
  { action: 'read', resource: '*', effect: 'ask' },
  { action: 'shell', resource: '*', effect: 'ask' },
  { action: 'skill', resource: '*', effect: 'ask' },
  { action: 'subagent', resource: '*', effect: 'ask' },
  { action: 'webfetch', resource: '*', effect: 'ask' },
  { action: 'websearch', resource: '*', effect: 'ask' },
  { action: 'question', resource: '*', effect: 'deny' },
  { action: `${SERVE_BRIDGE_SERVER_NAME}_*`, resource: '*', effect: 'allow' },
];

/** Convert Anthropic client tools into MCP tool definitions. */
export function serveBridgeTools(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const seen = new Set();
  const out = [];
  for (const tool of list) {
    if (!tool || typeof tool !== 'object') continue;
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof tool.description === 'string' ? tool.description : '';
    const schema =
      tool.input_schema && typeof tool.input_schema === 'object' && !Array.isArray(tool.input_schema)
        ? tool.input_schema
        : tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} };
    out.push({ name, description, inputSchema: schema });
  }
  return out;
}

/**
 * OpenCode configuration to merge into the serve child's environment: one
 * remote MCP server (this bridge) plus a hidden primary agent. Its permission
 * rules allow only the bridge tools and leave built-in OpenCode tools at `ask`,
 * which the serve loop rejects, so only Claude Code approves and runs tools.
 */
export function serveBridgeOpencodeConfig(bridgeUrl, bridgeToken = '') {
  return {
    mcp: {
      servers: {
        [SERVE_BRIDGE_SERVER_NAME]: {
          type: 'remote',
          url: bridgeUrl,
          ...(bridgeToken ? { headers: { Authorization: `Bearer ${bridgeToken}` } } : {}),
          oauth: false,
          protocol: 'legacy',
        },
      },
    },
    agents: {
      [SERVE_BRIDGE_AGENT]: {
        mode: 'primary',
        hidden: true,
        description: 'OpenBridge client-tool bridge agent',
        // Denying Code Mode (`execute`) lists MCP tools directly instead of
        // nesting them behind a code sandbox; `openbridge_*` is the only
        // action allowed without a prompt. Every built-in OpenCode tool stays
        // at the default `ask`, which the serve bridge auto-rejects (the call
        // never runs inside OpenCode) while keeping the built-in tool list in
        // the model request — OpenCode's free Zen tier refuses requests whose
        // tools omit the built-ins with a misleading FreeUsageLimitError.
        permissions: OPENCODE_BUILTIN_TOOL_PERMISSIONS,
      },
    },
  };
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function parseServeToolArguments(value) {
  let input = value;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { input = null; }
  }
  if (!isPlainObject(input)) {
    throw Object.assign(new TypeError('Tool arguments must be a JSON object'), { code: 'INVALID_TOOL_ARGUMENTS' });
  }
  return input;
}

/** Stable JSON encoding for tool inputs: object key order is normalized. */
export function stableStringifyToolInput(value) {
  const seen = new Set();
  const encode = (entry) => {
    if (typeof entry === 'bigint') return JSON.stringify(`${entry}n`);
    if (entry === null || typeof entry !== 'object') {
      if (typeof entry === 'number' && !Number.isFinite(entry)) return 'null';
      return JSON.stringify(entry) ?? 'null';
    }
    if (seen.has(entry)) return '"[cycle]"';
    seen.add(entry);
    try {
      if (Array.isArray(entry)) return `[${entry.map((item) => encode(item)).join(',')}]`;
      const parts = [];
      for (const key of Object.keys(entry).sort()) {
        if (entry[key] === undefined) continue;
        parts.push(`${JSON.stringify(key)}:${encode(entry[key])}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(entry);
    }
  };
  return encode(value);
}

/** Content identity of a logical tool call, independent of channel-assigned IDs. */
export function serveToolCallKey(call) {
  return `${String(call?.name || '')}\\u0000${stableStringifyToolInput(call?.input)}`;
}

/**
 * Merge bridge-channel and prompt-tag-channel calls into one emission list.
 * Bridge calls keep their order and IDs; a tag call is dropped when an
 * unconsumed bridge call has the same content key (multiset semantics, so
 * genuinely parallel identical calls are preserved).
 */
export function mergeServeToolCalls(primary = [], secondary = []) {
  const counts = new Map();
  const seenIds = new Set();
  for (const call of primary) {
    if (call?.id) seenIds.add(call.id);
    const key = serveToolCallKey(call);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const merged = [...primary];
  for (const call of secondary) {
    if (call?.id && seenIds.has(call.id)) continue;
    const key = serveToolCallKey(call);
    const remaining = counts.get(key) || 0;
    if (remaining > 0) {
      counts.set(key, remaining - 1);
      continue;
    }
    merged.push(call);
  }
  return merged;
}

/** Deep-merge two plain objects (arrays and scalars in `extra` win). */
function mergeConfig(base, extra) {
  if (!isPlainObject(base)) return extra;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const prev = out[key];
    out[key] = isPlainObject(prev) && isPlainObject(value) ? mergeConfig(prev, value) : value;
  }
  return out;
}

/**
 * Merge the bridge config into an existing OPENCODE_CONFIG_CONTENT value.
 * Returns { ok: true, content } or { ok: false, reason } when the existing
 * value is not a JSON object we can safely extend.
 */
export function mergeServeBridgeConfigContent(existing, bridgeUrl, extraConfig = null, bridgeToken = '') {
  let base = {};
  if (typeof existing === 'string' && existing.trim()) {
    try {
      const parsed = JSON.parse(existing);
      if (!isPlainObject(parsed)) return { ok: false, reason: 'OPENCODE_CONFIG_CONTENT is not a JSON object' };
      base = parsed;
    } catch {
      return { ok: false, reason: 'OPENCODE_CONFIG_CONTENT is not valid JSON' };
    }
  }
  const merged = mergeConfig(mergeConfig(base, extraConfig || {}), serveBridgeOpencodeConfig(bridgeUrl, bridgeToken));
  return { ok: true, content: JSON.stringify(merged) };
}

/**
 * Start the in-process MCP server for the serve tool bridge.
 * `ensureStarted()` is idempotent and resolves to the MCP URL. Clients must send
 * `token` as `Authorization: Bearer <token>`.
 */
export function createServeToolBridge({ log = () => {}, host = '127.0.0.1', pendingTimeoutMs = DEFAULT_PENDING_TIMEOUT_MS } = {}) {
  let server = null;
  let starting = null;
  let url = '';
  const token = randomBytes(32).toString('hex');
  /** sessionId -> { tools: Map<name, mcpTool>, onToolCall, pending: Map<response, { res, requestId, timer }> } */
  const sessions = new Map();

  const writeJson = (res, status, payload) => {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const respondResult = (res, id, result) => writeJson(res, 200, { jsonrpc: '2.0', id: id ?? null, result });
  const respondError = (res, id, code, message) => writeJson(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  const settlePending = (sessionId, text, isError) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    const entries = [...session.pending.entries()];
    session.pending.clear();
    for (const [, entry] of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.res.writableEnded || entry.res.destroyed) continue;
      respondResult(entry.res, entry.requestId, {
        content: [{ type: 'text', text }],
        isError: Boolean(isError),
      });
    }
  };

  const allTools = () => {
    const byName = new Map();
    for (const session of sessions.values()) {
      for (const [name, tool] of session.tools) if (!byName.has(name)) byName.set(name, tool);
    }
    return [...byName.values()];
  };

  const sessionIdFromMessage = (msg) => {
    const params = isPlainObject(msg?.params) ? msg.params : {};
    return typeof params._meta?.['ai.opencode/sessionID'] === 'string' ? params._meta['ai.opencode/sessionID'] : '';
  };

  /** Returns the tool definition if this session may call `name`. */
  const resolveTool = (session, name) => {
    if (!session || typeof name !== 'string' || !name) return null;
    const exact = session.tools.get(name);
    if (exact) return exact;
    // Tolerate case-only drift from a model (e.g. "bash" for "Bash").
    const lower = name.toLowerCase();
    for (const tool of session.tools.values()) {
      if (tool.name.toLowerCase() === lower) return tool;
    }
    // Match the tag lane: tolerate an `openbridge_`/`openbridge-` prefix.
    const stripped = lower.replace(/^openbridge[_:-]/, '');
    if (stripped !== lower) {
      for (const tool of session.tools.values()) {
        if (tool.name.toLowerCase() === stripped) return tool;
      }
    }
    return null;
  };

  const handleToolCall = (msg, res) => {
    const id = msg.id;
    const params = isPlainObject(msg.params) ? msg.params : {};
    const sessionId = sessionIdFromMessage(msg);
    const session = sessionId ? sessions.get(sessionId) : null;
    if (!session) {
      respondResult(res, id, {
        content: [{ type: 'text', text: 'OpenBridge: no active Claude Code request is attached to this session.' }],
        isError: true,
      });
      return;
    }
    const tool = resolveTool(session, params.name);
    if (!tool) {
      const available = [...session.tools.keys()].join(', ') || 'none';
      respondResult(res, id, {
        content: [{ type: 'text', text: `OpenBridge: tool "${String(params.name || '')}" is not available in this session (available: ${available}).` }],
        isError: true,
      });
      return;
    }
    if (session.pending.size >= MAX_PENDING_CALLS) {
      respondResult(res, id, {
        content: [{ type: 'text', text: `OpenBridge: too many pending tool calls for session (limit ${MAX_PENDING_CALLS}).` }],
        isError: true,
      });
      return;
    }
    let input;
    try {
      input = parseServeToolArguments(Object.hasOwn(params, 'arguments') ? params.arguments : {});
    } catch {
      respondResult(res, id, { content: [{ type: 'text', text: 'OpenBridge: tool arguments must be a JSON object.' }], isError: true });
      return;
    }
    const call = { id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`, name: tool.name, input };
    // A client can reuse a JSON-RPC id across simultaneous HTTP requests.
    const pendingKey = res;
    // Hold the MCP response until the OpenCode run is stopped for this turn:
    // Claude Code owns execution, so there is no real result to return here.
    const timer = setTimeout(() => {
      session.pending.delete(pendingKey);
      if (!res.writableEnded && !res.destroyed) {
        respondResult(res, id, {
          content: [{ type: 'text', text: 'OpenBridge: the Claude Code turn did not collect this tool call.' }],
          isError: true,
        });
      }
    }, pendingTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    session.pending.set(pendingKey, { res, requestId: id, timer });
    res.once('close', () => {
      if (session.pending.delete(pendingKey)) clearTimeout(timer);
    });
    try {
      session.onToolCall(call);
    } catch (err) {
      log(`[openbridge] serve tool bridge callback failed: ${err?.message || err}`);
      session.pending.delete(pendingKey);
      clearTimeout(timer);
      respondResult(res, id, {
        content: [{ type: 'text', text: 'OpenBridge: the tool bridge callback failed.' }],
        isError: true,
      });
    }
  };

  const handleRpc = (msg, res) => {
    if (!isPlainObject(msg) || typeof msg.method !== 'string') {
      respondError(res, msg?.id, -32600, 'Invalid Request');
      return;
    }
    const method = msg.method;
    if (method === 'initialize') {
      respondResult(res, msg.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVE_BRIDGE_SERVER_NAME, version: VERSION },
      });
      return;
    }
    // Notifications have no id and expect no JSON-RPC response body.
    if (method.startsWith('notifications/')) {
      res.writeHead(202, { 'content-length': '0' });
      res.end();
      return;
    }
    if (method === 'ping') {
      respondResult(res, msg.id, {});
      return;
    }
    if (method === 'tools/list') {
      const sessionId = sessionIdFromMessage(msg);
      const session = sessionId ? sessions.get(sessionId) : null;
      const hasSessionMetadata = isPlainObject(msg.params?._meta) && Object.hasOwn(msg.params._meta, 'ai.opencode/sessionID');
      const tools = hasSessionMetadata
        ? (session ? [...session.tools.values()] : [])
        : (sessions.size === 1 ? allTools() : []);
      respondResult(res, msg.id, { tools });
      return;
    }
    if (method === 'tools/call') {
      handleToolCall(msg, res);
      return;
    }
    if (method === 'resources/list') {
      respondResult(res, msg.id, { resources: [] });
      return;
    }
    if (method === 'resources/templates/list') {
      respondResult(res, msg.id, { resourceTemplates: [] });
      return;
    }
    if (method === 'prompts/list') {
      respondResult(res, msg.id, { prompts: [] });
      return;
    }
    respondError(res, msg.id, -32601, `Method not found: ${method}`);
  };

  /** Refuse a request before its body is read. Returns true when it was refused. */
  const refuse = (req, res) => {
    const reject = (status, error) => {
      writeJson(res, status, { error });
      req.resume();
      return true;
    };
    // Browsers send Origin with every POST. An MCP client outside one does not.
    if (req.headers.origin !== undefined) return reject(403, 'cross-origin requests are not allowed');
    if (!isLoopbackHostHeader(req.headers.host)) return reject(403, 'forbidden Host header');
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!constantTimeEqual(bearer, token)) return reject(401, 'missing or invalid bridge token');
    if (req.method === 'POST' && !isJsonContentType(req.headers['content-type'])) return reject(415, 'Content-Type must be application/json');
    return false;
  };

  const ensureStarted = () => {
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        let reqUrl = '';
        try {
          reqUrl = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        } catch {
          reqUrl = '';
        }
        if (reqUrl !== '/mcp') {
          writeJson(res, 404, { error: 'not found' });
          req.resume();
          return;
        }
        if (refuse(req, res)) return;
        if (req.method === 'GET' || req.method === 'DELETE') {
          // Streamable HTTP allows servers to decline the notification stream.
          res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
          res.end(JSON.stringify({ error: 'method not allowed' }));
          return;
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
          res.end('{}');
          return;
        }
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RPC_BODY_BYTES) {
            if (!res.writableEnded) {
              res.writeHead(413, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'payload too large' }));
            }
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            parsed = null;
          }
          if (Array.isArray(parsed)) {
            respondError(res, null, -32600, 'Batch requests are not supported');
            return;
          }
          if (!isPlainObject(parsed)) {
            respondError(res, null, -32700, 'Parse error');
            return;
          }
          handleRpc(parsed, res);
        });
        req.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
      });
      server.on('error', (err) => {
        starting = null;
        reject(err);
      });
      server.listen(0, host, () => {
        const addr = server.address();
        url = `http://${host}:${addr.port}/mcp`;
        resolve(url);
      });
    });
    return starting;
  };

  /**
   * Attach an OpenCode session (the id returned by POST /api/session) to one
   * Claude Code turn. `tools` are the Anthropic tools declared by that client
   * request; `onToolCall(call)` fires for every MCP tool call OpenCode makes
   * for this session. Returns detach() which settles any still-pending MCP
   * responses and removes the session.
   */
  const registerSession = (sessionId, { tools = [], onToolCall = () => {} } = {}) => {
    if (!sessionId) return () => {};
    if (sessions.has(sessionId)) settlePending(sessionId, 'OpenBridge: the session was restarted.', true);
    const map = new Map();
    for (const tool of serveBridgeTools(tools)) map.set(tool.name, tool);
    const registration = { tools: map, onToolCall, pending: new Map() };
    sessions.set(sessionId, registration);
    return () => {
      if (sessions.get(sessionId) !== registration) return;
      settlePending(sessionId, 'Tool call handed to the Claude Code client.', true);
      sessions.delete(sessionId);
    };
  };

  /** True when a bridge tool is available for at least one active session. */
  const hasTools = () => allTools().length > 0;

  const close = () =>
    new Promise((resolve) => {
      for (const sessionId of [...sessions.keys()]) settlePending(sessionId, 'OpenBridge is shutting down.', true);
      sessions.clear();
      if (!server) {
        starting = null;
        resolve();
        return;
      }
      const s = server;
      server = null;
      starting = null;
      try {
        s.close(() => resolve());
        s.closeAllConnections?.();
      } catch {
        resolve();
      }
    });

  return {
    get url() {
      return url;
    },
    token,
    ensureStarted,
    registerSession,
    hasTools,
    close,
  };
}

// src/protocols/index.js — Unified Hub-and-Spoke Protocol Registry & Dispatcher.

import {
  PROTOCOL_IDS,
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  extractTextFromParts,
  normalizeCanonicalUsage,
  normalizeProtocol,
  normalizeStopReason,
} from './ir.js';
import {
  foldMidConversationSystem,
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
} from './sanitize.js';
import {
  anthropicResponseToCanonical,
  anthropicToCanonical,
  canonicalToAnthropicRequest,
  canonicalToAnthropicResponse,
  createAnthropicStreamEmitter,
  parseAnthropicStreamToCanonical,
} from './anthropic.js';
import {
  canonicalToOpenaiChatRequest,
  canonicalToOpenaiChatResponse,
  createOpenaiChatStreamEmitter,
  openaiChatResponseToCanonical,
  openaiChatToCanonical,
  parseOpenaiChatStreamToCanonical,
} from './openai-chat.js';
import {
  canonicalToOpenaiResponsesRequest,
  canonicalToOpenaiResponsesResponse,
  createOpenaiResponsesStreamEmitter,
  createResponsesStateStore,
  openaiResponsesResponseToCanonical,
  openaiResponsesToCanonical,
  parseOpenaiResponsesStreamToCanonical,
} from './openai-responses.js';
import {
  canonicalToGeminiRequest,
  canonicalToGeminiResponse,
  createGeminiStreamEmitter,
  geminiResponseToCanonical,
  geminiToCanonical,
  parseGeminiStreamToCanonical,
} from './gemini.js';
import { clampEffort, isEffortError, normalizeEffort, parseSupportedEfforts } from './effort.js';
import { consumeSseStream, safeParseJsonObject } from './sse.js';
import { redactErrorText } from '../redact.js';

export {
  PROTOCOL_IDS,
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  createResponsesStateStore,
  extractTextFromParts,
  foldMidConversationSystem,
  normalizeCanonicalUsage,
  normalizeProtocol,
  normalizeStopReason,
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
  consumeSseStream,
  // Adapters
  anthropicToCanonical,
  canonicalToAnthropicRequest,
  anthropicResponseToCanonical,
  canonicalToAnthropicResponse,
  createAnthropicStreamEmitter,
  parseAnthropicStreamToCanonical,
  openaiChatToCanonical,
  canonicalToOpenaiChatRequest,
  openaiChatResponseToCanonical,
  canonicalToOpenaiChatResponse,
  createOpenaiChatStreamEmitter,
  parseOpenaiChatStreamToCanonical,
  openaiResponsesToCanonical,
  canonicalToOpenaiResponsesRequest,
  openaiResponsesResponseToCanonical,
  canonicalToOpenaiResponsesResponse,
  createOpenaiResponsesStreamEmitter,
  parseOpenaiResponsesStreamToCanonical,
  geminiToCanonical,
  canonicalToGeminiRequest,
  geminiResponseToCanonical,
  canonicalToGeminiResponse,
  createGeminiStreamEmitter,
  parseGeminiStreamToCanonical,
};

export const PROTOCOLS = Object.freeze({
  anthropic: {
    id: 'anthropic',
    toCanonicalRequest: (body) => anthropicToCanonical(body),
    fromCanonicalRequest: (req, opts) => canonicalToAnthropicRequest(req, opts),
    toCanonicalResponse: (resp) => anthropicResponseToCanonical(resp),
    fromCanonicalResponse: (resp, model) => canonicalToAnthropicResponse(resp, model),
    createStreamEmitter: (writeChunk, opts) => createAnthropicStreamEmitter(writeChunk, opts),
    parseStreamToCanonical: (readable, onEvent, opts) => parseAnthropicStreamToCanonical(readable, onEvent, opts),
  },
  'openai-chat': {
    id: 'openai-chat',
    toCanonicalRequest: (body) => openaiChatToCanonical(body),
    fromCanonicalRequest: (req, opts) => canonicalToOpenaiChatRequest(req, opts),
    toCanonicalResponse: (resp) => openaiChatResponseToCanonical(resp),
    fromCanonicalResponse: (resp, model) => canonicalToOpenaiChatResponse(resp, model),
    createStreamEmitter: (writeChunk, opts) => createOpenaiChatStreamEmitter(writeChunk, opts),
    parseStreamToCanonical: (readable, onEvent, opts) => parseOpenaiChatStreamToCanonical(readable, onEvent, opts),
  },
  'openai-responses': {
    id: 'openai-responses',
    toCanonicalRequest: (body, opts) => openaiResponsesToCanonical(body, opts),
    fromCanonicalRequest: (req, opts) => canonicalToOpenaiResponsesRequest(req, opts),
    toCanonicalResponse: (resp) => openaiResponsesResponseToCanonical(resp),
    fromCanonicalResponse: (resp, model, toolNames) => canonicalToOpenaiResponsesResponse(resp, model, toolNames),
    createStreamEmitter: (writeChunk, opts) => createOpenaiResponsesStreamEmitter(writeChunk, opts),
    parseStreamToCanonical: (readable, onEvent, opts) => parseOpenaiResponsesStreamToCanonical(readable, onEvent, opts),
  },
  gemini: {
    id: 'gemini',
    toCanonicalRequest: (body, opts) => geminiToCanonical(body, opts),
    fromCanonicalRequest: (req, opts) => canonicalToGeminiRequest(req, opts),
    toCanonicalResponse: (resp) => geminiResponseToCanonical(resp),
    fromCanonicalResponse: (resp, model) => canonicalToGeminiResponse(resp, model),
    createStreamEmitter: (writeChunk, opts) => createGeminiStreamEmitter(writeChunk, opts),
    parseStreamToCanonical: (readable, onEvent, opts) => parseGeminiStreamToCanonical(readable, onEvent, opts),
  },
});

// Effort levels each upstream model turned out to accept, learned from its own
// rejections. Keyed by provider object, so nothing outlives its session.
const learnedEfforts = new WeakMap();

const JSON_HDR = { 'Content-Type': 'application/json; charset=utf-8' };
const SSE_HDR = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
};

/** Format an error body native to the requesting harness protocol. */
export function formatProtocolError(protocol, status, message, type = 'api_error', code = null) {
  const proto = normalizeProtocol(protocol);
  const msg = redactErrorText(message || 'Request failed');
  if (proto === 'anthropic') {
    return { type: 'error', error: { type, message: msg } };
  }
  if (proto === 'gemini') {
    const code = Number(status) || 500;
    const gStatus = code === 401 ? 'UNAUTHENTICATED' : code === 403 ? 'PERMISSION_DENIED' : code === 404 ? 'NOT_FOUND' : code === 400 ? 'INVALID_ARGUMENT' : code === 429 ? 'RESOURCE_EXHAUSTED' : 'INTERNAL';
    return { error: { code, message: msg, status: gStatus } };
  }
  return { error: { message: msg, type, code } };
}

/** Write a protocol-native JSON error response safely. */
export function sendProtocolError(res, protocol, status, message, type = 'api_error', { retryable = true, code = null, extraHeaders = null } = {}) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  // The Anthropic and OpenAI SDKs honor this header.
  const baseHeaders = retryable ? JSON_HDR : { ...JSON_HDR, 'x-should-retry': 'false' };
  res.writeHead(status, extraHeaders ? { ...baseHeaders, ...extraHeaders } : baseHeaders);
  res.end(JSON.stringify(formatProtocolError(protocol, status, message, type, code)));
}

/** Build the upstream endpoint URL and headers for a given provider + protocol. */
export function buildUpstreamRequest(provider, targetProtocol, modelId, canonicalReq) {
  const proto = normalizeProtocol(targetProtocol);
  const baseUrl = String(provider?.baseUrl || '').replace(/\/+$/, '');
  const token = provider?.token || '';
  const headers = {
    'Content-Type': 'application/json',
    ...(provider?.headers && typeof provider.headers === 'object' ? provider.headers : {}),
  };

  if (proto === 'anthropic') {
    if (token) {
      if (provider?.authScheme === 'bearer') headers.Authorization = `Bearer ${token}`;
      else headers['x-api-key'] = token;
    }
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
    const url = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;
    return { url, headers, body: PROTOCOLS.anthropic.fromCanonicalRequest(canonicalReq, { model: modelId }) };
  }

  if (proto === 'openai-responses') {
    if (token) headers.Authorization = `Bearer ${token}`;
    const url = baseUrl.endsWith('/responses') ? baseUrl : `${baseUrl}/responses`;
    return { url, headers, body: PROTOCOLS['openai-responses'].fromCanonicalRequest(canonicalReq, { model: modelId }) };
  }

  if (proto === 'gemini') {
    const cleanModel = String(modelId || '').replace(/^models\//, '');
    const action = canonicalReq.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const prefix = baseUrl.includes('/v1beta') || baseUrl.includes('/v1/') ? baseUrl : `${baseUrl}/v1beta`;
    const url = `${prefix}/models/${encodeURIComponent(cleanModel).replace(/%2F/g, '/')}:${action}`;
    if (token) headers['x-goog-api-key'] = token;
    return { url, headers, body: PROTOCOLS.gemini.fromCanonicalRequest(canonicalReq, { model: cleanModel }) };
  }

  // Default: OpenAI Chat Completions
  if (token) headers.Authorization = `Bearer ${token}`;
  const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  return { url, headers, body: PROTOCOLS['openai-chat'].fromCanonicalRequest(canonicalReq, { model: modelId }) };
}

/** Collect canonical response parts from a stream accumulator for state storage. */
function createTurnAccumulator() {
  let text = '';
  const tools = new Map();
  const byKey = new Map();
  return {
    push(ev) {
      if (!ev) return;
      if (ev.type === 'text_delta' && ev.text) {
        text += ev.text;
      } else if (ev.type === 'tool_use_start') {
        const tool = { id: ev.id, name: ev.name || 'tool', args: '' };
        tools.set(tool, tool);
        // Deltas may carry only one of the two keys.
        if (ev.id) byKey.set(ev.id, tool);
        if (ev.index != null) byKey.set(ev.index, tool);
      } else if (ev.type === 'tool_use_delta') {
        const t = byKey.get(ev.id) || byKey.get(ev.index);
        if (t && ev.argumentsDelta) t.args += ev.argumentsDelta;
      }
    },
    toParts() {
      const parts = [];
      if (text) parts.push({ type: 'text', text });
      for (const t of tools.values()) {
        parts.push({ type: 'tool_use', id: t.id, name: t.name, input: safeParseJsonObject(t.args) });
      }
      return parts;
    },
  };
}

/** Emit a full CanonicalResponse through a stream emitter as synthetic SSE events. */
function emitCanonicalResponseAsStream(emitter, canonicalResp, { textSent = false } = {}) {
  if (!textSent) emitter.emit({ type: 'start', id: canonicalResp.id, model: canonicalResp.model, usage: canonicalResp.usage });
  let toolIdx = 0;
  for (const part of canonicalResp.content || []) {
    if (part.type === 'thinking' && part.text) {
      emitter.emit({ type: 'thinking_delta', text: part.text });
    } else if (part.type === 'text' && part.text) {
      if (!textSent) emitter.emit({ type: 'text_delta', text: part.text });
    } else if (part.type === 'tool_use') {
      const idx = toolIdx++;
      emitter.emit({ type: 'tool_use_start', index: idx, id: part.id, name: part.name });
      emitter.emit({ type: 'tool_use_delta', index: idx, id: part.id, argumentsDelta: JSON.stringify(safeParseJsonObject(part.input)) });
      emitter.emit({ type: 'tool_use_end', index: idx, id: part.id, name: part.name });
    }
  }
  emitter.emit({ type: 'done', stopReason: canonicalResp.stopReason, usage: canonicalResp.usage });
}

const RETRYABLE_NETWORK_CODES_LOCAL = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** Local mirror of the proxy classifier for fetch transport failures (#9). Exported for parity tests. */
export function isRetryableNetworkErrorLocal(err) {
  if (!err) return false;
  const codes = [err.code, err.cause?.code, err.causeCode].filter(Boolean);
  if (codes.some((code) => RETRYABLE_NETWORK_CODES_LOCAL.has(String(code)))) return true;
  if (err.name === 'AbortError') return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|network/i.test(`${err.message || ''} ${err.cause?.message || ''}`);
}

/**
 * End-to-end Hub-and-Spoke dispatcher:
 *   clientProtocol request -> CanonicalRequest -> targetProtocol upstream
 *   targetProtocol response/SSE -> CanonicalResponse/events -> clientProtocol response/SSE
 */
export async function dispatchUniversalRequest({
  clientProtocol,
  body,
  modelHint = '',
  servedModel = null,
  streamHint = null,
  route,
  provider,
  fetchImpl = fetch,
  stateStore = null,
  res,
  signal = null,
  attemptTimeout = null,
  deferError = false,
  log = () => {},
  keepAliveMs = 10000,
  effortOverride = null,
  onRetry = () => {},
  sessionId = null,
  clientCwd = null,
} = {}) {
  const inProto = normalizeProtocol(clientProtocol);
  const inAdapter = PROTOCOLS[inProto];
  // `signal` tracks downstream disconnect; the upstream attempt runs under
  // `attemptTimeout.signal` (overall request deadline) when supplied. When
  // `deferError` is set the caller owns error serialization so it can fail
  // over to another candidate route (#9).
  const requestSignal = attemptTimeout?.signal || signal;
  const failure = (status, message, type = 'api_error', extra = {}) => {
    const redacted = redactErrorText(message);
    if (!deferError) {
      sendProtocolError(res, inProto, status, redacted, type, {
        retryable: extra.retryable !== false,
        code: extra.code || null,
      });
    }
    return {
      ok: false,
      status,
      type,
      message: redacted,
      ...extra,
    };
  };
  if (!inAdapter) {
    sendProtocolError(res, inProto, 400, `Unsupported client protocol: ${clientProtocol}`, 'invalid_request_error');
    return { ok: false, status: 400 };
  }

  // No global "current" account. Capture the concrete route once per request.
  // A response id from one model must never replay its history on another.
  if (inProto === 'openai-responses' && stateStore) {
    const store = stateStore;
    const scope = JSON.stringify([route.provider, route.modelId]) + ':';
    stateStore = {
      get: id => store.get(scope + id),
      set: (id, messages) => store.set(scope + id, messages),
    };
  }
  const toolNames = new Map();
  const canonicalReq = inAdapter.toCanonicalRequest(body, {
    toolNames,
    stateStore,
    model: modelHint || body?.model || '',
    stream: streamHint !== null ? Boolean(streamHint) : Boolean(body?.stream),
  });
  // `openbridge --effort` wins over the client, whose own menu may stop lower.
  if (effortOverride) canonicalReq.effort = normalizeEffort(effortOverride);
  const wantStream = canonicalReq.stream;
  const displayModel = servedModel || canonicalReq.model || `${route.provider}/${route.modelId}`;

  // Custom / subprocess backend lane (e.g. claude-cli MCP tool-intercept).
  if (provider && typeof provider.invoke === 'function') {
    const responseId = createResponseId(inProto === 'openai-responses' ? 'resp' : 'msg');
    let emitter = null;
    let textSent = false;
    let keepAlive = null;
    let streamProgress = null;
    const openStream = () => {
      if (emitter || res.writableEnded || signal?.aborted) return;
      res.writeHead(200, SSE_HDR);
      res.flushHeaders?.();
      emitter = inAdapter.createStreamEmitter((chunk) => {
        if (!res.writableEnded) res.write(chunk);
      }, { model: displayModel, responseId, toolNames });
      // Streaming invoke lanes switch to idle-timeout semantics like fetch
      // SSE (#9 review): active streams are not cut by the attempt deadline.
      if (attemptTimeout && typeof attemptTimeout.startStream === 'function' && !streamProgress) {
        streamProgress = attemptTimeout.startStream();
      }
    };
    // A CLI can think for minutes. Fast failures still get a real HTTP status;
    // after that, open the stream so clients don't give up on a silent socket.
    // With deferError the caller owns the final error so it can fail over:
    // keepalives must not commit 200 headers before the outcome is known (#9).
    if (wantStream && !deferError) {
      keepAlive = setInterval(() => {
        openStream();
        // Google's SDK treats SSE comments as malformed chunks.
        if (inProto !== 'gemini' && !res.writableEnded && !signal?.aborted) res.write(': keepalive\n\n');
      }, keepAliveMs);
      keepAlive.unref?.();
    }
    try {
      const result = await provider.invoke({
        request: canonicalReq,
        modelId: route.modelId,
        signal: requestSignal,
        log,
        onRetry,
        sessionId,
        clientCwd,
        onText: wantStream ? (text) => {
          if (!text || signal?.aborted) return;
          openStream();
          if (!textSent) emitter?.emit({ type: 'start', id: responseId, model: displayModel });
          textSent = true;
          emitter?.emit({ type: 'text_delta', text });
          streamProgress?.(Buffer.from(text));
        } : null,
      });
      const canonicalResp = result?.content
        ? createCanonicalResponse({ ...result, model: result.model || displayModel })
        : createCanonicalResponse({ model: displayModel, content: [{ type: 'text', text: String(result?.text ?? '') }], usage: result?.usage });
      canonicalResp.id = responseId;

      if (signal?.aborted) return { ok: false, aborted: true };
      if (requestSignal?.aborted) {
        if (emitter) {
          emitter.emit({ type: 'error', errorType: 'api_error', message: 'Upstream request timed out' });
          if (!res.writableEnded) res.end();
        }
        return failure(504, 'Upstream request timed out', 'api_error', { retryable: true, timeout: true, transport: true });
      }
      if (inProto === 'openai-responses' && stateStore && body.store !== false) {
        stateStore.set(responseId, [
          ...canonicalReq.messages,
          { role: 'assistant', content: canonicalResp.content },
        ]);
      }

      if (wantStream) {
        openStream();
        emitCanonicalResponseAsStream(emitter, canonicalResp, { textSent });
        if (!res.writableEnded) res.end();
      } else {
        const outJson = inAdapter.fromCanonicalResponse(canonicalResp, displayModel, toolNames);
        res.writeHead(200, JSON_HDR);
        res.end(JSON.stringify(outJson));
      }
      return { ok: true, status: 200, usage: canonicalResp.usage };
    } catch (err) {
      if (signal?.aborted) return { ok: false, aborted: true };
      const timedOut = Boolean(requestSignal?.aborted);
      const status = timedOut ? 504 : err?.statusCode || 502;
      const message = redactErrorText(timedOut ? 'Upstream request timed out' : err?.message || 'Backend invocation failed');
      const type = timedOut ? 'api_error' : status === 429 ? 'rate_limit_error' : status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : 'api_error';
      if (emitter) {
        emitter.emit({ type: 'error', errorType: inProto === 'openai-responses' && err?.code === 'context_length_exceeded' ? err.code : type, message });
        if (!res.writableEnded) res.end();
      } else if (!deferError) {
        sendProtocolError(res, inProto, status, message, type, { retryable: err?.retryable !== false, code: status === 400 ? err?.code || null : null });
      }
      return {
        ok: false,
        status,
        type,
        message,
        error: err,
        retryable: timedOut ? true : err?.retryable !== false,
        timeout: timedOut,
        code: status === 400 ? err?.code || null : null,
      };
    } finally {
      clearInterval(keepAlive);
    }
  }

  const outProto = normalizeProtocol(provider?.compat || (provider?.nativeAnthropic ? 'anthropic' : 'openai-chat'));
  const outAdapter = PROTOCOLS[outProto] || PROTOCOLS['openai-chat'];
  const askedEffort = canonicalReq.effort;
  if (!learnedEfforts.has(provider)) learnedEfforts.set(provider, new Map());
  const learned = learnedEfforts.get(provider);
  if (learned.has(route.modelId)) canonicalReq.effort = clampEffort(askedEffort, learned.get(route.modelId));

  log(`[openbridge] universal ${inProto} -> ${outProto} (${route.provider}/${route.modelId}, stream=${wantStream})`);

  const send = () => {
    const upstream = buildUpstreamRequest(provider, outProto, route.modelId, canonicalReq);
    return fetchImpl(upstream.url, {
      method: 'POST',
      headers: upstream.headers,
      body: JSON.stringify(upstream.body),
      signal: requestSignal,
    });
  };
  const readError = async (response) => {
    let raw = '';
    try { raw = await response.text(); } catch { /* ignore */ }
    try {
      const j = JSON.parse(raw);
      return j?.error?.message || j?.message || raw;
    } catch {
      return raw;
    }
  };

  let upstreamRes;
  let parsedMsg = '';
  try {
    upstreamRes = await send();
    if (!upstreamRes.ok) parsedMsg = await readError(upstreamRes);
    if (upstreamRes.status === 400 && canonicalReq.effort && isEffortError(parsedMsg, canonicalReq.effort)) {
      // Step down to a level the model lists, or leave effort out altogether.
      const levels = parseSupportedEfforts(parsedMsg).filter(l => l !== canonicalReq.effort);
      canonicalReq.effort = clampEffort(askedEffort, levels);
      log(`[openbridge] ${route.provider}/${route.modelId} rejected effort "${askedEffort}", using ${canonicalReq.effort || 'its default'}`);
      onRetry('effort_rejected');
      upstreamRes = await send();
      if (upstreamRes.ok) learned.set(route.modelId, levels);
      else parsedMsg = await readError(upstreamRes);
    }
  } catch (err) {
    if (signal?.aborted) return { ok: false, aborted: true };
    const timedOut = Boolean(requestSignal?.aborted);
    if (timedOut) {
      return failure(504, 'Upstream request timed out', 'api_error', { error: err, retryable: true, timeout: true, transport: true });
    }
    const networkFailure = isRetryableNetworkErrorLocal(err);
    return failure(502, `Upstream request failed: ${err?.message || err}`, 'api_error', {
      error: err,
      retryable: networkFailure,
      networkFailure,
      transport: true,
    });
  }

  if (!upstreamRes.ok) {
    let status = upstreamRes.status;
    let type =
      status === 401 || status === 403
        ? 'authentication_error'
        : status === 429
          ? 'rate_limit_error'
          : status === 529
            ? 'overloaded_error'
            : status === 400 || status === 409
              ? 'invalid_request_error'
              : 'api_error';
    const message = parsedMsg || `Upstream returned HTTP ${status}`;
    const retryAfter = upstreamRes.headers && typeof upstreamRes.headers.get === 'function'
      ? upstreamRes.headers.get('retry-after')
      : null;
    const quotaRefusal = /freeusage|free usage limit|quotaexceeded|quota exceeded|only be used from within opencode/i.test(message);
    // Hard quota refusals surface as terminal 429s, never credential failures (#9).
    if (quotaRefusal) { status = 429; type = 'rate_limit_error'; }
    return failure(status, message, type, {
      retryAfter,
      quotaRefusal,
      authFailure: !quotaRefusal && (upstreamRes.status === 401 || upstreamRes.status === 403),
      retryable: quotaRefusal ? false : status === 401 || status === 403 || status === 429 || status === 529 || (status >= 500 && status <= 599),
    });
  }

  const responseId = inProto === 'openai-responses' ? createResponseId('resp') : null;

  if (!wantStream) {
    let json;
    try {
      json = await upstreamRes.json();
    } catch (err) {
      return failure(502, `Invalid JSON from upstream: ${err?.message || err}`, 'api_error', { error: err });
    }
    const canonicalResp = outAdapter.toCanonicalResponse(json);
    if (responseId) canonicalResp.id = responseId;
    if (inProto === 'openai-responses' && stateStore && body.store !== false) {
      stateStore.set(canonicalResp.id, [
        ...canonicalReq.messages,
        { role: 'assistant', content: canonicalResp.content },
      ]);
    }
    const outPayload = inAdapter.fromCanonicalResponse(canonicalResp, displayModel, toolNames);
    res.writeHead(200, JSON_HDR);
    res.end(JSON.stringify(outPayload));
    return { ok: true, status: 200, usage: canonicalResp.usage };
  }

  // Streaming path: parse upstream SSE -> emit client-native SSE.
  res.writeHead(200, SSE_HDR);
  const emitter = inAdapter.createStreamEmitter(
    (chunk) => {
      if (!res.writableEnded) res.write(chunk);
    },
    { model: displayModel, toolNames, ...(responseId ? { responseId } : {}) },
  );
  const acc = inProto === 'openai-responses' && stateStore && body.store !== false ? createTurnAccumulator() : null;
  let completed = false;
  let lastUsage = normalizeCanonicalUsage(null);
  let streamBody = upstreamRes.body;
  if (attemptTimeout && streamBody && typeof attemptTimeout.startStream === 'function') {
    const progress = attemptTimeout.startStream();
    streamBody = streamBody.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          progress(chunk);
          controller.enqueue(chunk);
        },
      }),
      { signal: requestSignal },
    );
  }

  try {
    await outAdapter.parseStreamToCanonical(
      streamBody,
      (ev) => {
        if (ev.type === 'done') completed = true;
        if (ev.type === 'error') completed = false;
        if (ev?.type === 'usage' && ev.usage) lastUsage = ev.usage;
        if (ev?.type === 'done' && ev.usage) lastUsage = ev.usage;
        acc?.push(ev);
        emitter.emit(ev.type === 'error' && ev.message ? { ...ev, message: redactErrorText(ev.message) } : ev);
      },
      { signal: requestSignal },
    );
  } catch (err) {
    if (!signal?.aborted) {
      emitter.emit({ type: 'error', errorType: 'api_error', message: redactErrorText(err?.message || 'Stream interrupted') });
    }
  } finally {
    if (completed && !signal?.aborted && acc && responseId && stateStore) {
      stateStore.set(responseId, [
        ...canonicalReq.messages,
        { role: 'assistant', content: acc.toParts() },
      ]);
    }
    if (!res.writableEnded) res.end();
  }
  return { ok: completed && !signal?.aborted, status: 200, usage: lastUsage };
}

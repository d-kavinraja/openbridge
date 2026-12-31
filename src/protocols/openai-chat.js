// src/protocols/openai-chat.js — OpenAI Chat Completions protocol adapter.

import {
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  normalizeCanonicalUsage,
  promptTokens,
  toOpenaiFinishReason,
} from './ir.js';
import { consumeSseStream, formatNamedSse, safeParseJsonObject } from './sse.js';
import {
  foldMidConversationSystem,
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
} from './sanitize.js';

/** Convert an OpenAI `/v1/chat/completions` request body into CanonicalRequest. */
export function openaiChatToCanonical(body = {}) {
  const systemParts = [];
  const messages = [];
  let seenNonSystem = false;

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractOpenaiText(msg.content);
      if (!seenNonSystem) {
        if (text) systemParts.push(text);
      } else if (text) {
        messages.push({ role: 'system', content: [{ type: 'text', text }] });
      }
      continue;
    }
    seenNonSystem = true;

    if (msg.role === 'tool') {
      const content = extractOpenaiText(msg.content);
      messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: normalizeToolCallId(msg.tool_call_id, 'openai-chat', messages.length),
            content,
          },
        ],
      });
      continue;
    }

    const parts = [];
    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ type: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push({ type: 'text', text: item.text });
        } else if (item.type === 'image_url' && item.image_url?.url) {
          const url = String(item.image_url.url);
          const dataMatch = url.match(/^data:([^;]+);base64,(.*)$/);
          if (dataMatch) {
            parts.push({ type: 'image', mediaType: dataMatch[1], data: dataMatch[2] });
          } else {
            parts.push({ type: 'image', url });
          }
        }
      }
    }
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
      parts.unshift({ type: 'thinking', text: msg.reasoning_content });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i++) {
        const tc = msg.tool_calls[i];
        if (!tc || typeof tc !== 'object') continue;
        parts.push({
          type: 'tool_use',
          id: normalizeToolCallId(tc.id, 'openai-chat', i),
          name: tc.function?.name || tc.name || 'tool',
          input: safeParseJsonObject(tc.function?.arguments ?? tc.arguments),
        });
      }
    }
    if (parts.length) {
      messages.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: parts });
    }
  }

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .map((t) => {
      const fn = t?.type === 'function' && t.function ? t.function : t;
      if (!fn?.name) return null;
      return {
        name: fn.name,
        description: typeof fn.description === 'string' ? fn.description : '',
        inputSchema: sanitizeJsonSchema(fn.parameters || { type: 'object', properties: {} }, 'openai-chat'),
      };
    })
    .filter(Boolean);

  let toolChoice = null;
  if (typeof body.tool_choice === 'string') {
    if (body.tool_choice === 'auto') toolChoice = { type: 'auto' };
    else if (body.tool_choice === 'required') toolChoice = { type: 'required' };
    else if (body.tool_choice === 'none') toolChoice = { type: 'none' };
  } else if (body.tool_choice?.type === 'function' && body.tool_choice.function?.name) {
    toolChoice = { type: 'tool', name: body.tool_choice.function.name };
  }

  return createCanonicalRequest({
    model: body.model || '',
    system: systemParts.join('\n\n'),
    messages,
    tools,
    toolChoice,
    maxTokens: body.max_completion_tokens ?? body.max_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    stopSequences: Array.isArray(body.stop) ? body.stop : typeof body.stop === 'string' ? [body.stop] : [],
    stream: Boolean(body.stream),
    effort: body.reasoning_effort ?? body.reasoning?.effort,
    originalProtocol: 'openai-chat',
  });
}

function extractOpenaiText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : String(content);
  return content
    .filter((p) => p && (p.type === 'text' || typeof p === 'string'))
    .map((p) => (typeof p === 'string' ? p : p.text || ''))
    .join('\n');
}

/** Convert a CanonicalRequest into an OpenAI `/v1/chat/completions` body. */
export function canonicalToOpenaiChatRequest(req, { model = null } = {}) {
  const folded = foldMidConversationSystem(req.messages || []);
  const messages = [];
  if (req.system) messages.push({ role: 'system', content: req.system });

  for (const msg of folded) {
    if (msg.role === 'system') continue;
    const contentParts = [];
    const toolCalls = [];
    const toolResults = [];
    let reasoning = '';

    for (const part of msg.content || []) {
      if (part.type === 'text') contentParts.push({ type: 'text', text: part.text || '' });
      else if (part.type === 'thinking') reasoning += part.text || '';
      else if (part.type === 'image') {
        const url = part.url || (part.data ? `data:${part.mediaType || 'image/png'};base64,${part.data}` : '');
        if (url) contentParts.push({ type: 'image_url', image_url: { url } });
      } else if (part.type === 'tool_use') {
        toolCalls.push({
          id: normalizeToolCallId(part.id, 'openai-chat', toolCalls.length),
          type: 'function',
          function: {
            name: sanitizeToolName(part.name),
            arguments: JSON.stringify(safeParseJsonObject(part.input)),
          },
        });
      } else if (part.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: normalizeToolCallId(part.toolCallId, 'openai-chat', toolResults.length),
          content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''),
        });
      }
    }

    if (toolResults.length) {
      messages.push(...toolResults);
      if (!contentParts.length) continue;
    }

    if (msg.role === 'assistant' && !toolResults.length) {
      const text = contentParts.map((part) => part.text).join('');
      const m = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
      if (reasoning) m.reasoning_content = reasoning;
      if (toolCalls.length) m.tool_calls = toolCalls;
      messages.push(m);
    } else {
      const content = contentParts.some((part) => part.type === 'image_url')
        ? contentParts
        : contentParts.map((part) => part.text).join('\n');
      messages.push({ role: 'user', content });
    }
  }

  const payload = {
    model: model || req.model,
    messages,
    stream: Boolean(req.stream),
  };
  if (req.effort) payload.reasoning_effort = req.effort;
  if (req.maxTokens) payload.max_tokens = req.maxTokens;
  if (req.temperature !== null && req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.topP !== null && req.topP !== undefined) payload.top_p = req.topP;
  if (Array.isArray(req.stopSequences) && req.stopSequences.length) payload.stop = req.stopSequences;
  if (Array.isArray(req.tools) && req.tools.length) {
    payload.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: sanitizeToolName(t.name),
        description: t.description || '',
        parameters: sanitizeJsonSchema(t.inputSchema, 'openai-chat'),
      },
    }));
  }
  if (req.toolChoice) {
    if (req.toolChoice.type === 'auto') payload.tool_choice = 'auto';
    else if (req.toolChoice.type === 'required') payload.tool_choice = 'required';
    else if (req.toolChoice.type === 'none') payload.tool_choice = 'none';
    else if (req.toolChoice.type === 'tool' && req.toolChoice.name) {
      payload.tool_choice = { type: 'function', function: { name: sanitizeToolName(req.toolChoice.name) } };
    }
  }
  if (req.stream) payload.stream_options = { include_usage: true };
  return stripUnsupportedParams(payload, 'openai-chat');
}

/** Convert an OpenAI Chat Completions JSON response into CanonicalResponse. */
export function openaiChatResponseToCanonical(resp = {}) {
  const choice = Array.isArray(resp.choices) ? resp.choices[0] : null;
  const msg = choice?.message || {};
  const content = [];
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', text: msg.reasoning_content });
  }
  if (typeof msg.content === 'string' && msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i];
      if (!tc) continue;
      content.push({
        type: 'tool_use',
        id: normalizeToolCallId(tc.id, 'openai-chat', i),
        name: tc.function?.name || tc.name || 'tool',
        input: safeParseJsonObject(tc.function?.arguments ?? tc.arguments),
      });
    }
  }
  return createCanonicalResponse({
    id: resp.id || createResponseId('chatcmpl'),
    model: resp.model || '',
    content,
    stopReason: choice?.finish_reason || (content.some((p) => p.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    usage: resp.usage,
  });
}

/** Convert a CanonicalResponse into an OpenAI Chat Completions JSON response. */
export function canonicalToOpenaiChatResponse(resp, servedModel = null) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const part of resp.content || []) {
    if (part.type === 'text') text += part.text || '';
    else if (part.type === 'thinking') reasoning += part.text || '';
    else if (part.type === 'tool_use') {
      toolCalls.push({
        id: normalizeToolCallId(part.id, 'openai-chat', toolCalls.length),
        type: 'function',
        function: {
          name: part.name || 'tool',
          arguments: JSON.stringify(safeParseJsonObject(part.input)),
        },
      });
    }
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  const usage = normalizeCanonicalUsage(resp.usage);
  return {
    id: resp.id?.startsWith('chatcmpl') ? resp.id : createResponseId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: servedModel || resp.model || 'unknown',
    choices: [
      {
        index: 0,
        message,
        finish_reason: toOpenaiFinishReason(resp.stopReason),
      },
    ],
    usage: {
      prompt_tokens: promptTokens(usage),
      completion_tokens: usage.outputTokens,
      total_tokens: promptTokens(usage) + usage.outputTokens,
    },
  };
}

/** Emit OpenAI Chat Completions SSE chunks from canonical stream events. */
export function createOpenaiChatStreamEmitter(writeChunk, { model = 'unknown', responseId = null } = {}) {
  const id = responseId && responseId.startsWith('chatcmpl') ? responseId : createResponseId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let toolIndex = 0;
  const toolIndexes = new Map();
  let lastUsage = normalizeCanonicalUsage(null);
  let finished = false;

  const chunk = (delta, finishReason = null, usage = undefined) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  const ensureRole = () => {
    if (sentRole) return;
    sentRole = true;
    writeChunk(formatNamedSse(null, chunk({ role: 'assistant' })));
  };

  return {
    emit(ev) {
      if (finished || !ev) return;
      if (ev.type === 'start') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureRole();
      } else if (ev.type === 'thinking_delta') {
        if (!ev.text) return;
        ensureRole();
        writeChunk(formatNamedSse(null, chunk({ reasoning_content: ev.text })));
      } else if (ev.type === 'text_delta') {
        if (!ev.text) return;
        ensureRole();
        writeChunk(formatNamedSse(null, chunk({ content: ev.text })));
      } else if (ev.type === 'tool_use_start') {
        ensureRole();
        const idx = toolIndex++;
        const toolId = normalizeToolCallId(ev.id, 'openai-chat', idx);
        toolIndexes.set(ev.id || ev.index || toolId, idx);
        writeChunk(
          formatNamedSse(
            null,
            chunk({
              tool_calls: [
                {
                  index: idx,
                  id: toolId,
                  type: 'function',
                  function: { name: ev.name || 'tool', arguments: '' },
                },
              ],
            }),
          ),
        );
      } else if (ev.type === 'tool_use_delta') {
        if (!ev.argumentsDelta) return;
        const idx = toolIndexes.get(ev.id || ev.index) ?? Math.max(0, toolIndex - 1);
        writeChunk(
          formatNamedSse(
            null,
            chunk({
              tool_calls: [{ index: idx, function: { arguments: ev.argumentsDelta } }],
            }),
          ),
        );
      } else if (ev.type === 'usage') {
        lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
      } else if (ev.type === 'done') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureRole();
        finished = true;
        writeChunk(
          formatNamedSse(
            null,
            chunk({}, toOpenaiFinishReason(ev.stopReason), {
              prompt_tokens: promptTokens(lastUsage),
              completion_tokens: lastUsage.outputTokens,
              total_tokens: promptTokens(lastUsage) + lastUsage.outputTokens,
            }),
          ),
        );
        writeChunk('data: [DONE]\n\n');
      } else if (ev.type === 'error') {
        finished = true;
        writeChunk(
          formatNamedSse(null, {
            error: { message: ev.message || 'Stream error', type: ev.errorType || 'api_error' },
          }),
        );
        writeChunk('data: [DONE]\n\n');
      }
    },
  };
}

/** Parse an OpenAI Chat Completions SSE stream into canonical stream events. */
export async function parseOpenaiChatStreamToCanonical(readable, onEvent, { signal = null } = {}) {
  const tools = new Map();
  let started = false;
  let rawUsage = {};
  let usage = normalizeCanonicalUsage(rawUsage);
  let stopReason = null;
  let sawDone = false;

  await consumeSseStream(
    readable,
    ({ data }) => {
      if (sawDone || !data) return;
      if (data === '[DONE]') {
        sawDone = true;
        for (const t of tools.values()) {
          onEvent({ type: 'tool_use_end', index: t.index, id: t.id, name: t.name });
        }
        tools.clear();
        onEvent({ type: 'done', stopReason: stopReason || 'end_turn', usage });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (parsed?.error) {
        sawDone = true;
        const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
        onEvent({
          type: 'error',
          errorType: 'api_error',
          message: typeof message === 'string' && message ? message : 'OpenAI Chat stream error',
        });
        return;
      }
      if (!started) {
        started = true;
        onEvent({ type: 'start', id: parsed.id, model: parsed.model, usage });
      }
      if (parsed.usage) {
        rawUsage = { ...rawUsage, ...parsed.usage };
        usage = normalizeCanonicalUsage(rawUsage);
        onEvent({ type: 'usage', usage });
      }
      const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
      if (!choice) return;
      const delta = choice.delta || {};
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        onEvent({ type: 'thinking_delta', text: delta.reasoning_content });
      }
      if (typeof delta.content === 'string' && delta.content) {
        onEvent({ type: 'text_delta', text: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          let entry = tools.get(idx);
          if (!entry) {
            entry = {
              index: idx,
              id: normalizeToolCallId(tc.id, 'openai-chat', idx),
              name: tc.function?.name || 'tool',
              emittedStart: false,
            };
            tools.set(idx, entry);
          } else {
            if (tc.id && !entry.emittedStart) entry.id = normalizeToolCallId(tc.id, 'openai-chat', idx);
            if (tc.function?.name && !entry.emittedStart) entry.name = tc.function.name;
          }
          if (!entry.emittedStart && entry.name) {
            entry.emittedStart = true;
            onEvent({ type: 'tool_use_start', index: idx, id: entry.id, name: entry.name });
          }
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length) {
            onEvent({
              type: 'tool_use_delta',
              index: idx,
              id: entry.id,
              argumentsDelta: tc.function.arguments,
            });
          }
        }
      }
      if (choice.finish_reason) {
        stopReason = choice.finish_reason;
      }
    },
    { signal },
  );

  if (!sawDone && !signal?.aborted) {
    // Some providers omit [DONE] after finish_reason. A bare EOF is not a finish.
    if (!stopReason) {
      onEvent({ type: 'error', errorType: 'api_error', message: 'OpenAI Chat stream ended without a terminal event' });
      return;
    }
    for (const t of tools.values()) {
      onEvent({ type: 'tool_use_end', index: t.index, id: t.id, name: t.name });
    }
    onEvent({ type: 'done', stopReason, usage });
  }
}

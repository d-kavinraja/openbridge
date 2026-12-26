// src/protocols/anthropic.js — Anthropic Messages protocol adapter.

import {
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  normalizeCanonicalUsage,
  toAnthropicStopReason,
} from './ir.js';
import { clampEffort, effortFromBudget } from './effort.js';
import { consumeSseStream, formatNamedSse, safeParseJsonObject } from './sse.js';
import {
  foldMidConversationSystem,
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
} from './sanitize.js';

/** Convert an Anthropic `/v1/messages` request body into CanonicalRequest. */
export function anthropicToCanonical(body = {}) {
  const systemParts = [];
  if (typeof body.system === 'string' && body.system.trim()) {
    systemParts.push(body.system);
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (typeof block === 'string') systemParts.push(block);
      else if (block && block.type === 'text' && typeof block.text === 'string') systemParts.push(block.text);
    }
  }

  const messages = [];
  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : msg.role === 'system' ? 'system' : 'user';
    const parts = [];
    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ type: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          parts.push({
            type: 'thinking',
            text: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          });
        } else if (block.type === 'image' && block.source) {
          parts.push({
            type: 'image',
            mediaType: block.source.media_type || 'image/png',
            data: block.source.data || '',
            url: block.source.url || null,
          });
        } else if (block.type === 'tool_use') {
          parts.push({
            type: 'tool_use',
            id: normalizeToolCallId(block.id, 'anthropic', parts.length),
            name: block.name || 'tool',
            input: safeParseJsonObject(block.input),
          });
        } else if (block.type === 'tool_result') {
          let resultText = '';
          if (typeof block.content === 'string') {
            resultText = block.content;
          } else if (Array.isArray(block.content)) {
            resultText = block.content
              .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
              .map((c) => c.text)
              .join('\n');
          } else if (block.content !== undefined && block.content !== null) {
            resultText = JSON.stringify(block.content);
          }
          parts.push({
            type: 'tool_result',
            toolCallId: normalizeToolCallId(block.tool_use_id, 'anthropic', parts.length),
            content: resultText,
            isError: Boolean(block.is_error),
          });
        }
      }
    }
    if (parts.length) messages.push({ role, content: parts });
  }

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((t) => t && t.name)
    .map((t) => ({
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: sanitizeJsonSchema(t.input_schema || { type: 'object', properties: {} }, 'anthropic'),
    }));

  let toolChoice = null;
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    if (body.tool_choice.type === 'auto') toolChoice = { type: 'auto' };
    else if (body.tool_choice.type === 'any') toolChoice = { type: 'required' };
    else if (body.tool_choice.type === 'none') toolChoice = { type: 'none' };
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      toolChoice = { type: 'tool', name: body.tool_choice.name };
    }
  }

  return createCanonicalRequest({
    model: body.model || '',
    system: systemParts.join('\n\n'),
    messages,
    tools,
    toolChoice,
    maxTokens: body.max_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    stopSequences: body.stop_sequences,
    stream: Boolean(body.stream),
    thinking: body.thinking && typeof body.thinking === 'object' ? body.thinking : null,
    effort: body.output_config?.effort
      ?? (body.thinking?.type === 'disabled' ? 'none' : effortFromBudget(body.thinking?.budget_tokens)),
    metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
    originalProtocol: 'anthropic',
  });
}

/** Convert a CanonicalRequest into an Anthropic `/v1/messages` request body. */
export function canonicalToAnthropicRequest(req, { model = null } = {}) {
  const folded = foldMidConversationSystem(req.messages || []);
  const messages = [];
  for (const msg of folded) {
    if (msg.role === 'system') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = [];
    for (const part of msg.content || []) {
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text || '' });
      } else if (part.type === 'thinking') {
        if (part.signature) {
          blocks.push({ type: 'thinking', thinking: part.text || '', signature: part.signature });
        }
      } else if (part.type === 'image') {
        if (part.data) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: part.mediaType || 'image/png', data: part.data },
          });
        } else if (part.url) {
          blocks.push({ type: 'image', source: { type: 'url', url: part.url } });
        }
      } else if (part.type === 'tool_use') {
        blocks.push({
          type: 'tool_use',
          id: normalizeToolCallId(part.id, 'anthropic', blocks.length),
          name: sanitizeToolName(part.name),
          input: safeParseJsonObject(part.input),
        });
      } else if (part.type === 'tool_result') {
        blocks.push({
          type: 'tool_result',
          tool_use_id: normalizeToolCallId(part.toolCallId, 'anthropic', blocks.length),
          content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''),
          ...(part.isError ? { is_error: true } : {}),
        });
      }
    }
    if (!blocks.length) continue;
    // Merge adjacent same-role turns (Anthropic enforces strict alternation).
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) prev.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }

  const payload = {
    model: model || req.model,
    // Codex and Gemini clients never set a limit; a low one cuts off file writes.
    max_tokens: req.maxTokens || 32000,
    messages,
    stream: Boolean(req.stream),
  };
  if (req.system) payload.system = req.system;
  const level = clampEffort(req.effort, ['low', 'medium', 'high', 'xhigh', 'max']);
  if (level) payload.output_config = { effort: level };
  if (req.temperature !== null && req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.topP !== null && req.topP !== undefined) payload.top_p = req.topP;
  if (Array.isArray(req.stopSequences) && req.stopSequences.length) payload.stop_sequences = req.stopSequences;
  if (Array.isArray(req.tools) && req.tools.length) {
    payload.tools = req.tools.map((t) => ({
      name: sanitizeToolName(t.name),
      description: t.description || '',
      input_schema: sanitizeJsonSchema(t.inputSchema, 'anthropic'),
    }));
  }
  if (req.toolChoice) {
    if (req.toolChoice.type === 'auto') payload.tool_choice = { type: 'auto' };
    else if (req.toolChoice.type === 'required') payload.tool_choice = { type: 'any' };
    else if (req.toolChoice.type === 'none') payload.tool_choice = { type: 'none' };
    else if (req.toolChoice.type === 'tool' && req.toolChoice.name) {
      payload.tool_choice = { type: 'tool', name: sanitizeToolName(req.toolChoice.name) };
    }
  }
  return stripUnsupportedParams(payload, 'anthropic');
}

/** Convert an Anthropic Messages JSON response into CanonicalResponse. */
export function anthropicResponseToCanonical(resp = {}) {
  const content = [];
  for (const block of Array.isArray(resp.content) ? resp.content : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text || '' });
    } else if (block.type === 'thinking') {
      content.push({
        type: 'thinking',
        text: block.thinking || '',
        ...(block.signature ? { signature: block.signature } : {}),
      });
    } else if (block.type === 'tool_use') {
      content.push({
        type: 'tool_use',
        id: normalizeToolCallId(block.id, 'anthropic', content.length),
        name: block.name || 'tool',
        input: safeParseJsonObject(block.input),
      });
    }
  }
  return createCanonicalResponse({
    id: resp.id || createResponseId('msg'),
    model: resp.model || '',
    content,
    stopReason: resp.stop_reason || (content.some((p) => p.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    usage: resp.usage,
  });
}

/** Convert a CanonicalResponse into an Anthropic Messages JSON response. */
export function canonicalToAnthropicResponse(resp, servedModel = null) {
  const content = [];
  for (const part of resp.content || []) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text || '' });
    } else if (part.type === 'thinking') {
      content.push({
        type: 'thinking',
        thinking: part.text || '',
        ...(part.signature ? { signature: part.signature } : {}),
      });
    } else if (part.type === 'tool_use') {
      content.push({
        type: 'tool_use',
        id: normalizeToolCallId(part.id, 'anthropic', content.length),
        name: part.name || 'tool',
        input: safeParseJsonObject(part.input),
      });
    }
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  const usage = normalizeCanonicalUsage(resp.usage);
  return {
    id: resp.id?.startsWith('msg_') ? resp.id : createResponseId('msg'),
    type: 'message',
    role: 'assistant',
    model: servedModel || resp.model || 'unknown',
    content,
    stop_reason: toAnthropicStopReason(resp.stopReason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      ...(usage.cacheReadTokens ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
    },
  };
}

/** Emit Anthropic Messages SSE events from canonical stream events. */
export function createAnthropicStreamEmitter(writeChunk, { model = 'unknown', responseId = null } = {}) {
  const id = responseId && responseId.startsWith('msg_') ? responseId : createResponseId('msg');
  let started = false;
  let nextIndex = 0;
  let openBlockIndex = null;
  let openBlockType = null;
  const toolBlocks = new Map();
  let lastUsage = normalizeCanonicalUsage(null);
  let finished = false;

  const ensureStart = () => {
    if (started) return;
    started = true;
    writeChunk(
      formatNamedSse('message_start', {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: lastUsage.inputTokens,
            output_tokens: lastUsage.outputTokens,
          },
        },
      }),
    );
  };

  const closeOpenBlock = () => {
    if (openBlockIndex === null) return;
    writeChunk(formatNamedSse('content_block_stop', { type: 'content_block_stop', index: openBlockIndex }));
    openBlockIndex = null;
    openBlockType = null;
  };

  return {
    emit(ev) {
      if (finished || !ev) return;
      if (ev.type === 'start') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureStart();
      } else if (ev.type === 'thinking_delta') {
        if (!ev.text) return;
        ensureStart();
        if (openBlockType !== 'thinking') {
          closeOpenBlock();
          openBlockIndex = nextIndex++;
          openBlockType = 'thinking';
          writeChunk(
            formatNamedSse('content_block_start', {
              type: 'content_block_start',
              index: openBlockIndex,
              content_block: { type: 'thinking', thinking: '' },
            }),
          );
        }
        writeChunk(
          formatNamedSse('content_block_delta', {
            type: 'content_block_delta',
            index: openBlockIndex,
            delta: { type: 'thinking_delta', thinking: ev.text },
          }),
        );
      } else if (ev.type === 'text_delta') {
        if (!ev.text) return;
        ensureStart();
        if (openBlockType !== 'text') {
          closeOpenBlock();
          openBlockIndex = nextIndex++;
          openBlockType = 'text';
          writeChunk(
            formatNamedSse('content_block_start', {
              type: 'content_block_start',
              index: openBlockIndex,
              content_block: { type: 'text', text: '' },
            }),
          );
        }
        writeChunk(
          formatNamedSse('content_block_delta', {
            type: 'content_block_delta',
            index: openBlockIndex,
            delta: { type: 'text_delta', text: ev.text },
          }),
        );
      } else if (ev.type === 'tool_use_start') {
        ensureStart();
        closeOpenBlock();
        const blockIndex = nextIndex++;
        const toolId = normalizeToolCallId(ev.id, 'anthropic', blockIndex);
        toolBlocks.set(ev.id || ev.index || toolId, blockIndex);
        openBlockIndex = blockIndex;
        openBlockType = 'tool_use';
        writeChunk(
          formatNamedSse('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'tool_use', id: toolId, name: ev.name || 'tool', input: {} },
          }),
        );
      } else if (ev.type === 'tool_use_delta') {
        const key = ev.id || ev.index;
        const blockIndex = toolBlocks.get(key) ?? openBlockIndex;
        if (blockIndex === null || !ev.argumentsDelta) return;
        writeChunk(
          formatNamedSse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: ev.argumentsDelta },
          }),
        );
      } else if (ev.type === 'tool_use_end') {
        const key = ev.id || ev.index;
        const blockIndex = toolBlocks.get(key);
        if (blockIndex !== undefined && blockIndex === openBlockIndex) {
          closeOpenBlock();
        }
      } else if (ev.type === 'usage') {
        lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
      } else if (ev.type === 'done') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureStart();
        closeOpenBlock();
        finished = true;
        writeChunk(
          formatNamedSse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: toAnthropicStopReason(ev.stopReason), stop_sequence: null },
            usage: { output_tokens: lastUsage.outputTokens },
          }),
        );
        writeChunk(formatNamedSse('message_stop', { type: 'message_stop' }));
      } else if (ev.type === 'error') {
        ensureStart();
        closeOpenBlock();
        finished = true;
        writeChunk(
          formatNamedSse('error', {
            type: 'error',
            error: { type: ev.errorType || 'api_error', message: ev.message || 'Stream error' },
          }),
        );
        writeChunk(formatNamedSse('message_stop', { type: 'message_stop' }));
      }
    },
  };
}

/** Parse an Anthropic Messages SSE stream into canonical stream events. */
export async function parseAnthropicStreamToCanonical(readable, onEvent, { signal = null } = {}) {
  const blocks = new Map();
  let usage = normalizeCanonicalUsage(null);
  let stopReason = 'end_turn';
  let sawStop = false;

  await consumeSseStream(
    readable,
    ({ event, data }) => {
      if (!data || data === '[DONE]') return;
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const type = parsed.type || event;
      if (type === 'message_start') {
        if (parsed.message?.usage) usage = { ...usage, ...normalizeCanonicalUsage(parsed.message.usage) };
        onEvent({ type: 'start', id: parsed.message?.id, model: parsed.message?.model, usage });
      } else if (type === 'content_block_start') {
        const cb = parsed.content_block || {};
        blocks.set(parsed.index, cb);
        if (cb.type === 'tool_use') {
          onEvent({
            type: 'tool_use_start',
            index: parsed.index,
            id: normalizeToolCallId(cb.id, 'anthropic', parsed.index),
            name: cb.name || 'tool',
          });
        }
      } else if (type === 'content_block_delta') {
        const delta = parsed.delta || {};
        const cb = blocks.get(parsed.index);
        if (delta.type === 'text_delta' && delta.text) {
          onEvent({ type: 'text_delta', text: delta.text });
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          onEvent({ type: 'thinking_delta', text: delta.thinking });
        } else if (delta.type === 'signature_delta' && delta.signature) {
          onEvent({ type: 'thinking_signature', signature: delta.signature });
        } else if (delta.type === 'input_json_delta' && delta.partial_json !== undefined) {
          onEvent({
            type: 'tool_use_delta',
            index: parsed.index,
            id: cb?.id ? normalizeToolCallId(cb.id, 'anthropic', parsed.index) : undefined,
            argumentsDelta: delta.partial_json,
          });
        }
      } else if (type === 'content_block_stop') {
        const cb = blocks.get(parsed.index);
        if (cb?.type === 'tool_use') {
          onEvent({
            type: 'tool_use_end',
            index: parsed.index,
            id: normalizeToolCallId(cb.id, 'anthropic', parsed.index),
            name: cb.name || 'tool',
          });
        }
        blocks.delete(parsed.index);
      } else if (type === 'message_delta') {
        if (parsed.usage) {
          const nu = normalizeCanonicalUsage(parsed.usage);
          usage = {
            ...usage,
            ...(parsed.usage.output_tokens !== undefined ? { outputTokens: nu.outputTokens } : {}),
            ...(parsed.usage.input_tokens !== undefined ? { inputTokens: nu.inputTokens } : {}),
          };
          onEvent({ type: 'usage', usage });
        }
        if (parsed.delta?.stop_reason) stopReason = parsed.delta.stop_reason;
      } else if (type === 'message_stop') {
        sawStop = true;
        onEvent({ type: 'done', stopReason, usage });
      } else if (type === 'error') {
        sawStop = true;
        onEvent({
          type: 'error',
          errorType: parsed.error?.type || 'api_error',
          message: parsed.error?.message || 'Anthropic stream error',
        });
      }
    },
    { signal },
  );

  if (!sawStop) {
    onEvent({ type: 'done', stopReason, usage });
  }
}

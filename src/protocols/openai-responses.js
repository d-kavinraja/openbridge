// src/protocols/openai-responses.js — OpenAI Responses API adapter (Codex CLI).
//
// Includes a lightweight in-memory LRU/TTL state store so Codex CLI's
// `previous_response_id` works seamlessly against stateless backends
// (Anthropic, Gemini, OpenAI Chat, Ollama, OpenCode).

import {
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  normalizeCanonicalUsage,
} from './ir.js';
import { consumeSseStream, formatNamedSse, safeParseJsonObject } from './sse.js';
import {
  foldMidConversationSystem,
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
} from './sanitize.js';

/** In-memory LRU + TTL store mapping response_id -> canonical message history. */
export function createResponsesStateStore({ maxEntries = 200, ttlMs = 3600000 } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new RangeError('Invalid Responses history limits');
  }
  const entries = new Map();

  const prune = (now = Date.now()) => {
    for (const [key, val] of entries) {
      if (now - val.updatedAt > ttlMs) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    get(id) {
      if (!id || !entries.has(id)) return null;
      const entry = entries.get(id);
      if (Date.now() - entry.updatedAt > ttlMs) {
        entries.delete(id);
        return null;
      }
      // Refresh LRU order.
      entries.delete(id);
      entry.updatedAt = Date.now();
      entries.set(id, entry);
      return structuredClone(entry.messages);
    },
    set(id, messages) {
      if (!id || !Array.isArray(messages)) return;
      entries.delete(id);
      entries.set(id, {
        updatedAt: Date.now(),
        messages: structuredClone(messages.map((m) => ({
          role: m.role,
          content: Array.isArray(m.content) ? m.content : [],
        }))),
      });
      prune();
    },
    get size() {
      prune();
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}

/** Tool output is a string or a list of content parts. */
function toolOutputText(output) {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return JSON.stringify(output ?? '');
  return output.map((part) => {
    if (typeof part?.text === 'string') return part.text;
    return part?.type === 'input_image' ? '[image output omitted]' : JSON.stringify(part);
  }).join('\n');
}

/** Convert an OpenAI `/v1/responses` request body into CanonicalRequest. */
export function openaiResponsesToCanonical(body = {}, { stateStore = null, toolNames = new Map() } = {}) {
  // Codex groups MCP tools under namespaces. Flat upstreams need a unique
  // function name, while Codex needs both fields back on every output item.
  const flattenName = (namespace, name) => {
    if (!namespace) return name;
    const flat = sanitizeToolName(namespace + '__' + name);
    toolNames.set(flat, { namespace, name });
    return flat;
  };
  // Freeform ("custom") tools take raw text, not JSON. Other protocols only have
  // JSON functions, so carry the text in one `input` field and unwrap it later.
  const customName = (namespace, name) => {
    const flat = flattenName(namespace, name);
    toolNames.set(flat, { ...(namespace ? { namespace } : {}), name, custom: true });
    return flat;
  };
  const systemParts = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    systemParts.push(body.instructions);
  }

  const messages = [];
  const rawTools = Array.isArray(body.tools) ? [...body.tools] : [];
  if (body.previous_response_id && stateStore) {
    const prior = stateStore.get(body.previous_response_id);
    if (!prior) throw Object.assign(new Error('Unknown or expired previous_response_id for this route'), { statusCode: 400 });
    messages.push(...prior);
  }

  const rawInput = body.input;
  if (typeof rawInput === 'string') {
    if (rawInput) messages.push({ role: 'user', content: [{ type: 'text', text: rawInput }] });
  } else if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      if (!item) continue;
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: [{ type: 'text', text: item }] });
        continue;
      }
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: normalizeToolCallId(item.call_id || item.id, 'openai-responses', messages.length),
              name: flattenName(item.namespace, item.name || 'tool'),
              input: safeParseJsonObject(item.arguments),
            },
          ],
        });
      } else if (item.type === 'additional_tools') {
        // Newer Codex models declare their tools here instead of in `tools`.
        if (Array.isArray(item.tools)) rawTools.push(...item.tools);
      } else if (item.type === 'custom_tool_call') {
        messages.push({
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: normalizeToolCallId(item.call_id || item.id, 'openai-responses', messages.length),
            name: customName(item.namespace, item.name || 'tool'),
            input: { input: String(item.input ?? '') },
          }],
        });
      } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        messages.push({
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: normalizeToolCallId(item.call_id || item.id, 'openai-responses', messages.length),
              content: toolOutputText(item.output),
            },
          ],
        });
      } else if (item.type === 'reasoning') {
        const summary = Array.isArray(item.summary)
          ? item.summary.map((s) => s?.text || '').filter(Boolean).join('\n')
          : '';
        if (summary) {
          messages.push({ role: 'assistant', content: [{ type: 'thinking', text: summary }] });
        }
      } else {
        const role = item.role === 'assistant' ? 'assistant' : item.role === 'system' || item.role === 'developer' ? 'system' : 'user';
        const parts = [];
        if (typeof item.content === 'string') {
          if (item.content) parts.push({ type: 'text', text: item.content });
        } else if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (!c || typeof c !== 'object') continue;
            if ((c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') {
              parts.push({ type: 'text', text: c.text });
            } else if (c.type === 'input_image' && c.image_url) {
              const url = String(c.image_url);
              const dataMatch = url.match(/^data:([^;]+);base64,(.*)$/);
              if (dataMatch) parts.push({ type: 'image', mediaType: dataMatch[1], data: dataMatch[2] });
              else parts.push({ type: 'image', url });
            }
          }
        }
        if (!parts.length) continue;
        if (role === 'system' && messages.length === 0) {
          systemParts.push(parts.map((p) => p.text || '').join('\n'));
        } else {
          messages.push({ role, content: parts });
        }
      }
    }
  }

  const seenTools = new Set();
  const tools = rawTools
    .flatMap((tool) => {
      if (tool?.type !== 'namespace') return [{ tool }];
      if (!tool.name || !Array.isArray(tool.tools)) return [];
      return tool.tools.map(fn => ({ tool: fn, namespace: tool.name }));
    })
    .map(({ tool: t, namespace }) => {
      if (!t || typeof t !== 'object') return null;
      const fn = t.function && typeof t.function === 'object' ? t.function : t;
      if (!fn.name) return null;
      const description = typeof fn.description === 'string' ? fn.description : '';
      if (t.type === 'custom') {
        const grammar = t.format?.type === 'grammar' && t.format.definition
          ? `\n\nThe input must match this ${t.format.syntax || ''} grammar:\n${t.format.definition}`
          : '';
        return {
          name: customName(namespace, fn.name),
          description: description + grammar,
          inputSchema: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Raw text input for the tool' } },
            required: ['input'],
          },
        };
      }
      return {
        name: flattenName(namespace, fn.name),
        description,
        inputSchema: sanitizeJsonSchema(fn.parameters || { type: 'object', properties: {} }, 'openai-responses'),
      };
    })
    // Upstreams reject a request that declares the same name twice.
    .filter(t => t && !seenTools.has(t.name) && seenTools.add(t.name));

  let toolChoice = null;
  if (typeof body.tool_choice === 'string') {
    if (body.tool_choice === 'auto' || body.tool_choice === 'required' || body.tool_choice === 'none') {
      toolChoice = { type: body.tool_choice };
    }
  } else if (body.tool_choice?.name) {
    toolChoice = { type: 'tool', name: body.tool_choice.name };
  }

  return createCanonicalRequest({
    model: body.model || '',
    system: systemParts.join('\n\n'),
    messages,
    tools,
    toolChoice,
    maxTokens: body.max_output_tokens ?? body.max_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    stream: Boolean(body.stream),
    effort: body.reasoning?.effort,
    metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
    originalProtocol: 'openai-responses',
    previousResponseId: body.previous_response_id || null,
  });
}

/** Convert a CanonicalRequest into an OpenAI `/v1/responses` request body. */
export function canonicalToOpenaiResponsesRequest(req, { model = null } = {}) {
  const folded = foldMidConversationSystem(req.messages || []);
  const input = [];

  for (const msg of folded) {
    if (msg.role === 'system') continue;
    const textParts = [];
    for (const part of msg.content || []) {
      if (part.type === 'text') {
        textParts.push({
          type: msg.role === 'assistant' ? 'output_text' : 'input_text',
          text: part.text || '',
        });
      } else if (part.type === 'image') {
        const url = part.url || (part.data ? `data:${part.mediaType || 'image/png'};base64,${part.data}` : '');
        if (url) textParts.push({ type: 'input_image', image_url: url });
      } else if (part.type === 'tool_use') {
        if (textParts.length) {
          input.push({ type: 'message', role: 'assistant', content: textParts.splice(0) });
        }
        input.push({
          type: 'function_call',
          call_id: normalizeToolCallId(part.id, 'openai-responses', input.length),
          name: sanitizeToolName(part.name),
          arguments: JSON.stringify(safeParseJsonObject(part.input)),
        });
      } else if (part.type === 'tool_result') {
        if (textParts.length) {
          input.push({ type: 'message', role: 'user', content: textParts.splice(0) });
        }
        input.push({
          type: 'function_call_output',
          call_id: normalizeToolCallId(part.toolCallId, 'openai-responses', input.length),
          output: typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''),
        });
      }
    }
    if (textParts.length) {
      input.push({ type: 'message', role: msg.role === 'assistant' ? 'assistant' : 'user', content: textParts });
    }
  }

  const payload = {
    model: model || req.model,
    input,
    stream: Boolean(req.stream),
  };
  if (req.system) payload.instructions = req.system;
  if (req.effort) payload.reasoning = { effort: req.effort };
  if (req.maxTokens) payload.max_output_tokens = req.maxTokens;
  if (req.temperature !== null && req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.topP !== null && req.topP !== undefined) payload.top_p = req.topP;
  if (Array.isArray(req.tools) && req.tools.length) {
    payload.tools = req.tools.map((t) => ({
      type: 'function',
      name: sanitizeToolName(t.name),
      description: t.description || '',
      parameters: sanitizeJsonSchema(t.inputSchema, 'openai-responses'),
    }));
  }
  if (req.toolChoice) {
    if (req.toolChoice.type === 'auto' || req.toolChoice.type === 'required' || req.toolChoice.type === 'none') {
      payload.tool_choice = req.toolChoice.type;
    } else if (req.toolChoice.type === 'tool' && req.toolChoice.name) {
      payload.tool_choice = { type: 'function', name: sanitizeToolName(req.toolChoice.name) };
    }
  }
  return stripUnsupportedParams(payload, 'openai-responses');
}

/** Convert an OpenAI Responses JSON object into CanonicalResponse. */
export function openaiResponsesResponseToCanonical(resp = {}) {
  const content = [];
  for (const item of Array.isArray(resp.output) ? resp.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
          content.push({ type: 'text', text: part.text });
        }
      }
    } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
      const text = item.summary.map((s) => s?.text || '').filter(Boolean).join('\n');
      if (text) content.push({ type: 'thinking', text });
    } else if (item.type === 'function_call') {
      content.push({
        type: 'tool_use',
        id: normalizeToolCallId(item.call_id || item.id, 'openai-responses', content.length),
        name: item.name || 'tool',
        input: safeParseJsonObject(item.arguments),
      });
    }
  }
  const hasTools = content.some((p) => p.type === 'tool_use');
  return createCanonicalResponse({
    id: resp.id || createResponseId('resp'),
    model: resp.model || '',
    content,
    stopReason: resp.status === 'incomplete'
      ? (resp.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'max_tokens')
      : hasTools ? 'tool_use' : 'end_turn',
    usage: resp.usage,
  });
}

/** Build the output item Codex expects for a tool call, undoing any flattening. */
function toolCallItem({ id, callId, name, args, status = 'completed' }, toolNames) {
  const { custom, ...target } = toolNames.get(name) || { name };
  if (custom) {
    const { input } = safeParseJsonObject(args);
    return {
      id, type: 'custom_tool_call', call_id: callId, ...target, status,
      input: typeof input === 'string' ? input : input === undefined ? '' : JSON.stringify(input),
    };
  }
  return { id, type: 'function_call', call_id: callId, ...target, arguments: args, status };
}

/** Convert a CanonicalResponse into an OpenAI Responses JSON object. */
export function canonicalToOpenaiResponsesResponse(resp, servedModel = null, toolNames = new Map()) {
  const id = resp.id?.startsWith('resp_') ? resp.id : createResponseId('resp');
  const output = [];
  const textBlocks = [];

  for (const part of resp.content || []) {
    if (part.type === 'thinking' && part.text) {
      output.push({
        id: createResponseId('rs'),
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: part.text }],
      });
    } else if (part.type === 'text') {
      textBlocks.push({ type: 'output_text', text: part.text || '', annotations: [] });
    } else if (part.type === 'tool_use') {
      if (textBlocks.length) {
        output.push({
          id: createResponseId('msg'),
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: textBlocks.splice(0),
        });
      }
      output.push(toolCallItem({
        id: createResponseId('fc'),
        callId: normalizeToolCallId(part.id, 'openai-responses', output.length),
        name: part.name || 'tool',
        args: JSON.stringify(safeParseJsonObject(part.input)),
      }, toolNames));
    }
  }
  if (textBlocks.length || !output.length) {
    output.push({
      id: createResponseId('msg'),
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: textBlocks.length ? textBlocks : [{ type: 'output_text', text: '', annotations: [] }],
    });
  }

  const usage = normalizeCanonicalUsage(resp.usage);
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    ...(['max_tokens', 'content_filter'].includes(resp.stopReason) ? {
      status: 'incomplete',
      incomplete_details: { reason: resp.stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' },
    } : { status: 'completed' }),
    model: servedModel || resp.model || 'unknown',
    output,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
    },
  };
}

/** Emit native OpenAI Responses SSE events from canonical stream events. */
export function createOpenaiResponsesStreamEmitter(writeChunk, { model = 'unknown', responseId = null, toolNames = new Map() } = {}) {
  const id = responseId && responseId.startsWith('resp_') ? responseId : createResponseId('resp');
  const createdAt = Math.floor(Date.now() / 1000);
  let started = false;
  let nextOutputIndex = 0;
  let textOutputIndex = null;
  let textItemId = null;
  let textBuffer = '';
  const outputItems = [];
  const toolEntries = new Map();
  let lastUsage = normalizeCanonicalUsage(null);
  let finished = false;

  const baseResp = (status, output = []) => ({
    id,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    output,
    usage: {
      input_tokens: lastUsage.inputTokens,
      output_tokens: lastUsage.outputTokens,
      total_tokens: lastUsage.inputTokens + lastUsage.outputTokens,
    },
  });

  const ensureStart = () => {
    if (started) return;
    started = true;
    writeChunk(formatNamedSse('response.created', { type: 'response.created', response: baseResp('in_progress') }));
    writeChunk(formatNamedSse('response.in_progress', { type: 'response.in_progress', response: baseResp('in_progress') }));
  };

  const closeTextItem = () => {
    if (textOutputIndex === null) return;
    const item = {
      id: textItemId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: textBuffer, annotations: [] }],
    };
    writeChunk(formatNamedSse('response.output_text.done', { type: 'response.output_text.done', item_id: textItemId, output_index: textOutputIndex, content_index: 0, text: textBuffer }));
    writeChunk(formatNamedSse('response.output_item.done', { type: 'response.output_item.done', output_index: textOutputIndex, item }));
    outputItems[textOutputIndex] = item;
    textOutputIndex = null;
    textItemId = null;
    textBuffer = '';
  };

  const closeToolItem = (entry) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    const item = toolCallItem({ id: entry.itemId, callId: entry.callId, name: entry.name, args: entry.args || '{}' }, toolNames);
    const at = { item_id: entry.itemId, output_index: entry.outputIndex };
    if (entry.custom) {
      // Raw text can only be unwrapped once the JSON around it is complete.
      writeChunk(formatNamedSse('response.custom_tool_call_input.delta', { type: 'response.custom_tool_call_input.delta', ...at, delta: item.input }));
      writeChunk(formatNamedSse('response.custom_tool_call_input.done', { type: 'response.custom_tool_call_input.done', ...at, input: item.input }));
    } else {
      writeChunk(formatNamedSse('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', ...at, arguments: item.arguments }));
    }
    writeChunk(formatNamedSse('response.output_item.done', { type: 'response.output_item.done', output_index: entry.outputIndex, item }));
    outputItems[entry.outputIndex] = item;
  };

  return {
    responseId: id,
    emit(ev) {
      if (finished || !ev) return;
      if (ev.type === 'start') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureStart();
      } else if (ev.type === 'text_delta') {
        if (!ev.text) return;
        ensureStart();
        if (textOutputIndex === null) {
          textOutputIndex = nextOutputIndex++;
          textItemId = createResponseId('msg');
          textBuffer = '';
          writeChunk(formatNamedSse('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: textOutputIndex,
            item: { id: textItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
          }));
          writeChunk(formatNamedSse('response.content_part.added', {
            type: 'response.content_part.added',
            item_id: textItemId,
            output_index: textOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          }));
        }
        textBuffer += ev.text;
        writeChunk(formatNamedSse('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: textItemId,
          output_index: textOutputIndex,
          content_index: 0,
          delta: ev.text,
        }));
      } else if (ev.type === 'tool_use_start') {
        ensureStart();
        closeTextItem();
        const outputIndex = nextOutputIndex++;
        const itemId = createResponseId('fc');
        const callId = normalizeToolCallId(ev.id, 'openai-responses', outputIndex);
        const entry = { outputIndex, itemId, callId, name: ev.name || 'tool', args: '', closed: false, custom: Boolean(toolNames.get(ev.name)?.custom) };
        toolEntries.set(ev.id || ev.index || callId, entry);
        if (ev.index != null) toolEntries.set(ev.index, entry);
        writeChunk(formatNamedSse('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: outputIndex,
          item: toolCallItem({ id: itemId, callId, name: entry.name, args: '', status: 'in_progress' }, toolNames),
        }));
      } else if (ev.type === 'tool_use_delta') {
        const entry = (toolEntries.get(ev.id) || toolEntries.get(ev.index));
        if (!entry || entry.closed || !ev.argumentsDelta) return;
        entry.args += ev.argumentsDelta;
        if (entry.custom) return;
        writeChunk(formatNamedSse('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: entry.itemId,
          output_index: entry.outputIndex,
          delta: ev.argumentsDelta,
        }));
      } else if (ev.type === 'tool_use_end') {
        closeToolItem((toolEntries.get(ev.id) || toolEntries.get(ev.index)));
      } else if (ev.type === 'usage') {
        lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
      } else if (ev.type === 'done') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        ensureStart();
        closeTextItem();
        for (const entry of toolEntries.values()) closeToolItem(entry);
        finished = true;
        if (ev.stopReason === 'max_tokens' || ev.stopReason === 'content_filter') {
          const reason = ev.stopReason === 'max_tokens' ? 'max_output_tokens' : 'content_filter';
          writeChunk(formatNamedSse('response.incomplete', {
            type: 'response.incomplete',
            response: { ...baseResp('incomplete', outputItems), incomplete_details: { reason } },
          }));
        } else {
          writeChunk(formatNamedSse('response.completed', { type: 'response.completed', response: baseResp('completed', outputItems) }));
        }
      } else if (ev.type === 'error') {
        ensureStart();
        closeTextItem();
        finished = true;
        writeChunk(formatNamedSse('response.failed', {
          type: 'response.failed',
          // Calls cut off mid-stream leave gaps, which JSON would turn into nulls.
          response: { ...baseResp('failed', outputItems.filter(Boolean)), error: { message: ev.message || 'Stream error', code: ev.errorType || 'api_error' } },
        }));
      }
    },
  };
}

/** Parse an OpenAI Responses SSE stream into canonical stream events. */
export async function parseOpenaiResponsesStreamToCanonical(readable, onEvent, { signal = null } = {}) {
  const items = new Map();
  let usage = normalizeCanonicalUsage(null);
  let stopReason = 'end_turn';
  let sawDone = false;

  await consumeSseStream(
    readable,
    ({ event, data }) => {
      if (sawDone || !data || data === '[DONE]') return;
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const type = parsed.type || event;
      if (type === 'response.created') {
        onEvent({ type: 'start', id: parsed.response?.id, model: parsed.response?.model, usage });
      } else if (type === 'response.output_item.added') {
        const item = parsed.item || {};
        if (item.type === 'function_call') {
          const callId = normalizeToolCallId(item.call_id || item.id, 'openai-responses', parsed.output_index || 0);
          const entry = { index: parsed.output_index || 0, id: callId, name: item.name || 'tool', args: '' };
          if (item.id) items.set(item.id, entry);
          items.set(entry.index, entry);
          onEvent({ type: 'tool_use_start', index: parsed.output_index || 0, id: callId, name: item.name || 'tool' });
        }
      } else if (type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
        onEvent({ type: 'text_delta', text: parsed.delta });
      } else if (type === 'response.reasoning_summary_text.delta' && typeof parsed.delta === 'string') {
        onEvent({ type: 'thinking_delta', text: parsed.delta });
      } else if (type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
        const entry = items.get(parsed.item_id) || items.get(parsed.output_index);
        if (entry) entry.args += parsed.delta;
        onEvent({
          type: 'tool_use_delta',
          index: entry?.index ?? parsed.output_index ?? 0,
          id: entry?.id,
          argumentsDelta: parsed.delta,
        });
      } else if (type === 'response.output_item.done') {
        const item = parsed.item || {};
        const entry = items.get(item.id) || items.get(parsed.output_index);
        if (item.type === 'function_call' && entry) {
          stopReason = 'tool_use';
          if (!entry.args && item.arguments) {
            onEvent({ type: 'tool_use_delta', index: entry.index, id: entry.id, argumentsDelta: item.arguments });
          }
          onEvent({ type: 'tool_use_end', index: entry.index, id: entry.id, name: entry.name });
          if (item.id) items.delete(item.id);
          items.delete(entry.index);
        }
      } else if (type === 'response.completed' || type === 'response.incomplete') {
        sawDone = true;
        if (parsed.response?.usage) {
          usage = { ...usage, ...normalizeCanonicalUsage(parsed.response.usage) };
          onEvent({ type: 'usage', usage });
        }
        const hasFc = Array.isArray(parsed.response?.output) && parsed.response.output.some((i) => i?.type === 'function_call');
        if (type === 'response.incomplete' || parsed.response?.status === 'incomplete') {
          stopReason = parsed.response?.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'max_tokens';
        } else if (hasFc) stopReason = 'tool_use';
        onEvent({ type: 'done', stopReason, usage });
      } else if (type === 'response.failed' || type === 'error') {
        sawDone = true;
        onEvent({
          type: 'error',
          errorType: parsed.response?.error?.code || parsed.code || 'api_error',
          message: parsed.response?.error?.message || parsed.message || 'Responses stream error',
        });
      }
    },
    { signal },
  );

  if (!sawDone && !signal?.aborted) onEvent({ type: 'error', errorType: 'api_error', message: 'Responses stream ended without a terminal event' });
}

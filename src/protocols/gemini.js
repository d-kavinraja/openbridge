// src/protocols/gemini.js — Google Gemini GenerateContent protocol adapter.
//
// Preserves `thoughtSignature` across model turns so Gemini 2.5/3 never reject
// tool-call continuations, and sanitizes tool JSON Schemas via sanitize.js.

import {
  createCanonicalRequest,
  createCanonicalResponse,
  createResponseId,
  normalizeCanonicalUsage,
  promptTokens,
  toGeminiFinishReason,
} from './ir.js';
import { clampEffort, effortFromBudget } from './effort.js';
import { consumeSseStream, formatNamedSse, safeParseJsonObject } from './sse.js';
import {
  normalizeToolCallId,
  sanitizeJsonSchema,
  sanitizeToolName,
} from './sanitize.js';

/** Convert a Gemini `generateContent` request body into CanonicalRequest. */
export function geminiToCanonical(body = {}, { model = '', stream = false } = {}) {
  const sysParts = [];
  if (Array.isArray(body.systemInstruction?.parts)) {
    for (const p of body.systemInstruction.parts) {
      if (p && typeof p.text === 'string') sysParts.push(p.text);
    }
  }

  const messages = [];
  const pendingCalls = new Map();
  for (const turn of Array.isArray(body.contents) ? body.contents : []) {
    if (!Array.isArray(turn?.parts)) continue;
    const role = turn.role === 'model' ? 'assistant' : 'user';
    if (role === 'assistant') {
      pendingCalls.clear();
    } else {
      // Reserve explicit matches before consuming same-name calls in order.
      for (const part of turn.parts) {
        const result = part?.functionResponse;
        if (result?.id) pendingCalls.get(result.name)?.delete(normalizeToolCallId(result.id, 'gemini'));
      }
    }
    const parts = [];
    for (let i = 0; i < turn.parts.length; i++) {
      const p = turn.parts[i];
      if (!p || typeof p !== 'object') continue;
      if (p.thought === true && typeof p.text === 'string') {
        parts.push({
          type: 'thinking',
          text: p.text,
          ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
        });
      } else if (typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text });
      } else if (p.inlineData?.data) {
        parts.push({
          type: 'image',
          mediaType: p.inlineData.mimeType || 'image/png',
          data: p.inlineData.data,
        });
      } else if (p.functionCall?.name) {
        const { name } = p.functionCall;
        const id = normalizeToolCallId(p.functionCall.id || `${name}_${messages.length}_${i}`, 'gemini', i);
        if (!pendingCalls.has(name)) pendingCalls.set(name, new Set());
        pendingCalls.get(name).add(id);
        parts.push({
          type: 'tool_use',
          id,
          name,
          input: safeParseJsonObject(p.functionCall.args),
          ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
        });
      } else if (p.functionResponse?.name) {
        const { name, id } = p.functionResponse;
        const pending = pendingCalls.get(name);
        const callId = id || pending?.values().next().value;
        if (!id && callId) pending.delete(callId);
        const respVal = p.functionResponse.response;
        const text = typeof respVal === 'string'
          ? respVal
          : respVal && typeof respVal.result === 'string'
            ? respVal.result
            : JSON.stringify(respVal ?? {});
        parts.push({
          type: 'tool_result',
          toolCallId: normalizeToolCallId(callId || name, 'gemini', i),
          toolName: name,
          content: text,
        });
      }
    }
    if (parts.length) messages.push({ role, content: parts });
  }

  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    for (const fd of Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []) {
      if (!fd?.name) continue;
      tools.push({
        name: fd.name,
        description: typeof fd.description === 'string' ? fd.description : '',
        // AGY sends full JSON Schema, including required fields, in parametersJsonSchema.
        inputSchema: fd.parametersJsonSchema
          ? sanitizeJsonSchema(fd.parametersJsonSchema, 'openai-chat')
          : sanitizeJsonSchema(fd.parameters || { type: 'object', properties: {} }, 'gemini'),
      });
    }
  }

  let toolChoice = null;
  const mode = body.toolConfig?.functionCallingConfig?.mode;
  if (mode === 'AUTO') toolChoice = { type: 'auto' };
  else if (mode === 'ANY') {
    const allowed = body.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    if (Array.isArray(allowed) && allowed.length === 1) toolChoice = { type: 'tool', name: allowed[0] };
    else toolChoice = { type: 'required' };
  } else if (mode === 'NONE') toolChoice = { type: 'none' };

  const gc = body.generationConfig || {};
  return createCanonicalRequest({
    model,
    system: sysParts.join('\n\n'),
    messages,
    tools,
    toolChoice,
    maxTokens: gc.maxOutputTokens,
    temperature: gc.temperature,
    topP: gc.topP,
    stopSequences: gc.stopSequences,
    effort: gc.thinkingConfig?.thinkingLevel ?? effortFromBudget(gc.thinkingConfig?.thinkingBudget),
    stream,
    originalProtocol: 'gemini',
  });
}

/** Convert a CanonicalRequest into a Gemini `generateContent` request body. */
export function canonicalToGeminiRequest(req) {
  const contents = [];
  const callIdToName = new Map();

  for (const msg of req.messages || []) {
    if (msg.role === 'system') continue;
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    for (const part of msg.content || []) {
      if (part.type === 'thinking') {
        if (part.text) {
          parts.push({
            text: part.text,
            thought: true,
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          });
        }
      } else if (part.type === 'text') {
        parts.push({ text: part.text || '' });
      } else if (part.type === 'image' && part.data) {
        parts.push({
          inlineData: { mimeType: part.mediaType || 'image/png', data: part.data },
        });
      } else if (part.type === 'tool_use') {
        const cleanName = sanitizeToolName(part.name);
        if (part.id) callIdToName.set(part.id, cleanName);
        parts.push({
          functionCall: {
            name: cleanName,
            args: safeParseJsonObject(part.input),
          },
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
      } else if (part.type === 'tool_result') {
        const name = part.toolName || callIdToName.get(part.toolCallId) || part.toolCallId || 'tool';
        let responseObj;
        try {
          const parsed = typeof part.content === 'string' ? JSON.parse(part.content) : part.content;
          responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
        } catch {
          responseObj = { result: String(part.content ?? '') };
        }
        parts.push({
          functionResponse: {
            name: sanitizeToolName(name),
            response: responseObj,
          },
        });
      }
    }
    if (!parts.length) continue;
    // Merge adjacent same-role turns (Gemini requires alternating roles).
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  }

  const payload = { contents };
  if (req.system) {
    payload.systemInstruction = { parts: [{ text: req.system }] };
  }
  const gc = {};
  if (req.maxTokens) gc.maxOutputTokens = req.maxTokens;
  if (req.temperature !== null && req.temperature !== undefined) gc.temperature = req.temperature;
  if (req.topP !== null && req.topP !== undefined) gc.topP = req.topP;
  if (Array.isArray(req.stopSequences) && req.stopSequences.length) gc.stopSequences = req.stopSequences;
  const level = clampEffort(req.effort, ['minimal', 'low', 'medium', 'high']);
  if (level) gc.thinkingConfig = { thinkingLevel: level.toUpperCase() };
  if (Object.keys(gc).length) payload.generationConfig = gc;

  if (Array.isArray(req.tools) && req.tools.length) {
    payload.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: sanitizeToolName(t.name),
          description: t.description || '',
          parameters: sanitizeJsonSchema(t.inputSchema, 'gemini'),
        })),
      },
    ];
  }
  if (req.toolChoice) {
    if (req.toolChoice.type === 'auto') {
      payload.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    } else if (req.toolChoice.type === 'required') {
      payload.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (req.toolChoice.type === 'none') {
      payload.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (req.toolChoice.type === 'tool' && req.toolChoice.name) {
      payload.toolConfig = {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [sanitizeToolName(req.toolChoice.name)] },
      };
    }
  }
  return payload;
}

/** Convert a Gemini `generateContent` JSON response into CanonicalResponse. */
export function geminiResponseToCanonical(resp = {}) {
  const candidate = Array.isArray(resp.candidates) ? resp.candidates[0] : null;
  const content = [];
  for (let i = 0; i < (Array.isArray(candidate?.content?.parts) ? candidate.content.parts.length : 0); i++) {
    const p = candidate.content.parts[i];
    if (!p || typeof p !== 'object') continue;
    if (p.thought === true && typeof p.text === 'string') {
      content.push({
        type: 'thinking',
        text: p.text,
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      });
    } else if (typeof p.text === 'string') {
      content.push({ type: 'text', text: p.text });
    } else if (p.functionCall?.name) {
      content.push({
        type: 'tool_use',
        id: normalizeToolCallId(p.functionCall.id || `${p.functionCall.name}_${i}`, 'gemini', i),
        name: p.functionCall.name,
        input: safeParseJsonObject(p.functionCall.args),
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      });
    }
  }
  const hasTools = content.some((p) => p.type === 'tool_use');
  return createCanonicalResponse({
    id: createResponseId('gem'),
    model: resp.modelVersion || '',
    content,
    stopReason: hasTools ? 'tool_use' : candidate?.finishReason || 'end_turn',
    usage: resp.usageMetadata,
  });
}

function geminiUsageMetadata(usage) {
  return {
    promptTokenCount: promptTokens(usage),
    candidatesTokenCount: usage.outputTokens,
    totalTokenCount: promptTokens(usage) + usage.outputTokens,
    ...(usage.cacheReadTokens ? { cachedContentTokenCount: usage.cacheReadTokens } : {}),
    ...(usage.reasoningTokens ? { thoughtsTokenCount: usage.reasoningTokens } : {}),
  };
}

/** Convert a CanonicalResponse into a Gemini `generateContent` JSON response. */
export function canonicalToGeminiResponse(resp, servedModel = null) {
  const parts = [];
  for (const part of resp.content || []) {
    if (part.type === 'thinking' && part.text) {
      parts.push({
        text: part.text,
        thought: true,
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      });
    } else if (part.type === 'text') {
      parts.push({ text: part.text || '' });
    } else if (part.type === 'tool_use') {
      parts.push({
        functionCall: {
          name: part.name || 'tool',
          args: safeParseJsonObject(part.input),
        },
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      });
    }
  }
  if (!parts.length) parts.push({ text: '' });
  const usage = normalizeCanonicalUsage(resp.usage);
  return {
    candidates: [
      {
        index: 0,
        content: { role: 'model', parts },
        finishReason: toGeminiFinishReason(resp.stopReason),
      },
    ],
    usageMetadata: geminiUsageMetadata(usage),
    ...(servedModel || resp.model ? { modelVersion: servedModel || resp.model } : {}),
  };
}

/** Emit Gemini `streamGenerateContent?alt=sse` chunks from canonical stream events. */
export function createGeminiStreamEmitter(writeChunk, { model = 'unknown' } = {}) {
  const pendingTools = new Map();
  let lastUsage = normalizeCanonicalUsage(null);
  let finished = false;

  const sendParts = (parts, finishReason = null, usage = null) => {
    const body = {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
      ...(model ? { modelVersion: model } : {}),
    };
    if (usage) body.usageMetadata = geminiUsageMetadata(usage);
    writeChunk(formatNamedSse(null, body));
  };

  const sendCall = entry => sendParts([{
    functionCall: { name: entry.name, args: safeParseJsonObject(entry.argsText) },
    ...(entry.thoughtSignature ? { thoughtSignature: entry.thoughtSignature } : {}),
  }]);

  return {
    emit(ev) {
      if (finished || !ev) return;
      if (ev.type === 'start') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
      } else if (ev.type === 'thinking_delta') {
        if (!ev.text) return;
        sendParts([{ text: ev.text, thought: true, ...(ev.thoughtSignature ? { thoughtSignature: ev.thoughtSignature } : {}) }]);
      } else if (ev.type === 'text_delta') {
        if (!ev.text) return;
        sendParts([{ text: ev.text }]);
      } else if (ev.type === 'tool_use_start') {
        pendingTools.set(ev.id || ev.index, {
          name: ev.name || 'tool',
          argsText: '',
          thoughtSignature: ev.thoughtSignature,
        });
      } else if (ev.type === 'tool_use_delta') {
        const entry = pendingTools.get(ev.id || ev.index);
        if (entry && ev.argumentsDelta) entry.argsText += ev.argumentsDelta;
      } else if (ev.type === 'tool_use_end') {
        const key = ev.id || ev.index;
        const entry = pendingTools.get(key);
        if (entry) {
          pendingTools.delete(key);
          sendCall(entry);
        }
      } else if (ev.type === 'usage') {
        lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
      } else if (ev.type === 'done') {
        if (ev.usage) lastUsage = { ...lastUsage, ...normalizeCanonicalUsage(ev.usage) };
        for (const entry of pendingTools.values()) {
          sendCall(entry);
        }
        pendingTools.clear();
        finished = true;
        sendParts([], toGeminiFinishReason(ev.stopReason), lastUsage);
      } else if (ev.type === 'error') {
        finished = true;
        writeChunk(formatNamedSse(null, { error: { code: 500, message: ev.message || 'Stream error', status: 'INTERNAL' } }));
      }
    },
  };
}

/** Parse a Gemini `streamGenerateContent?alt=sse` stream into canonical events. */
export async function parseGeminiStreamToCanonical(readable, onEvent, { signal = null } = {}) {
  let started = false;
  let metadata = {};
  let usage = normalizeCanonicalUsage(metadata);
  let stopReason = 'end_turn';
  let fcCounter = 0;
  let failed = false;

  await consumeSseStream(
    readable,
    ({ data }) => {
      if (failed || !data || data === '[DONE]') return;
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (parsed?.error) {
        failed = true;
        const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
        onEvent({
          type: 'error',
          errorType: 'api_error',
          message: typeof message === 'string' && message ? message : 'Gemini stream error',
        });
        return;
      }
      if (!started) {
        started = true;
        onEvent({ type: 'start', model: parsed.modelVersion || '', usage });
      }
      if (parsed.usageMetadata) {
        metadata = { ...metadata, ...parsed.usageMetadata };
        usage = normalizeCanonicalUsage(metadata);
        onEvent({ type: 'usage', usage });
      }
      const candidate = Array.isArray(parsed.candidates) ? parsed.candidates[0] : null;
      if (!candidate) return;
      for (const p of Array.isArray(candidate.content?.parts) ? candidate.content.parts : []) {
        if (!p || typeof p !== 'object') continue;
        if (p.thought === true && typeof p.text === 'string' && p.text) {
          onEvent({
            type: 'thinking_delta',
            text: p.text,
            ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
          });
        } else if (typeof p.text === 'string' && p.text) {
          onEvent({ type: 'text_delta', text: p.text });
        } else if (p.functionCall?.name) {
          const idx = fcCounter++;
          const id = normalizeToolCallId(p.functionCall.id || `${p.functionCall.name}_${idx}`, 'gemini', idx);
          stopReason = 'tool_use';
          onEvent({
            type: 'tool_use_start', index: idx, id, name: p.functionCall.name,
            ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
          });
          onEvent({ type: 'tool_use_delta', index: idx, id, argumentsDelta: JSON.stringify(safeParseJsonObject(p.functionCall.args)) });
          onEvent({ type: 'tool_use_end', index: idx, id, name: p.functionCall.name });
        }
      }
      if (candidate.finishReason && stopReason !== 'tool_use') {
        stopReason = candidate.finishReason;
      }
    },
    { signal },
  );

  if (!failed) onEvent({ type: 'done', stopReason, usage });
}

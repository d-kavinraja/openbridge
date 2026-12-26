// src/protocols/ir.js — Canonical Intermediate Representation (IR) for the
// Universal Harness Bridge.
//
// All 4 wire protocols (Anthropic Messages, OpenAI Chat Completions, OpenAI
// Responses, Gemini GenerateContent) translate into and out of this single IR,
// reducing M x N pairwise translators to M + N adapters.

import { randomBytes } from 'node:crypto';
import { normalizeEffort } from './effort.js';

export const PROTOCOL_IDS = Object.freeze([
  'anthropic',
  'openai-chat',
  'openai-responses',
  'gemini',
]);

/** Normalize protocol aliases to one of the 4 canonical protocol identifiers. */
export function normalizeProtocol(name) {
  const raw = String(name || '').trim().toLowerCase();
  if (raw === 'anthropic' || raw === 'claude' || raw === 'messages') return 'anthropic';
  if (raw === 'openai' || raw === 'openai-chat' || raw === 'chat' || raw === 'chat-completions') return 'openai-chat';
  if (raw === 'openai-responses' || raw === 'responses' || raw === 'codex') return 'openai-responses';
  if (raw === 'gemini' || raw === 'google' || raw === 'google-genai' || raw === 'generate-content') return 'gemini';
  return raw || 'openai-chat';
}

/** Generate a short protocol-safe identifier with the requested prefix. */
export function createResponseId(prefix = 'resp') {
  const cleanPrefix = String(prefix || 'resp').replace(/[^a-zA-Z0-9_-]/g, '') || 'resp';
  return `${cleanPrefix}_${randomBytes(12).toString('hex')}`;
}

/** Normalize token usage across all provider shapes (cached tokens counted once). */
export function normalizeCanonicalUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
  }
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);
  const inputTokens = num(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount);
  const outputTokens = num(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount);
  const cacheReadTokens = num(
    raw.cacheReadTokens ??
      raw.cache_read_input_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.input_tokens_details?.cached_tokens ??
      raw.cachedContentTokenCount,
  );
  const cacheWriteTokens = num(
    raw.cacheWriteTokens ??
      raw.cache_creation_input_tokens ??
      raw.prompt_tokens_details?.cache_write_tokens,
  );
  const reasoningTokens = num(
    raw.reasoningTokens ??
      raw.reasoning_tokens ??
      raw.completion_tokens_details?.reasoning_tokens ??
      raw.output_tokens_details?.reasoning_tokens ??
      raw.thoughtsTokenCount,
  );
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
  };
}

// Number(null) is 0, which would turn "not set" into temperature 0.
const optionalNumber = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Construct a validated CanonicalRequest. */
export function createCanonicalRequest({
  model = '',
  system = '',
  messages = [],
  tools = [],
  toolChoice = null,
  maxTokens = null,
  temperature = null,
  topP = null,
  stopSequences = [],
  stream = false,
  thinking = null,
  effort = null,
  metadata = {},
  originalProtocol = 'openai-chat',
  previousResponseId = null,
} = {}) {
  return {
    model: String(model || ''),
    system: typeof system === 'string' ? system : '',
    messages: Array.isArray(messages) ? messages.map(normalizeCanonicalMessage) : [],
    tools: Array.isArray(tools) ? tools.filter((t) => t && t.name) : [],
    toolChoice: toolChoice ?? null,
    maxTokens: Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : null,
    temperature: optionalNumber(temperature),
    topP: optionalNumber(topP),
    stopSequences: Array.isArray(stopSequences) ? stopSequences.filter((s) => typeof s === 'string' && s.length > 0) : [],
    stream: Boolean(stream),
    thinking: thinking && typeof thinking === 'object' ? { ...thinking } : null,
    effort: normalizeEffort(effort),
    metadata: metadata && typeof metadata === 'object' ? { ...metadata } : {},
    originalProtocol: normalizeProtocol(originalProtocol),
    previousResponseId: typeof previousResponseId === 'string' && previousResponseId.trim() ? previousResponseId.trim() : null,
  };
}

/** Construct a normalized CanonicalMessage with array content parts. */
export function normalizeCanonicalMessage(msg) {
  if (!msg || typeof msg !== 'object') return { role: 'user', content: [] };
  const role = msg.role === 'assistant' || msg.role === 'tool' || msg.role === 'system' ? msg.role : 'user';
  let content;
  if (typeof msg.content === 'string') {
    content = msg.content.length ? [{ type: 'text', text: msg.content }] : [];
  } else if (Array.isArray(msg.content)) {
    content = msg.content
      .filter((p) => p && typeof p === 'object' && typeof p.type === 'string')
      .map((p) => ({ ...p }));
  } else {
    content = [];
  }
  return { role, content };
}

/** Construct a normalized CanonicalResponse. */
export function createCanonicalResponse({
  id = null,
  model = '',
  content = [],
  stopReason = 'end_turn',
  usage = null,
} = {}) {
  return {
    id: id || createResponseId('msg'),
    model: String(model || ''),
    content: Array.isArray(content) ? content : [],
    stopReason: normalizeStopReason(stopReason),
    usage: normalizeCanonicalUsage(usage),
  };
}

/** Normalize provider-specific stop/finish reasons into canonical tokens. */
export function normalizeStopReason(reason) {
  const r = String(reason || '').trim().toLowerCase();
  if (!r || r === 'stop' || r === 'end_turn' || r === 'completed' || r === 'stop_sequence') return 'end_turn';
  if (r === 'tool_calls' || r === 'tool_use' || r === 'function_call') return 'tool_use';
  if (r === 'length' || r === 'max_tokens' || r === 'max_output_tokens' || r === 'incomplete') return 'max_tokens';
  if (r === 'content_filter' || r === 'safety' || r === 'recitation') return 'content_filter';
  return 'end_turn';
}

/** Convert canonical stop reason to Anthropic stop_reason. */
export function toAnthropicStopReason(reason) {
  const c = normalizeStopReason(reason);
  if (c === 'tool_use') return 'tool_use';
  if (c === 'max_tokens') return 'max_tokens';
  return 'end_turn';
}

/** Convert canonical stop reason to OpenAI Chat finish_reason. */
export function toOpenaiFinishReason(reason) {
  const c = normalizeStopReason(reason);
  if (c === 'tool_use') return 'tool_calls';
  if (c === 'max_tokens') return 'length';
  if (c === 'content_filter') return 'content_filter';
  return 'stop';
}

/** Convert canonical stop reason to Gemini finishReason. */
export function toGeminiFinishReason(reason) {
  const c = normalizeStopReason(reason);
  if (c === 'max_tokens') return 'MAX_TOKENS';
  if (c === 'content_filter') return 'SAFETY';
  return 'STOP';
}

/** Extract plain concatenated text from a CanonicalResponse content array. */
export function extractTextFromParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('');
}

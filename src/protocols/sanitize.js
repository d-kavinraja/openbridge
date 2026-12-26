// src/protocols/sanitize.js — Cross-harness variation shield.
//
// Normalizes JSON Schemas, tool-call IDs, tool names, mid-conversation system
// messages, and proprietary parameters so switching between Anthropic, OpenAI
// Chat, OpenAI Responses, and Gemini never causes HTTP 400 rejections.

import { normalizeProtocol } from './ir.js';

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  'additionalProperties',
  '$defs',
  'definitions',
  '$id',
  '$ref',
  '$comment',
  'default',
  'examples',
  'title',
  'const',
  'patternProperties',
  'unevaluatedProperties',
  'minProperties',
  'maxProperties',
  'propertyNames',
]);

const GEMINI_SUPPORTED_STRING_FORMATS = new Set(['enum', 'date-time']);

const GEMINI_TYPE_MAP = Object.freeze({
  object: 'object',
  array: 'array',
  string: 'string',
  number: 'number',
  integer: 'integer',
  boolean: 'boolean',
});

/**
 * Deep-clone and sanitize a JSON Schema for the target protocol dialect.
 * Guarantees no protocol-rejected keywords leak upstream.
 */
export function sanitizeJsonSchema(schema, targetProtocol = 'openai-chat', { root = true } = {}) {
  const proto = normalizeProtocol(targetProtocol);
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return root ? { type: 'object', properties: {} } : { type: 'object' };
  }

  if (proto === 'gemini') {
    return sanitizeForGemini(schema, root);
  }

  // OpenAI Chat, OpenAI Responses, Anthropic share a standard JSON Schema core.
  const out = {};
  for (const [key, val] of Object.entries(schema)) {
    if (key === '$schema' || key === '$id') continue;
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props = {};
      for (const [pk, pv] of Object.entries(val)) {
        props[pk] = sanitizeJsonSchema(pv, proto, { root: false });
      }
      out.properties = props;
    } else if (key === 'items') {
      out.items = Array.isArray(val)
        ? val.map((item) => sanitizeJsonSchema(item, proto, { root: false }))
        : sanitizeJsonSchema(val, proto, { root: false });
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map((sub) => sanitizeJsonSchema(sub, proto, { root: false }));
    } else if (key === 'additionalProperties' && val && typeof val === 'object' && !Array.isArray(val)) {
      out.additionalProperties = sanitizeJsonSchema(val, proto, { root: false });
    } else {
      out[key] = structuredCloneSafe(val);
    }
  }
  if (root) {
    if (!out.type) out.type = 'object';
    if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) {
      out.properties = {};
    }
  }
  return out;
}

function sanitizeForGemini(schema, root) {
  const out = {};
  let hasNullable = false;

  // Handle `const` by converting to single-element `enum`.
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    out.enum = [schema.const];
    if (!schema.type) out.type = typeof schema.const === 'number' ? 'number' : typeof schema.const === 'boolean' ? 'boolean' : 'string';
  }

  for (const [key, val] of Object.entries(schema)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;

    if (key === 'type') {
      if (Array.isArray(val)) {
        const nonNull = val.filter((t) => t !== 'null');
        if (val.includes('null')) hasNullable = true;
        const primary = nonNull[0] || 'string';
        out.type = GEMINI_TYPE_MAP[primary] || 'string';
      } else if (typeof val === 'string') {
        if (val === 'null') {
          hasNullable = true;
          out.type = 'string';
        } else {
          out.type = GEMINI_TYPE_MAP[val] || 'string';
        }
      }
      continue;
    }

    if (key === 'format' && typeof val === 'string') {
      if (GEMINI_SUPPORTED_STRING_FORMATS.has(val)) out.format = val;
      continue;
    }

    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props = {};
      for (const [pk, pv] of Object.entries(val)) {
        props[pk] = sanitizeForGemini(pv, false);
      }
      out.properties = props;
      continue;
    }

    if (key === 'items') {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        out.items = sanitizeForGemini(val, false);
      } else if (Array.isArray(val) && val.length > 0 && val[0] && typeof val[0] === 'object') {
        out.items = sanitizeForGemini(val[0], false);
      }
      continue;
    }

    if (key === 'anyOf' || key === 'oneOf') {
      if (Array.isArray(val) && val.length) {
        const nonNull = val.filter((s) => !(s && typeof s === 'object' && s.type === 'null'));
        if (nonNull.length < val.length) hasNullable = true;
        if (nonNull.length === 1 && nonNull[0] && typeof nonNull[0] === 'object') {
          const inner = sanitizeForGemini(nonNull[0], false);
          Object.assign(out, inner);
        } else if (nonNull.length > 1) {
          // Gemini has limited anyOf/oneOf support; pick the first structured branch cleanly.
          out[key] = nonNull.map((s) => sanitizeForGemini(s, false));
        }
      }
      continue;
    }

    if (key === 'allOf' && Array.isArray(val)) {
      for (const sub of val) {
        if (!sub || typeof sub !== 'object') continue;
        const inner = sanitizeForGemini(sub, false);
        if (inner.properties) out.properties = { ...(out.properties || {}), ...inner.properties };
        if (Array.isArray(inner.required)) {
          out.required = [...new Set([...(out.required || []), ...inner.required])];
        }
        if (!out.type && inner.type) out.type = inner.type;
        if (!out.description && inner.description) out.description = inner.description;
      }
      continue;
    }

    if (key === 'required' && Array.isArray(val)) {
      out.required = val.filter((r) => typeof r === 'string');
      continue;
    }

    if (key === 'enum' && Array.isArray(val)) {
      out.enum = val.map((v) => String(v));
      if (!out.type) out.type = 'string';
      continue;
    }

    if (key === 'description' && typeof val === 'string') {
      out.description = val;
      continue;
    }

    if (key === 'nullable' && typeof val === 'boolean') {
      hasNullable = hasNullable || val;
    }
  }

  if (hasNullable) out.nullable = true;
  if (root) {
    out.type = 'object';
    if (!out.properties || typeof out.properties !== 'object') out.properties = {};
  } else if (!out.type) {
    out.type = out.properties ? 'object' : out.items ? 'array' : 'string';
  }
  if (out.type === 'object' && Array.isArray(out.required) && out.properties) {
    const valid = out.required.filter((r) => Object.prototype.hasOwnProperty.call(out.properties, r));
    if (valid.length) out.required = valid;
    else delete out.required;
  }
  if (out.type === 'array' && !out.items) {
    out.items = { type: 'string' };
  }
  return out;
}

function structuredCloneSafe(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(structuredCloneSafe);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = structuredCloneSafe(v);
  }
  return out;
}

/**
 * Normalize a tool-call ID to satisfy Anthropic & OpenAI restrictions:
 * non-empty, `[a-zA-Z0-9_-]` only, max 64 chars.
 */
export function normalizeToolCallId(id, _targetProtocol = 'openai-chat', fallbackIndex = 0) {
  const raw = typeof id === 'string' ? id.trim() : '';
  let clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!clean) clean = `call_${fallbackIndex}`;
  if (clean.length > 64) {
    // Preserve uniqueness by folding the tail into a short deterministic hash.
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const suffix = `_${(hash >>> 0).toString(16)}`;
    clean = `${clean.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return clean;
}

/**
 * Sanitize a tool name to match `[a-zA-Z0-9_-]{1,64}`.
 * Optionally records the mapping in `nameMap` (sanitized -> original).
 */
export function sanitizeToolName(name, nameMap = null) {
  const raw = String(name || '').trim() || 'tool';
  let clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean.length > 64) {
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const suffix = `_${(hash >>> 0).toString(16)}`;
    clean = `${clean.slice(0, 64 - suffix.length)}${suffix}`;
  }
  if (nameMap && clean !== raw) nameMap.set(clean, raw);
  return clean;
}

/**
 * Fold mid-conversation `role: "system"` entries into the nearest user turn
 * wrapped in `<system-reminder>` tags so upstreams that reject non-leading
 * system messages still receive the instructions cleanly.
 */
export function foldMidConversationSystem(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const leading = [];
  const rest = [];
  let seenNonSystem = false;
  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system' && !seenNonSystem) {
      leading.push(msg);
    } else {
      seenNonSystem = true;
      rest.push(msg);
    }
  }
  const hasMidSystem = rest.some((m) => m.role === 'system');
  if (!hasMidSystem) return [...leading, ...rest];

  const out = [...leading];
  let pendingReminders = [];
  const extractText = (msg) => {
    if (typeof msg.content === 'string') return msg.content;
    if (!Array.isArray(msg.content)) return '';
    return msg.content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  };
  const prependReminder = (msg, reminderText) => {
    if (typeof msg.content === 'string') {
      return { ...msg, content: `${reminderText}\n\n${msg.content}` };
    }
    const parts = Array.isArray(msg.content) ? [...msg.content] : [];
    return { ...msg, content: [{ type: 'text', text: reminderText }, ...parts] };
  };
  const appendReminder = (msg, reminderText) => {
    if (typeof msg.content === 'string') {
      return { ...msg, content: `${msg.content}\n\n${reminderText}` };
    }
    const parts = Array.isArray(msg.content) ? [...msg.content] : [];
    return { ...msg, content: [...parts, { type: 'text', text: reminderText }] };
  };

  for (const msg of rest) {
    if (msg.role === 'system') {
      const text = extractText(msg).trim();
      if (text) pendingReminders.push(`<system-reminder>\n${text}\n</system-reminder>`);
      continue;
    }
    if (pendingReminders.length && msg.role === 'user') {
      out.push(prependReminder(msg, pendingReminders.join('\n\n')));
      pendingReminders = [];
    } else {
      out.push(msg);
    }
  }
  if (pendingReminders.length) {
    const combined = pendingReminders.join('\n\n');
    const lastUserIdx = out.findLastIndex((m) => m.role === 'user');
    if (lastUserIdx >= 0) {
      out[lastUserIdx] = appendReminder(out[lastUserIdx], combined);
    } else {
      out.push({ role: 'user', content: [{ type: 'text', text: combined }] });
    }
  }
  return out;
}

const PROPRIETARY_PARAMS_BY_TARGET = Object.freeze({
  anthropic: ['store', 'reasoning', 'previous_response_id', 'safetySettings', 'generationConfig', 'stream_options'],
  'openai-chat': ['safeguards', 'cache_control', 'thinking', 'previous_response_id', 'safetySettings', 'generationConfig'],
  'openai-responses': ['safeguards', 'cache_control', 'thinking', 'safetySettings', 'generationConfig', 'stream_options'],
  gemini: ['safeguards', 'cache_control', 'store', 'reasoning', 'previous_response_id', 'stream_options'],
});

/**
 * Return a shallow copy of `payload` stripped of proprietary fields known to
 * trigger HTTP 400 errors on `targetProtocol`.
 */
export function stripUnsupportedParams(payload, targetProtocol = 'openai-chat') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const proto = normalizeProtocol(targetProtocol);
  const blocked = PROPRIETARY_PARAMS_BY_TARGET[proto] || [];
  const out = { ...payload };
  for (const key of blocked) {
    delete out[key];
  }
  if (proto !== 'anthropic' && Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const copy = { ...m };
      delete copy.cache_control;
      if (Array.isArray(copy.content)) {
        copy.content = copy.content.map((p) => {
          if (!p || typeof p !== 'object') return p;
          const pc = { ...p };
          delete pc.cache_control;
          return pc;
        });
      }
      return copy;
    });
  }
  return out;
}

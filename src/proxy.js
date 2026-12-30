// src/proxy.js — ephemeral Anthropic <-> OpenAI translation proxy.
//
// Binds to 127.0.0.1:0 (OS-assigned port), translates Claude Code's
// /v1/messages traffic to an OpenAI-compatible chat-completions upstream
// (OpenCode Zen or any OpenCode custom provider), and streams Anthropic-SSE
// back. Zero dependencies; everything is defensive against the formatting
// quirks of free-tier models.

import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import {
  formatQuotaResetText,
  isDirectlyCallableProtocol,
  isFreeOpencodeModel,
  modelProtocolFromPackage,
  normalizeServedModel,
  readFavorites,
  readSessionModelAsync,
  recordStatsAsync,
  rememberModelSelectionAsync,
  rememberSessionModelAsync,
  resolveModelAliases,
  parseServeToolCalls,
  createServeToolTagParser,
  sanitizeQuotaDetail,
  serveChat,
  splitModelVariant,
  startOpencodeServer,
  userAgent,
} from './opencode.js';
import { createServeToolBridge } from './serve-tool-bridge.js';
import { redactErrorText, redactSecrets, redactUrl } from './redact.js';
import { startRequestTrace } from './request-trace.js';
import { matchesModel, modelCapabilities } from './model-capabilities.js';
import { extractContextTokens, isContextGuardEnabled, parseScopedPath, resolveContextReserve } from './context.js';
import { resolveModelContextInfoFromModels } from './context-resolver.js';
import { createContextTracker } from './context-tracker.js';
import { constantTimeEqual, isJsonContentType, isLoopbackHostHeader } from './request-guards.js';
import {
  createResponsesStateStore,
  dispatchUniversalRequest,
  sendProtocolError,
} from './protocols/index.js';

// ---------------------------------------------------------------------------
// Model tier mapping
// ---------------------------------------------------------------------------

/**
 * Claude Code only keeps discovered gateway ids that look like Anthropic model
 * ids, so models are served as `claude-code/<provider>/<model-id>` (e.g.
 * `claude-code/opencode/iceman-free`). A model id that already begins with its
 * provider segment (NVIDIA's `nvidia/nemotron-...`) collapses that doubled
 * segment in the served id; routing still forwards the exact raw upstream id.
 */
export const MODEL_ID_PREFIX = 'claude-code';

export function servedModelId(provider, modelId) {
  let raw = String(modelId || '');
  while (raw.startsWith(MODEL_ID_PREFIX + '/')) raw = raw.slice(MODEL_ID_PREFIX.length + 1);
  const providerPrefix = `${provider}/`;
  const collapsed = raw.startsWith(providerPrefix) ? raw.slice(providerPrefix.length) : raw;
  return `${MODEL_ID_PREFIX}/${provider}/${collapsed}`;
}

/**
 * Strip a `claude-code/` prefix from a served id so both
 * `claude-code/<provider>/<model-id>` and `<provider>/<model-id>` normalize to
 * the same canonical form. Idempotent on ids without the prefix.
 */
export function normalizeModelId(id) {
  let ref = String(id || '');
  while (ref.startsWith(MODEL_ID_PREFIX + '/')) ref = ref.slice(MODEL_ID_PREFIX.length + 1);
  return ref;
}

function usesServeLane(provider, id) {
  return provider?.viaServe === true || provider?.integrationID === 'opencode' ||
    id === 'opencode' || id === 'opencode-go' || /^console-/.test(id);
}

const SESSION_PIN_RETRY_DELAY_MS = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract the Claude Code session id from metadata.user_id
 * (e.g. `user_abc_account_123_session_<uuid>`) or from a plain / resumed id.
 */
export function extractClaudeSessionId(input) {
  if (!input) return null;
  if (typeof input === 'object') {
    for (const key of ['user_id', 'session_id', 'sessionId', 'id']) {
      const hit = extractClaudeSessionId(input[key]);
      if (hit) return hit;
    }
    return null;
  }
  let raw = String(input).trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const hit = extractClaudeSessionId(parsed);
      if (hit) return hit;
    } catch {
      /* not JSON; scan the raw string below */
    }
  }
  if (UUID_RE.test(raw)) return raw;
  // Session marker followed by a UUID: `_session_<uuid>`, `session-<uuid>`,
  // `session=<uuid>`, `session:<uuid>`.
  const marker = /(?:^|[^a-z0-9])session(?:\s*[=:]\s*|[_-]|%3A)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(raw);
  if (marker) return marker[1];
  // Non-UUID session ids (tests / custom clients) after the same marker.
  const loose = /(?:^|[^a-z0-9])session(?:\s*[=:]\s*|[_-]|%3A)([A-Za-z0-9][A-Za-z0-9_-]{5,})/i.exec(raw);
  return loose ? loose[1] : null;
}

/**
 * Build the Anthropic-shaped /v1/models payload (models labelled by provider)
 * plus the served-id -> {provider, modelId} map.
 * models: [{ id: 'provider/model', provider, modelId, name, free, created_at? }]
 *
 * Model metadata has no reliable per-model creation timestamp, so `created_at`
 * is only emitted when the caller supplies one (`created_at`/`createdAt`);
 * OpenBridge never fabricates a constant date. Served-id collisions after
 * normalization are resolved deterministically (default route, then canonical
 * raw id, then lexical order), losers are omitted, and a warning is emitted.
 */
export function buildModelCatalog(models, { defaultRoute = null, favorites = null, warn = null, providers = null } = {}) {
  const favSet = new Set(
    (favorites || [])
      .map((f) => (typeof f === 'string' ? normalizeServedModel(f) : normalizeServedModel(null, f?.provider, f?.modelId)))
      .filter(Boolean)
      .map((s) => s.toLowerCase()),
  );
  // Dedupe on the provider/model pair case-insensitively: providers advertise
  // both `DeepSeek-V4-Flash` and `deepseek-v4-flash` and /model should list one.
  const seen = new Set();
  const picked = [];
  for (const m of models || []) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    const slash = m.id.indexOf('/');
    const provider = m.provider || (slash > 0 ? m.id.slice(0, slash) : 'opencode');
    const modelId = m.modelId || (m.id.startsWith(provider + '/') ? m.id.slice(provider.length + 1) : m.id);
    const key = `${provider}/${modelId}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const createdAtRaw = typeof m.createdAt === 'string' && m.createdAt.trim()
      ? m.createdAt.trim()
      : typeof m.created_at === 'string' && m.created_at.trim()
        ? m.created_at.trim()
        : null;
    const contextTokens = extractContextTokens(m);
    picked.push({
      provider,
      modelId,
      name: m.name && m.name !== modelId ? m.name : modelId,
      free: Boolean(m.free),
      isFavorite: favSet.has(servedModelId(provider, modelId).toLowerCase()),
      createdAt: createdAtRaw,
      contextTokens,
      capabilities: modelCapabilities(m),
      variants: !providers || usesServeLane(providers.get(provider), provider)
        ? Object.keys(m.variants || {}).filter((name) => /^[a-zA-Z0-9_.-]+$/.test(name) && m.variants[name]?.disabled !== true)
        : [],
    });
  }

  // The session's model leads the picker, then favorites; the rest stay in provider groups.
  const isDefault = (e) =>
    Boolean(defaultRoute && defaultRoute.provider === e.provider && defaultRoute.modelId === e.modelId);
  picked.sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)) || Number(b.isFavorite) - Number(a.isFavorite));

  const canonicalModelId = (e) => {
    let raw = String(e.modelId || '');
    while (raw.startsWith(`${MODEL_ID_PREFIX}/`)) raw = raw.slice(MODEL_ID_PREFIX.length + 1);
    const providerPrefix = `${e.provider}/`;
    return raw.startsWith(providerPrefix) ? raw.slice(providerPrefix.length) : raw;
  };
  const isCanonical = (e) => e.modelId === canonicalModelId(e);

  const byServed = new Map();
  for (const e of picked) {
    const served = servedModelId(e.provider, e.modelId);
    if (!byServed.has(served)) byServed.set(served, []);
    byServed.get(served).push(e);
  }

  const winners = new Set();
  const collisions = [];
  for (const [served, group] of byServed) {
    const ranked = [...group].sort((a, b) => {
      const defaultDelta = Number(isDefault(b)) - Number(isDefault(a));
      if (defaultDelta !== 0) return defaultDelta;
      const canonicalDelta = Number(isCanonical(b)) - Number(isCanonical(a));
      if (canonicalDelta !== 0) return canonicalDelta;
      return a.modelId.localeCompare(b.modelId) || a.provider.localeCompare(b.provider);
    });
    const winner = ranked[0];
    winners.add(winner);
    if (group.length > 1) {
      const shadowed = group
        .filter((e) => e !== winner)
        .map((e) => ({ provider: e.provider, modelId: e.modelId }));
      collisions.push({
        servedId: served,
        kept: { provider: winner.provider, modelId: winner.modelId },
        shadowed,
      });
      if (typeof warn === 'function') {
        warn(
          `[openbridge] model id collision for ${served}: keeping ${winner.provider}/${winner.modelId}, ignoring ${shadowed
            .map((e) => `${e.provider}/${e.modelId}`)
            .join(', ')}`,
        );
      }
    }
  }

  const ordered = picked.filter((e) => winners.has(e));
  const data = [];
  const entries = [];
  const variantsByModel = new Map();
  const aliasMap = new Map();
  // Reserve every winning served id first so a generated alias from one model
  // can never overwrite another model's canonical served id.
  for (const e of ordered) {
    const served = servedModelId(e.provider, e.modelId);
    aliasMap.set(served, { provider: e.provider, modelId: e.modelId });
  }
  for (const e of ordered) {
    const route = { provider: e.provider, modelId: e.modelId };
    const served = servedModelId(e.provider, e.modelId);
    // Accept the clean, raw and legacy/prefixed forms too, so resumed
    // transcripts and `-m <provider>/<model>` resolve to the same route.
    for (const alias of [
      normalizeModelId(served),
      `${e.provider}/${e.modelId}`,
      `${MODEL_ID_PREFIX}/${e.provider}/${e.modelId}`,
    ]) {
      if (!alias || aliasMap.has(alias)) continue;
      aliasMap.set(alias, route);
    }
    const { outputTokens, ...capabilities } = e.capabilities;
    const entry = {
      type: 'model',
      ...capabilities,
      free: e.free,
      id: served,
      display_name: `${e.provider} \u00b7 ${e.name}`,
      is_favorite: Boolean(e.isFavorite),
    };
    if (outputTokens) entry.max_output_tokens = outputTokens;
    if (e.createdAt) entry.created_at = e.createdAt;
    if (e.variants.length) {
      entry.variants = e.variants;
      variantsByModel.set(served, e.variants);
    }
    if (e.contextTokens) {
      entry.max_input_tokens = e.contextTokens;
      entry.context_window = e.contextTokens;
    }
    data.push(entry);
    const item = {
      id: served,
      data: entry,
      provider: e.provider,
      modelId: e.modelId,
      name: e.name,
      free: e.free,
      isFavorite: Boolean(e.isFavorite),
      createdAt: e.createdAt,
      contextTokens: e.contextTokens,
      ...e.capabilities,
    };
    entries.push(item);
    for (const variant of e.variants) {
      const id = `${served}#${variant}`;
      if (aliasMap.has(id)) continue;
      aliasMap.set(id, { ...route, variant });
      const dataEntry = { ...entry, id, display_name: `${entry.display_name} · ${variant}` };
      data.push(dataEntry);
      entries.push({ ...item, id, data: dataEntry, variant });
    }
  }
  return {
    data,
    entries,
    aliasMap,
    variantsByModel,
    collisions,
    first_id: data.length ? data[0].id : null,
    last_id: data.length ? data[data.length - 1].id : null,
  };
}

/**
 * Resolve the model Claude Code asks for into {provider, modelId}:
 *  1. exact served discovery id (`claude-code/<provider>/<model>`, incl. legacy claude-ob- ids)
 *  2. raw `<provider>/<model-id>` when that provider is connected
 *  3. haiku-tier names (background/sub-agent calls) -> the haiku route
 *  4. anything else (bare ids, Claude Code built-ins) -> the default route
 */
const HAIKU_TIER_RE = /^(?:(?:claude-(?:[a-z0-9.-]+-)?)?haiku(?:-\d+(?:[-.]\d+)*)?|small[-_]?fast)(?:\[\d+[mk]\])?$/i;
const ALIAS_TIER_RE = /^(?:(?:claude-(?:[a-z0-9.-]+-)?)?(?:haiku|sonnet|opus)(?:-\d+(?:[-.]\d+)*)?|small[-_]?fast|background|auxiliary|subagent)(?:\[\d+[mk]\])?$/i;
const BACKGROUND_ALIAS_KEYS = new Set(['haiku', 'small-fast', 'small_fast', 'smallfast', 'background', 'auxiliary', 'subagent']);
const lookupCustomAlias = (key, map) => (map?.size && key ? map.get(key) || map.get(key.toLowerCase()) || null : null);

export function parseModelRef(requested, { providers, defaultRoute, haikuRoute, aliasMap, customAliases } = {}) {
  let m = String(requested || '');
  const bracket = m.indexOf('['); // strip context-window suffixes like "[1m]"
  if (bracket > 0) m = m.slice(0, bracket);
  if (!m) return defaultRoute;
  const alias = (key) => (aliasMap && aliasMap.size ? aliasMap.get(key) : undefined);
  let hit = alias(m) || lookupCustomAlias(m, customAliases);
  if (hit) return hit;
  let ref = normalizeModelId(m);
  if (ref.startsWith('claude-ob-')) ref = ref.slice('claude-ob-'.length); // legacy 0.1.x ids
  if (ref !== m) {
    hit = alias(ref) || alias(`${MODEL_ID_PREFIX}/${ref}`) || lookupCustomAlias(ref, customAliases);
    if (hit) return hit;
  }
  const slash = ref.indexOf('/');
  if (slash > 0 && providers) {
    const provider = ref.slice(0, slash);
    const { modelId, variant } = splitModelVariant(ref.slice(slash + 1));
    const has = typeof providers.has === 'function' ? providers.has(provider) : Boolean(providers[provider]);
    if (has) {
      // Collapsed served ids lose a doubled provider segment; recover the raw
      // upstream id from the alias map when it is known.
      const route = alias(`${provider}/${modelId}`) || { provider, modelId };
      return variant ? { ...route, variant } : route;
    }
  }
  if (HAIKU_TIER_RE.test(ref) && haikuRoute) return haikuRoute;
  return defaultRoute;
}

/** Claude-family ids are served natively by Zen's Anthropic /messages surface. */
export function modelFamily(modelId) {
  return /claude|anthropic/i.test(modelId || '') ? 'anthropic' : 'openai';
}

// ---------------------------------------------------------------------------
// Defensive JSON repair for tool-call arguments
// ---------------------------------------------------------------------------

/** Balance unclosed braces/brackets, string-aware. */
function balanceBraces(s) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
    }
  }
  return s + stack.reverse().join('');
}

/**
 * Best-effort repair of tool-call argument JSON emitted by chatty or
 * truncated free-tier models. Falls back to {} — a tool call with empty input
 * is recoverable by Claude Code; a malformed one is not.
 */
export function repairJson(input) {
  if (typeof input !== 'string') return {};
  let s = input.trim();
  if (!s) return {};
  // Cut wrapper chatter ("Sure! Here is the JSON: {...}") down to the outer object.
  const firstOpen = s.search(/[{\[]/);
  const lastClose = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (firstOpen >= 0 && lastClose > firstOpen) {
    const candidate = s.slice(firstOpen, lastClose + 1);
    try {
      return JSON.parse(candidate);
    } catch {
      s = candidate;
    }
  }
  try {
    return JSON.parse(s);
  } catch { /* continue */ }
  // Single-quoted keys/values (only when no double quotes exist to collide with).
  if (!s.includes('"')) {
    try {
      return JSON.parse(s.replace(/'/g, '"'));
    } catch { /* continue */ }
  }
  // Unquoted bare keys: {foo: 1} -> {"foo": 1}
  const quoted = s.replace(/([{,]\s*)([A-Za-z_$][\w$-]*)(\s*:)/g, '$1"$2"$3');
  try {
    return JSON.parse(quoted);
  } catch { /* continue */ }
  // Trailing commas.
  const noTrail = quoted.replace(/,(\s*[}\]])/g, '$1');
  try {
    return JSON.parse(noTrail);
  } catch { /* continue */ }
  // Unbalanced brackets.
  const balanced = balanceBraces(noTrail);
  try {
    return JSON.parse(balanced);
  } catch { /* continue */ }
  // Last resort: truncate to the last complete member, then balance.
  for (let i = balanced.length - 1; i > 1; i--) {
    if (balanced[i] === '}' || balanced[i] === ']' || balanced[i] === ',') {
      try {
        const v = JSON.parse(balanceBraces(balanced.slice(0, i)));
        if (v && typeof v === 'object') return v;
      } catch { /* keep cutting */ }
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// Request translation: Anthropic -> OpenAI
// ---------------------------------------------------------------------------

function systemToText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n\n');
  }
  return '';
}

/**
 * Remove stale model-identity claims from Claude Code's system/context
 * messages. Claude Code may include lines such as "You are powered by the
 * model named … The exact model ID is …"; after a mid-session /model switch
 * those would tell the new upstream model it is the previous one.
 */
export function sanitizeModelIdentityText(text, model = '') {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  out = out.replace(
    /^.*\bYou are powered by the model named\b.*$/gim,
    'You are an AI assistant accessed through OpenBridge.',
  );
  out = out.replace(/^.*\bThe exact model ID is\b.*$/gim, '');
  // Also catch inline identity notes that share a line with other context.
  out = out.replace(
    /You are powered by the model named[\s\S]*?The exact model ID is[^.\n]*\.?/gi,
    'You are an AI assistant accessed through OpenBridge.',
  );
  if (model) {
    out = out.replace(/^\s*The exact model ID is[^\n]*$/gim, '');
  }
  return out;
}

function sanitizeSystem(system, targetModel) {
  if (typeof system === 'string') return sanitizeModelIdentityText(system, targetModel);
  if (Array.isArray(system)) {
    return system.map((b) => {
      if (!b || typeof b !== 'object') return b;
      if (b.type === 'text' && typeof b.text === 'string') {
        return { ...b, text: sanitizeModelIdentityText(b.text, targetModel) };
      }
      return b;
    });
  }
  return system;
}

// Inline image guardrails: images arrive either as top-level message blocks or
// nested inside tool_result content. Bound the per-image payload and the total
// count before a base64 string is embedded into a (larger) data URL.
const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_IMAGES_PER_REQUEST = 20;
const ALLOWED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Reject a malformed `/v1/messages` body before routing or translation:
 * the body must be a JSON object with a `messages` array of message objects.
 */
function validateMessagesBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'OpenBridge: request body must be a JSON object');
  }
  if (!Array.isArray(body.messages)) {
    throw httpError(400, 'OpenBridge: request body must include a messages array');
  }
  if (body.messages.some((message) => !message || typeof message !== 'object' || Array.isArray(message))) {
    throw httpError(400, 'OpenBridge: each message in request body must be an object');
  }
}

/**
 * Reject a malformed `max_tokens` before the request reaches the upstream
 * provider: the value must be a positive, finite, safe integer. An omitted
 * value keeps the translator default; anything else fails with a 400.
 */
function validateMaxTokens(body) {
  const raw = body?.max_tokens;
  if (raw === undefined) return;
  if (typeof raw !== 'number' || positiveInt(raw) === null) {
    throw httpError(400, 'OpenBridge: max_tokens must be a positive finite integer');
  }
}

/** Estimated decoded size of a base64 string, without allocating a buffer. */
function base64DecodedBytes(data) {
  if (typeof data !== 'string' || !data) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/**
 * Reject inline images that are unsafe to buffer or forward: unknown media
 * types (400), too many images in one request (400) and oversized base64
 * payloads (413). URL images are not buffered, but still count toward the cap.
 */
function validateInlineImages(body, { maxImageBytes, maxImagesPerRequest } = {}) {
  const imageLimit = positiveInt(maxImageBytes) ?? DEFAULT_MAX_IMAGE_BYTES;
  const countLimit = positiveInt(maxImagesPerRequest) ?? DEFAULT_MAX_IMAGES_PER_REQUEST;
  let count = 0;
  const checkBlock = (block) => {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'image') {
      count += 1;
      if (count > countLimit) {
        throw httpError(400, `OpenBridge: too many images in request (max ${countLimit})`);
      }
      const src = block.source;
      if (!src || typeof src !== 'object' || src.type !== 'base64') return;
      const media = typeof src.media_type === 'string' ? src.media_type.toLowerCase() : '';
      if (!ALLOWED_IMAGE_MEDIA_TYPES.has(media)) {
        throw httpError(
          400,
          `OpenBridge: unsupported image media_type "${src.media_type || ''}" (allowed: ${[...ALLOWED_IMAGE_MEDIA_TYPES].join(', ')})`,
        );
      }
      const bytes = base64DecodedBytes(src.data);
      if (bytes > imageLimit) {
        throw httpError(413, `OpenBridge: image exceeds the ${imageLimit}-byte limit`);
      }
      return;
    }
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      for (const inner of block.content) checkBlock(inner);
    }
  };
  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) checkBlock(block);
  }
}

function imageBlockToOpenai(block) {
  const src = block.source || {};
  if (src.type === 'url' && src.url) return { type: 'image_url', image_url: { url: src.url } };
  if (src.type === 'base64' && src.data) {
    const media = src.media_type || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${media};base64,${src.data}` } };
  }
  return null;
}

function anthropicToolsToOpenai(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const t of tools) {
    // Anthropic tool objects are {name, description, input_schema}; `type` is
    // optional in the wire spec, so only a missing name disqualifies a tool.
    if (!t || !t.name) continue;
    out.push({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    });
  }
  return out.length ? out : undefined;
}

function anthropicToolChoiceToOpenai(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') {
    return choice === 'any' ? 'required' : choice; // auto | none | required
  }
  if (typeof choice === 'object') {
    switch (choice.type) {
      case 'auto':
        return 'auto';
      case 'none':
        // Anthropic's {type:"none"} means "do not call any tool". Mapping it
        // to "auto" let upstream models call tools anyway.
        return 'none';
      case 'any':
        return 'required';
      case 'tool':
        return { type: 'function', function: { name: choice.name } };
      default:
        // Never silently downgrade an unknown/unsupported choice to "auto":
        // that changes the caller's tool policy behind its back.
        throw httpError(
          400,
          `OpenBridge: unsupported tool_choice type ${JSON.stringify(choice.type)}`,
        );
    }
  }
  return undefined;
}

function errorPrefix(text, isError) {
  return isError && !/^error:/i.test(text) ? `Error: ${text}` : text;
}

/**
 * Convert an Anthropic tool_result content payload into OpenAI `role:"tool"`
 * content. Vision-capable targets receive real image_url parts; the literal
 * `[image]` placeholder is only used for an image block that cannot be
 * encoded (missing/unsupported source).
 */
function toolResultToOpenaiContent(content, isError) {
  if (typeof content === 'string') return errorPrefix(content, isError);
  if (content && !Array.isArray(content) && typeof content === 'object') {
    return errorPrefix(JSON.stringify(content), isError);
  }
  if (!Array.isArray(content)) return '';
  let hasImage = false;
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      if (b !== null && b !== undefined) parts.push({ type: 'text', text: String(b) });
      continue;
    }
    if (b.type === 'text') {
      if (b.text) parts.push({ type: 'text', text: b.text });
      continue;
    }
    if (b.type === 'image') {
      const img = imageBlockToOpenai(b);
      if (img) {
        hasImage = true;
        parts.push(img);
      } else {
        parts.push({ type: 'text', text: '[image]' });
      }
    }
  }
  if (!hasImage) {
    const text = parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
    return errorPrefix(text, isError);
  }
  if (isError) {
    const firstText = parts.find((part) => part.type === 'text');
    if (firstText) firstText.text = errorPrefix(firstText.text, true);
    else parts.unshift({ type: 'text', text: 'Error:' });
  }
  return parts;
}

function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

function assembleOpenaiContent(parts) {
  if (!parts.length) return null;
  if (parts.some((part) => part.type === 'image_url')) return parts;
  return parts.map((part) => part.text).join('\n\n');
}

const INLINE_SYSTEM_ROLES = new Set(['system', 'developer', 'context']);

function inlineSystemText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/**
 * Claude Code sends mid-conversation reminders as `role: "system"` entries in
 * `messages[]` (today's date, invoked skills, auto-mode notes). OpenAI-chat
 * upstreams expect a single leading system message, and a system message that
 * follows the user turn makes models answer the notice instead of the user's
 * text (observed: the user's "2" was ignored because the trailing skills
 * notice came last). Fold those entries into the nearest user turn as
 * `<system-reminder>` blocks prefixed before the user's own text, so the
 * converted list still ends with the user's message. Entries with no user
 * turn to attach to stay `system` messages, as before.
 */
export function foldInlineSystemMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = messages.map((m) => (m && typeof m === 'object' ? { ...m } : m));
  const pending = new Map(); // target index -> [{ index, text }]
  const roleOf = (m) => String(m?.role || '').toLowerCase();
  const isUser = (m) => Boolean(m) && roleOf(m) === 'user';
  let seenConversationTurn = false; // any user/assistant entry seen so far
  for (let i = 0; i < out.length; i += 1) {
    const m = out[i];
    if (!m || typeof m !== 'object') continue;
    const role = roleOf(m);
    if (role === 'user' || role === 'assistant') seenConversationTurn = true;
    if (!INLINE_SYSTEM_ROLES.has(role)) continue;
    // Leading system/context entries (before the first user turn) stay system
    // messages: convertMessage sanitises them as before.
    if (!seenConversationTurn) continue;
    const text = inlineSystemText(m.content).trim();
    out[i] = null;
    if (!text) continue;
    // Nearest user turn before this note, without crossing an assistant turn;
    // otherwise the next user turn; otherwise any earlier user turn.
    let target = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = out[j];
      if (!prev) continue;
      if (roleOf(prev) === 'assistant') break;
      if (isUser(prev)) { target = j; break; }
    }
    if (target === -1) {
      for (let j = i + 1; j < out.length; j += 1) {
        if (isUser(out[j])) { target = j; break; }
      }
    }
    if (target === -1) {
      for (let j = i - 1; j >= 0; j -= 1) {
        if (isUser(out[j])) { target = j; break; }
      }
    }
    if (target === -1) {
      out[i] = m; // nothing to fold into: keep it as a system message
      continue;
    }
    const list = pending.get(target) || [];
    list.push({ index: i, text });
    pending.set(target, list);
  }
  for (const [target, list] of pending) {
    const msg = out[target];
    const reminder = list
      .sort((a, b) => a.index - b.index)
      .map((entry) => `<system-reminder>\n${entry.text}\n</system-reminder>`)
      .join('\n\n');
    if (typeof msg.content === 'string') {
      out[target] = { ...msg, content: msg.content ? `${reminder}\n\n${msg.content}` : reminder };
    } else if (Array.isArray(msg.content)) {
      out[target] = { ...msg, content: [{ type: 'text', text: reminder }, ...msg.content] };
    } else {
      out[target] = { ...msg, content: reminder };
    }
  }
  return out.filter(Boolean);
}

function convertMessage(msg, out, { targetModel = '' } = {}) {
  const rawRole = String(msg?.role || '').toLowerCase();
  if (rawRole === 'system' || rawRole === 'developer' || rawRole === 'context') {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter((b) => b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string')
              .map((b) => b.text)
              .join('\n')
          : '';
    const clean = sanitizeModelIdentityText(text, targetModel).trim();
    if (clean) out.push({ role: 'system', content: clean });
    return;
  }
  const role = rawRole === 'assistant' ? 'assistant' : 'user';
  if (typeof msg.content === 'string') {
    if (msg.content.length) out.push({ role, content: msg.content });
    return;
  }
  if (!Array.isArray(msg.content)) return;

  const contentParts = [];
  const reasoningParts = [];
  const toolCalls = [];
  const toolMessages = [];

  for (const block of msg.content) {
    if (!block || typeof block !== 'object') continue;
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length) contentParts.push({ type: 'text', text: block.text });
        break;
      case 'image': {
        const img = imageBlockToOpenai(block);
        if (img) contentParts.push(img);
        break;
      }
      case 'tool_use':
        toolCalls.push({
          id: block.id || `call_${randomUUID()}`,
          type: 'function',
          function: {
            name: block.name || 'unknown_tool',
            arguments: safeStringify(block.input),
          },
        });
        break;
      case 'tool_result':
        toolMessages.push({
          role: 'tool',
          tool_call_id: block.tool_use_id || '',
          content: toolResultToOpenaiContent(block.content, block.is_error),
        });
        break;
      case 'thinking':
        // Preserve prior-turn reasoning in the provider reasoning field
        // (DeepSeek-style) instead of silently dropping it.
        if (typeof block.thinking === 'string' && block.thinking.length) reasoningParts.push(block.thinking);
        break;
      case 'redacted_thinking':
        // Encrypted reasoning cannot be decoded for an OpenAI target; keep an
        // explicit marker so the context is never silently discarded.
        reasoningParts.push('[redacted_thinking]');
        break;
      // document / server_tool_use / web_search_tool_result have no
      // OpenAI-chat representation upstream.
      default:
        break;
    }
  }
  const reasoningContent = reasoningParts.length ? reasoningParts.join('\n\n') : '';

  if (role === 'assistant') {
    if (toolCalls.length) {
      out.push({
        role: 'assistant',
        content: assembleOpenaiContent(contentParts.filter((part) => part.type === 'text')) || '',
        tool_calls: toolCalls,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      });
    } else if (contentParts.length || reasoningContent) {
      out.push({
        role: 'assistant',
        content: assembleOpenaiContent(contentParts) || '',
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      });
    }
    return;
  }

  const main = assembleOpenaiContent(contentParts);
  // OpenAI Chat Completions requires `tool` responses to immediately follow the
  // preceding `assistant` tool_calls message before any subsequent `user` turn.
  for (const t of toolMessages) out.push(t);
  if (main !== null) out.push({ role: 'user', content: main });
}

/**
 * Translate an Anthropic /v1/messages request body into an OpenAI
 * chat-completions body. `model`/`haikuModel` are the resolved OpenCode ids.
 */
export function anthropicToOpenai(body, { model, haikuModel, maxImageBytes, maxImagesPerRequest } = {}) {
  validateInlineImages(body, { maxImageBytes, maxImagesPerRequest });
  validateMaxTokens(body);
  // Tier-aware target resolution for direct/legacy callers; the proxy router
  // passes an already-resolved model and haikuModel === model.
  const requested = String(body.model || '').toLowerCase().trim();
  const target = !requested ? model : HAIKU_TIER_RE.test(requested) && haikuModel ? haikuModel : model;
  const out = {
    model: target,
    messages: [],
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens === undefined ? 8192 : body.max_tokens,
  };
  if (out.stream) out.stream_options = { include_usage: true };

  const systemText = sanitizeModelIdentityText(systemToText(body.system), target);
  if (systemText) out.messages.push({ role: 'system', content: systemText });

  const tools = anthropicToolsToOpenai(body.tools);
  if (tools) out.tools = tools;
  const toolChoice = anthropicToolChoiceToOpenai(body.tool_choice);
  if (toolChoice !== undefined) out.tool_choice = toolChoice;
  if (body.tool_choice && typeof body.tool_choice === 'object' && body.tool_choice.disable_parallel_tool_use === true) {
    out.parallel_tool_calls = false;
  }

  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    out.stop = body.stop_sequences.slice(0, 4);
  }

  for (const msg of foldInlineSystemMessages(body.messages || [])) convertMessage(msg, out.messages, { targetModel: target });
  return out;
}

// ---------------------------------------------------------------------------
// Response translation: OpenAI -> Anthropic (non-streaming)
// ---------------------------------------------------------------------------

function mapFinishReason(finishReason, hasToolCalls) {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return hasToolCalls ? 'tool_use' : 'end_turn';
  }
}

export function parseToolArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return repairJson(raw);
  }
}

/** True when raw tool arguments are already a complete JSON value. */
function isCompleteJsonText(raw) {
  try {
    JSON.parse(String(raw));
    return true;
  } catch {
    return false;
  }
}

function upstreamModel(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return model === 'unknown' ? '' : model;
}

/** Translate an OpenAI chat-completion JSON response into an Anthropic message. */
export function openaiToAnthropic(resp, servedModel, requestBody) {
  const choice = resp?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  const text = typeof msg.content === 'string' ? stripDsmlTags(msg.content) : '';
  // Keep provider reasoning separate from visible assistant text. It becomes
  // a real Anthropic `thinking` block rather than leaking chain-of-thought
  // into the user-visible answer.
  const reasoningRaw = typeof msg.reasoning === 'string' ? msg.reasoning : typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
  const reasoning = stripDsmlTags(reasoningRaw);
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning });
  if (text) content.push({ type: 'text', text });

  for (const tc of msg.tool_calls || []) {
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${randomUUID()}`,
      name: tc.function?.name || 'unknown_tool',
      input: parseToolArguments(tc.function?.arguments),
    });
  }
  // Legacy OpenAI `function_call` responses must synthesize a real tool_use
  // block so stop_reason "tool_use" never arrives without a matching block.
  if (msg.function_call && typeof msg.function_call === 'object') {
    content.push({
      type: 'tool_use',
      id: msg.function_call.id || `toolu_${randomUUID()}`,
      name: msg.function_call.name || 'unknown_tool',
      input: parseToolArguments(msg.function_call.arguments),
    });
  }

  if (!content.length) content.push({ type: 'text', text: '' });

  const hasToolCalls = (msg.tool_calls || []).length > 0 || Boolean(msg.function_call);
  const responseId = resp?.id ? String(resp.id) : '';
  return {
    id: responseId ? (responseId.startsWith('msg_') ? responseId : `msg_${responseId}`) : `msg_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: servedModel || resp?.model || 'unknown',
    content,
    stop_reason: mapFinishReason(choice.finish_reason, hasToolCalls),
    stop_sequence: null,
    usage: streamUsage(
      resp?.usage,
      requestBody,
      requestBody ? () => contentOutputChars(content) : () => 0,
    ),
  };
}

// ---------------------------------------------------------------------------
// Token estimation (count_tokens endpoint + stream usage)
// ---------------------------------------------------------------------------

export function estimateTokens(body) {
  let tokens = 0;
  const count = (s) => {
    if (typeof s !== 'string') return;
    tokens += Math.max(1, Math.ceil(s.length / 4));
  };
  const sys = systemToText(body?.system);
  if (sys) tokens += Math.ceil(sys.length / 4) + 4;
  if (Array.isArray(body?.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && block.type !== 'text' && typeof block.text !== 'string') count(safeStringify(block));
      else if (typeof block === 'string') count(block);
    }
  }
  const countNested = (value) => {
    if (typeof value === 'string') count(value);
    else if (Array.isArray(value)) for (const item of value) countNested(item);
    else if (value && typeof value === 'object') {
      if (value.type === 'image') tokens += 1000;
      else if (typeof value.text === 'string') count(value.text);
      else count(safeStringify(value));
    }
  };
  for (const tool of body?.tools || []) count(safeStringify(tool));
  if (body?.tool_choice) count(safeStringify(body.tool_choice));
  for (const msg of body?.messages || []) {
    tokens += 4;
    if (typeof msg.content === 'string') {
      count(msg.content);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') count(b.text);
      else if (b.type === 'image') tokens += 1000; // rough vision overhead
      else if (b.type === 'thinking' || b.type === 'redacted_thinking') count(b.thinking || b.data);
      else if (b.type === 'tool_result') {
        countNested(b.content);
      } else if (b.type === 'tool_use') {
        count(b.name);
        count(safeStringify(b.input));
      } else {
        count(safeStringify(b));
      }
    }
  }
  return Math.max(1, tokens);
}

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Usage frames carry cumulative counts. A partial update can omit earlier totals.
function mergeUsage(previous, update) {
  if (!update) return previous;
  const mergeCounts = (before, after) => {
    const merged = { ...before, ...after };
    for (const [key, count] of Object.entries(before || {})) {
      if (tokenCount(count) != null && tokenCount(merged[key]) == null) merged[key] = count;
    }
    return merged;
  };
  const usage = mergeCounts(previous, update);
  if (previous?.prompt_tokens_details) {
    usage.prompt_tokens_details = mergeCounts(previous.prompt_tokens_details, update.prompt_tokens_details);
  }
  return usage;
}

function streamUsage(usage, requestBody, outputChars) {
  const prompt = tokenCount(usage?.prompt_tokens) ?? (requestBody ? estimateTokens(requestBody) : 0);
  const cached = tokenCount(usage?.prompt_tokens_details?.cached_tokens);
  const written = tokenCount(usage?.prompt_tokens_details?.cache_write_tokens);
  // OpenAI includes cache reads and writes in the prompt total. Anthropic counts them separately.
  return {
    input_tokens: Math.max(0, prompt - (cached ?? 0) - (written ?? 0)),
    ...(cached !== undefined && { cache_read_input_tokens: cached }),
    ...(written !== undefined && { cache_creation_input_tokens: written }),
    output_tokens: tokenCount(usage?.completion_tokens) ?? Math.ceil(outputChars() / 4),
  };
}

function contentOutputChars(content) {
  return content.reduce((sum, block) => sum + (block.text ?? block.thinking ?? safeStringify(block.input)).length, 0);
}

/** Emit a complete Anthropic SSE document for one OpenAI JSON completion. */
export function bridgeNonStreamIntoSse(openaiResp, requestedModel, writeEvent, requestBody) {
  const anthropic = openaiToAnthropic(openaiResp, requestedModel);
  const usage = streamUsage(openaiResp?.usage, requestBody, () => contentOutputChars(anthropic.content));
  writeEvent('message_start', {
    type: 'message_start',
    message: {
      id: anthropic.id,
      type: 'message',
      role: 'assistant',
      model: anthropic.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { ...usage, output_tokens: 0 },
    },
  });
  writeEvent('ping', { type: 'ping' });
  anthropic.content.forEach((block, i) => {
    const startBlock = block.type === 'text'
      ? { type: 'text', text: '' }
      : block.type === 'thinking'
        ? { type: 'thinking', thinking: '' }
        : { type: 'tool_use', id: block.id, name: block.name, input: {} };
    writeEvent('content_block_start', { type: 'content_block_start', index: i, content_block: startBlock });
    if (block.type === 'text' && block.text) {
      writeEvent('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: block.text } });
    } else if (block.type === 'thinking' && block.thinking) {
      writeEvent('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: block.thinking } });
    } else if (block.type === 'tool_use') {
      writeEvent('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: safeStringify(block.input) } });
    }
    writeEvent('content_block_stop', { type: 'content_block_stop', index: i });
  });
  writeEvent('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: anthropic.stop_reason, stop_sequence: null },
    usage,
  });
  writeEvent('message_stop', { type: 'message_stop' });
  return { usage, estimatedInput: tokenCount(openaiResp?.usage?.prompt_tokens) === undefined, estimatedOutput: tokenCount(openaiResp?.usage?.completion_tokens) === undefined };
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

function normalizeSseLines(text) {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

// A bare CR ends a line immediately. If the LF arrives in a later read,
// consume it as part of the same ending, even across empty decoder output.
function createSseLineNormalizer() {
  let previousCR = false;
  return (text) => {
    if (!text) return '';
    if (previousCR && text.startsWith('\n')) text = text.slice(1);
    previousCR = text.endsWith('\r');
    return normalizeSseLines(text);
  };
}

/** Parse a raw SSE document into [{event, data}] (data JSON-parsed when possible). */
export function parseSseEvents(rawText) {
  const events = [];
  for (const block of normalizeSseLines(String(rawText)).split('\n\n')) {
    if (!block.trim()) continue;
    let eventName = null;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
    events.push({ event: eventName, data });
  }
  return events;
}

/**
 * Stateful translator: OpenAI chat-completion stream chunks -> compliant
 * Anthropic SSE events. Leading text streams live; tool-call arguments are
 * buffered per tool index and flushed (repaired) when the call completes so
 * malformed JSON from free-tier models never breaks Claude Code's tool loop.
 */
// DeepSeek-style DSML tool framing that some providers leak into visible text,
// e.g. `<\u200b/\uff5cDSML\uff5c calls>` (zero-width space after `<`, full-width
// bars). Only the framing tags are stripped; the surrounding text stays.
const DSML_TAG_RE = /<[\u200b\u200c\u200d\ufeff]*\/?\s*[\uff5c|]\s*DSML\s*[\uff5c|][^>]*>/gi;

/** Could this trailing fragment (starting at `<`) still become a DSML tag? */
function looksLikePartialDsmlTag(tail) {
  const m = /^<[\u200b\u200c\u200d\ufeff]*\/?\s*([\s\S]*)$/.exec(tail);
  if (!m) return false;
  const rest = m[1];
  if (!rest) return true; // "<", "<\u200b", "</", "<\u200b/"
  if (!/^[\uff5c|]/.test(rest)) return false;
  const afterBar = rest.slice(1).replace(/^\s+/, '').toUpperCase();
  if (!afterBar) return true; // "<\u200b\uff5c"
  if (afterBar.startsWith('DSML')) return true; // "DSML" or "DSML\uff5c..." before ">"
  return 'DSML'.startsWith(afterBar); // "D", "DS", "DSM"
}

/**
 * Chunk-safe tag stripper used by streaming and non-streaming text output.
 *
 * `think` removes leaked reasoning wrappers (`<think>...</think>` blocks and
 * stray closers like `</think:6124c78e>`); `dsml` removes leaked DeepSeek
 * DSML framing tags (`<\u200b/\uff5cDSML\uff5c calls>` and friends). Only a
 * trailing fragment that could still become one of those tags is held back at
 * a chunk boundary, so ordinary `<` text (code, HTML) is emitted untouched
 * and is never delayed past the next chunk.
 */
function createStreamingTagStripper({ think = true, dsml = true } = {}) {
  let carry = '';
  const TAGS = /<\/?(?:think|thinking|reasoning)(?::[^>]*)?>/gi;
  const BLOCKS = /<(?:think|thinking|reasoning)(?::[^>]*)?>[\s\S]*?<\/(?:think|thinking|reasoning)(?::[^>]*)?>/gi;
  const TAG_WORDS = ['think', 'thinking', 'reasoning'];
  // Could this trailing fragment still become a reasoning tag? Handles a chunk
  // boundary in the middle of the keyword ("<thi") as well as in the suffix.
  const looksLikePartialThinkTag = (s) => {
    const m = /^<(\/?)([a-z]*)(?::[^>]*)?$/i.exec(s);
    if (!m) return false;
    const word = m[2].toLowerCase();
    if (!word) return true; // "<" or "</"
    return TAG_WORDS.some((w) => w.startsWith(word));
  };
  const strip = (text) => {
    let out = String(text);
    if (think) out = out.replace(BLOCKS, '').replace(TAGS, '');
    if (dsml) out = out.replace(DSML_TAG_RE, '');
    return out;
  };
  return {
    push(chunk) {
      let text = carry + String(chunk || '');
      carry = '';
      text = strip(text);
      // Hold only a trailing fragment that could still close into a tag.
      const lt = text.lastIndexOf('<');
      if (lt !== -1) {
        const tail = text.slice(lt);
        if (!tail.includes('>')) {
          const partial = (think && looksLikePartialThinkTag(tail)) || (dsml && looksLikePartialDsmlTag(tail));
          if (partial) {
            carry = tail;
            text = text.slice(0, lt);
          }
        }
      }
      return text;
    },
    flush() {
      const out = strip(carry);
      carry = '';
      return out;
    },
  };
}

/**
 * Free models (big-pickle, iceman-free, ...) occasionally leak reasoning
 * wrappers into visible text: `<think>...</think>` blocks or stray closers like
 * `</think:6124c78e>`, and DeepSeek-style DSML framing tags. Strip them from
 * text output only; genuine thinking blocks are separate content blocks and
 * stay untouched.
 *
 * Streaming-safe: a partially received tag at a chunk boundary is held back
 * until the next chunk (or flush()).
 */
export function createThinkStripper() {
  return createStreamingTagStripper({ think: true, dsml: true });
}

/** Chunk-safe DSML framing stripper (no reasoning-tag handling). */
export function createDsmlStripper() {
  return createStreamingTagStripper({ think: false, dsml: true });
}

/** Strip leaked reasoning tags from a complete string. */
export function stripThinkTags(text) {
  const stripper = createThinkStripper();
  return stripper.push(text) + stripper.flush();
}

/** Strip leaked DSML framing tags from a complete string. */
export function stripDsmlTags(text) {
  const stripper = createDsmlStripper();
  return stripper.push(text) + stripper.flush();
}

// Some providers repeat the full field on every argument delta. Others
// split it across frames. Only suppress an exact repeat of the field so far.
function appendToolField(current, part) {
  return !part || part === current ? current : current + part;
}

export function createAnthropicSseSink(writeEvent, { sanitizeThink = false, requestBody, defaultModel = 'unknown', liveTools = false, resolveModel = (value) => value } = {}) {
  // DSML framing tags are stripped from every lane; reasoning wrappers keep
  // their explicit opt-in (sanitizeThink).
  const stripper = sanitizeThink ? createThinkStripper() : createDsmlStripper();
  const thinkStripper = createThinkStripper();
  let started = false;
  let finished = false;
  let finishReason = null;
  let usage;
  let outputChars = 0;
  const currentUsage = () => streamUsage(usage, requestBody, () => outputChars);
  const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  let blockIndex = 0;
  let textBlockIndex = -1;
  let thinkingBlockIndex = -1;
  let liveToolCount = 0;
  const toolBlocks = new Map(); // OpenAI tool index -> Anthropic tool block state
  let lastTool = null;

  let reportedModel;
  const ensureStarted = (model) => {
    if (started) return;
    started = true;
    writeEvent('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: resolveModel(model || reportedModel) || defaultModel || 'unknown',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: currentUsage(),
      },
    });
    writeEvent('ping', { type: 'ping' });
  };

  const openText = () => {
    closeThinking();
    textBlockIndex = blockIndex++;
    writeEvent('content_block_start', {
      type: 'content_block_start',
      index: textBlockIndex,
      content_block: { type: 'text', text: '' },
    });
  };

  const closeText = () => {
    if (textBlockIndex < 0) return;
    writeEvent('content_block_stop', { type: 'content_block_stop', index: textBlockIndex });
    textBlockIndex = -1;
  };

  const openThinking = () => {
    if (thinkingBlockIndex >= 0) return;
    if (textBlockIndex >= 0) closeText();
    thinkingBlockIndex = blockIndex++;
    writeEvent('content_block_start', {
      type: 'content_block_start',
      index: thinkingBlockIndex,
      content_block: { type: 'thinking', thinking: '' },
    });
  };

  const closeThinking = () => {
    if (thinkingBlockIndex < 0) return;
    writeEvent('content_block_stop', { type: 'content_block_stop', index: thinkingBlockIndex });
    thinkingBlockIndex = -1;
  };

  const emitThinking = (text) => {
    if (!text) return;
    outputChars += text.length;
    openThinking();
    writeEvent('content_block_delta', {
      type: 'content_block_delta',
      index: thinkingBlockIndex,
      delta: { type: 'thinking_delta', thinking: text },
    });
  };

  const emitText = (text) => {
    outputChars += text.length;
    if (textBlockIndex < 0) openText();
    writeEvent('content_block_delta', {
      type: 'content_block_delta',
      index: textBlockIndex,
      delta: { type: 'text_delta', text },
    });
  };

  const appendText = (text) => {
    if (!text) return;
    // Late argument fragments update their original tool, not the position
    // where new text belongs. Only a newly seen tool advances this boundary.
    // A tool block already closed live has no pending arguments, so text
    // after it streams like any other text.
    if (lastTool && !lastTool.closed) lastTool.followingText += text;
    else emitText(text);
  };

  const flushCarry = () => appendText(stripper.flush());

  const emitTool = (tb) => {
    closeThinking();
    const index = blockIndex++;
    writeEvent('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: tb.id || `toolu_${randomUUID()}`, name: tb.name || 'unknown_tool', input: {} },
    });
    if (tb.rawArgs.length) {
      outputChars += tb.rawArgs.length;
      writeEvent('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: safeStringify(repairJson(tb.rawArgs)) },
      });
    }
    writeEvent('content_block_stop', { type: 'content_block_stop', index });
    tb.closed = true;
  };

  const flushToolBlocks = (complete) => {
    for (const tb of toolBlocks.values()) {
      // On a truncated/length finish, still emit tools whose JSON arrived
      // complete; only repaired partial arguments are dropped.
      if (!tb.closed && (complete || isCompleteJsonText(tb.rawArgs))) emitTool(tb);
      if (tb.followingText) {
        emitText(tb.followingText);
        closeText();
      }
    }
    toolBlocks.clear();
    lastTool = null;
  };

  const emitProgressUsage = () => {
    // Only report usage once the model has actually produced something; an
    // idle wait must not invent token counts.
    if (!started || finished) return false;
    if (outputChars <= 0 && !usage) return false;
    writeEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: null, stop_sequence: null },
      usage: currentUsage(),
    });
    return true;
  };

  return {
    handleDelta(chunk) {
      // Some gateways report the model only on a role or metadata frame.
      if (!started) reportedModel = upstreamModel(chunk?.model) || reportedModel;
      usage = mergeUsage(usage, chunk?.usage);
      const choice = chunk?.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || {};
      // Some gateways put the last text in choices[0].message.content of a
      // stream frame instead of delta.content; accept both.
      const content =
        typeof delta.content === 'string'
          ? delta.content
          : typeof choice.message?.content === 'string'
            ? choice.message.content
            : '';
      const toolCalls = delta.tool_calls || choice.message?.tool_calls;
      const legacyCall = delta.function_call || choice.message?.function_call;
      const reasoning =
        typeof delta.reasoning === 'string'
          ? delta.reasoning
          : typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof choice.message?.reasoning === 'string'
              ? choice.message.reasoning
              : typeof choice.message?.reasoning_content === 'string'
                ? choice.message.reasoning_content
                : '';
      if (content || toolCalls || legacyCall || reasoning) {
        ensureStarted();
        if (reasoning) {
          // Reasoning streams as a separate thinking block, never as text.
          emitThinking(thinkStripper.push(reasoning));
        }
        if (content) {
          appendText(stripper.push(content));
        }
        if (toolCalls || legacyCall) {
          // Tool calls are buffered and only emitted once complete: a stream
          // truncated mid-call must never expose a half-built tool_use.
          flushCarry();
          closeText();
          closeThinking();
          const bufferCall = (idx, tc) => {
            let tb = toolBlocks.get(idx);
            if (!tb) {
              tb = { id: '', name: '', rawArgs: '', followingText: '', closed: false };
              toolBlocks.set(idx, tb);
              lastTool = tb;
            }
            if (tb.closed) return;
            tb.id = appendToolField(tb.id, tc.id);
            tb.name = appendToolField(tb.name, tc.function?.name ?? tc.name);
            const args = tc.function?.arguments ?? tc.arguments;
            if (args) {
              tb.rawArgs += args;
            }
            // An id may arrive after the arguments. Only synthesize one at
            // normal finish, when no more upstream fields can arrive.
            if (liveTools && tb.id && tb.name && tb.rawArgs.trim() && isCompleteJsonText(tb.rawArgs)) {
              closeText();
              emitTool(tb);
            }
          };
          for (const tc of toolCalls || []) {
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            bufferCall(idx, tc);
          }
          if (legacyCall) bufferCall('legacy', legacyCall);
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    },

    /** True once the upstream sent an explicit terminal finish reason. */
    sawTerminal() {
      return finishReason !== null;
    },

    /**
     * Close the SSE document after an upstream truncation without claiming
     * the turn completed: no message_delta/message_stop. The caller either
     * appends the recovered answer and finishes, or emits an error.
     */
    /**
     * Emit a reasoning/thinking delta (serve-lane models expose their
     * reasoning parts separately). DSML/reasoning wrappers are stripped
     * chunk-safely, like text.
     */
    handleThinking(text, model) {
      const clean = thinkStripper.push(String(text ?? ''));
      if (!clean) return;
      ensureStarted(model);
      emitThinking(clean);
    },

    /** Emit one complete tool_use block immediately (serve-lane tool tags). */
    emitLiveToolCall(call) {
      ensureStarted();
      flushCarry();
      closeText();
      closeThinking();
      const index = blockIndex++;
      liveToolCount += 1;
      const id = call && call.id ? call.id : `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const name = call && typeof call.name === 'string' && call.name ? call.name : 'unknown_tool';
      const args = safeStringify((call && call.input) ?? {});
      writeEvent('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id, name, input: {} },
      });
      outputChars += args.length;
      writeEvent('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: args },
      });
      writeEvent('content_block_stop', { type: 'content_block_stop', index });
    },

    /** Open the SSE message without content (used for slow serve runs). */
    start(model) {
      ensureStarted(model);
    },

    /** Make a mid-stream failure reason visible before the terminal error frame. */
    emitErrorNotice(text) {
      if (!text || !started || finished) return;
      closeText();
      closeThinking();
      const index = blockIndex++;
      writeEvent('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      });
      writeEvent('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: String(text) },
      });
      writeEvent('content_block_stop', { type: 'content_block_stop', index });
    },

    /** Protocol heartbeat while a committed stream is genuinely idle. */
    ping() {
      if (!started || finished) return;
      writeEvent('ping', { type: 'ping' });
    },

    /** Emit a mid-stream message_delta carrying the running token estimate. */
    emitProgressUsage,

    closeOnError() {
      // Live tools close atomically. Never repair buffered arguments or emit
      // held text on failure, and leave the terminal error to the caller.
      finished = true;
      closeText();
      closeThinking();
    },

    finishPartial() {
      if (!started) ensureStarted();
      flushCarry();
      const thinkRest = thinkStripper.flush();
      if (thinkRest) emitThinking(thinkRest);
      closeThinking();
      const hadToolBlocks = toolBlocks.size > 0 || liveToolCount > 0;
      flushToolBlocks(false);
      if (textBlockIndex < 0 && blockIndex === 0) openText();
      closeText();
      return { hadToolBlocks, nextIndex: blockIndex, usage: currentUsage() };
    },

    finish(overrideFinishReason = null) {
      finished = true;
      if (overrideFinishReason) finishReason = overrideFinishReason;
      flushCarry();
      closeText();
      const thinkRest = thinkStripper.flush();
      if (thinkRest) emitThinking(thinkRest);
      closeThinking();
      const hadTools = toolBlocks.size > 0 || liveToolCount > 0;
      // A length-truncated stream must not repair partial tool JSON into an
      // executable tool_use block; the max_tokens stop reason already maps.
      flushToolBlocks(finishReason !== 'length');

      if (!started) {
        ensureStarted();
        openText();
      } else if (textBlockIndex < 0 && blockIndex === 0) {
        openText(); // guarantee a non-empty content array
      }
      closeText();

      const finalUsage = currentUsage();
      writeEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: mapFinishReason(finishReason, hadTools), stop_sequence: null },
        usage: finalUsage,
      });
      writeEvent('message_stop', { type: 'message_stop' });
      return { usage: finalUsage, estimatedInput: tokenCount(usage?.prompt_tokens) === undefined, estimatedOutput: tokenCount(usage?.completion_tokens) === undefined };
    },
  };
}

/** Consume an OpenAI SSE response body and emit Anthropic SSE events. */
export async function bridgeOpenaiStreamToAnthropic(readable, writeEvent, log = () => {}, { sanitizeThink = false, requireFinish = false, requestBody, signal = null, model = 'unknown', liveTools = false, resolveModel } = {}) {
  const sink = createAnthropicSseSink(writeEvent, { sanitizeThink, requestBody, defaultModel: model, liveTools, resolveModel });
  const reader = readable.getReader();
  const decoder = new TextDecoder();
  let aborted = false;
  let cancelled = false;
  const cancelReader = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      const pending = reader.cancel();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* already closed */ }
  };
  const onAbort = () => {
    aborted = true;
    cancelReader();
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const drain = async () => {
    if (typeof writeEvent.drain === 'function') await writeEvent.drain(signal);
  };
  const normalize = createSseLineNormalizer();
  let lineBuf = '';
  let dataLines = [];
  let done = false;

  const dispatch = () => {
    if (!dataLines.length) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw) return;
    if (raw === '[DONE]') {
      done = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      log(`[openbridge] skipping unparseable upstream SSE chunk: ${redactErrorText(raw, 120)}`);
      return;
    }
    if (chunk.error) throw new Error(chunk.error.message || 'upstream stream error');
    sink.handleDelta(chunk);
  };

  const handleLine = (line) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  };

  const consumeLines = () => {
    let idx;
    while (!done && (idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx);
      lineBuf = lineBuf.slice(idx + 1);
      handleLine(line);
    }
  };

  try {
    while (!done && !aborted) {
      const { done: readerDone, value } = await reader.read();
      if (readerDone) break;
      lineBuf += normalize(decoder.decode(value, { stream: true }));
      consumeLines();
      await drain();
    }
    // A downstream disconnect cancelled the body: never finish the SSE
    // document as if the upstream had completed.
    if (aborted) return { complete: false, aborted: true };
    // Flush the decoder and the final line even when the upstream omitted the
    // trailing newline / blank separator on its last SSE frame.
    lineBuf += normalize(decoder.decode());
    consumeLines();
    if (lineBuf.length) {
      handleLine(lineBuf);
      lineBuf = '';
    }
    if (!done) dispatch();
  } catch (err) {
    // Cancel the upstream body so no keep-alive socket is left busy (this
    // would otherwise keep the Node event loop alive after claude exits).
    cancelReader();
    if (aborted) return { complete: false, aborted: true };
    sink.closeOnError();
    throw err;
  } finally {
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch { /* already released */ }
  }
  await drain();

  // Under requireFinish, a bare [DONE] is not proof of completion: only an
  // explicit finish_reason (sawTerminal) counts. `done` still ends the read.
  const complete = requireFinish ? sink.sawTerminal() : (done || sink.sawTerminal());
  if (requireFinish && !complete) {
    return { complete: false, ...sink.finishPartial() };
  }
  const fin = sink.finish();
  return { complete: true, hadToolBlocks: false, nextIndex: null, ...fin };
}

// ---------------------------------------------------------------------------
// Anthropic-native passthrough (Zen serves Claude-family models on its
// /messages surface; forwarding verbatim avoids translation drift)
// ---------------------------------------------------------------------------

/**
 * Merge abort signals without depending on AbortSignal.any (Node >= 20.3
 * while package engines allow 20.0). Returns the combined signal plus a
 * cleanup that removes every listener it added.
 */
function combineAbortSignals(signals) {
  const list = (signals || []).filter((s) => s && typeof s.addEventListener === 'function');
  if (!list.length) return { signal: null, cleanup: () => {} };
  if (list.length === 1) return { signal: list[0], cleanup: () => {} };
  const ctrl = new AbortController();
  const onAbort = (event) => {
    if (!ctrl.signal.aborted) ctrl.abort(event?.target?.reason);
  };
  for (const s of list) {
    if (s.aborted) {
      onAbort({ target: s });
      break;
    }
    s.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      for (const s of list) s.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Per-request downstream disconnect signal. Node's HTTP server emits `req`
 * 'close' as soon as the request body has been read, so that event says
 * nothing about the client going away: only `res` 'close' before the response
 * finished (`!res.writableEnded`) and `req` 'aborted' do. The returned cleanup
 * runs automatically when the response closes, and can be called earlier.
 */
function downstreamAbort(req, res) {
  const ctrl = new AbortController();
  const cleanup = () => {
    res.removeListener('close', onClose);
    req.removeListener('aborted', onAborted);
  };
  const onClose = () => {
    if (!res.writableEnded) ctrl.abort(new Error('downstream client disconnected'));
    cleanup();
  };
  const onAborted = () => {
    ctrl.abort(new Error('downstream client aborted'));
    cleanup();
  };
  res.once('close', onClose);
  req.once('aborted', onAborted);
  if ((res.destroyed || req.aborted) && !res.writableEnded) {
    ctrl.abort(new Error('downstream client disconnected'));
  }
  return { signal: ctrl.signal, cleanup };
}

/**
 * Upstream request timeout that never lingers: a manual AbortController whose
 * timer is cleared once the response is fully consumed. (AbortSignal.timeout
 * would leave a pending 15-min timer + signal alive at process exit, which
 * trips libuv's UV_HANDLE_CLOSING assertion on Windows.)
 * `downstreamSignal` is combined in so a client disconnect cancels the
 * upstream request too; `settled()` clears the timer and every listener added.
 */
function upstreamTimeout({ upstreamTimeoutMs, streamIdleTimeoutMs }, downstreamSignal) {
  const ctrl = new AbortController();
  const expire = () => ctrl.abort(new Error('upstream timeout'));
  let timer = setTimeout(expire, upstreamTimeoutMs);
  timer.unref?.();
  const combined = combineAbortSignals([ctrl.signal, downstreamSignal]);
  return {
    signal: combined.signal,
    // Only a successful SSE response replaces the absolute request deadline:
    // active streams are governed by the idle timeout (refreshed by bytes),
    // while the retry deadline bounds attempts/backoff and time-to-headers.
    startStream() {
      clearTimeout(timer);
      timer = setTimeout(expire, streamIdleTimeoutMs);
      timer.unref?.();
      return (chunk) => {
        if (chunk.byteLength && !combined.signal.aborted) timer?.refresh();
      };
    },
    settled: () => {
      clearTimeout(timer);
      timer = null;
      combined.cleanup();
    },
  };
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
]);

// Safe upstream metadata a client may need (support/throttling diagnostics).
// Everything is copied through HOP_BY_HOP filtering so connection-level or
// entity-length headers can never leak into the relay response.
const SAFE_RELAY_HEADER_RE =
  /^(?:content-type|request-id|x-request-id|openai-request-id|retry-after|anthropic-ratelimit-[a-z0-9-]+|x-ratelimit-[a-z0-9-]+|ratelimit-[a-z0-9-]+)$/i;

// Client capability headers forwarded unchanged to an Anthropic-format upstream.
// The Claude Code gateway protocol pairs beta body fields with headers and adds
// new `anthropic-*` / `x-claude-code-*` headers per release, so the whole family
// is forwarded instead of an allowlist of today's names. Credential headers
// (`x-api-key`, `authorization`) and hop-by-hop headers never match.
const NATIVE_FORWARD_HEADER_RE = /^(?:anthropic-[a-z0-9-]+|x-claude-code-[a-z0-9-]+|x-stainless-[a-z0-9-]+)$/i;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const AUTO_MODE_BETA_RE = /(?:^|,)\s*(?:dangerous-tool-use|evaluate-safeguards)-[a-z0-9._-]+/i;

/** Inspect whether a /v1/messages request asks for Claude Code Auto Mode safety checks. */
export function detectAutoModeRequest(req, body) {
  const hasBodySafeguards = Boolean(body && typeof body === 'object' && body.safeguards !== undefined && body.safeguards !== null);
  const rawBeta = req?.headers?.['anthropic-beta'];
  const betaText = Array.isArray(rawBeta) ? rawBeta.join(',') : typeof rawBeta === 'string' ? rawBeta : '';
  const hasBetaFlag = AUTO_MODE_BETA_RE.test(betaText);
  return {
    requested: hasBodySafeguards || hasBetaFlag,
    hasBodySafeguards,
    hasBetaFlag,
  };
}

function collectSafeRelayHeaders(headers, { includeContentType = true } = {}) {
  const out = {};
  if (!headers || typeof headers.forEach !== 'function') return out;
  headers.forEach((value, rawName) => {
    const name = String(rawName || '').toLowerCase();
    if (!name || HOP_BY_HOP.has(name)) return;
    if (!includeContentType && name === 'content-type') return;
    if (!SAFE_RELAY_HEADER_RE.test(name)) return;
    if (value == null) return;
    const text = String(value);
    if (text) out[name] = text;
  });
  return out;
}

async function relayAnthropicNative({ body, targetModel, baseUrl, token, req, res, fetchImpl, log, authScheme = 'bearer', extraHeaders = {}, downstreamSignal = null, opts }) {
  const headers = {
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    'user-agent': userAgent(),
  };
  if (authScheme === 'x-api-key') {
    headers['x-api-key'] = token;
  } else {
    headers.authorization = `Bearer ${token}`;
  }
  for (const [rawName, value] of Object.entries(req.headers || {})) {
    const name = String(rawName || '').toLowerCase();
    if (!name || HOP_BY_HOP.has(name)) continue;
    if (!NATIVE_FORWARD_HEADER_RE.test(name)) continue;
    if (value == null) continue;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    if (!text) continue;
    // Replace any mixed-case provider header of the same name so fetch never
    // combines duplicate header values.
    const existing = Object.keys(headers).find((key) => key.toLowerCase() === name);
    if (existing && existing !== name) delete headers[existing];
    headers[name] = text;
  }
  // Native Anthropic upstreams require a version header regardless of auth
  // scheme; default it whenever neither the client nor provider config sent one.
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'anthropic-version')) {
    headers['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
  }
  const sanitizedMessages = Array.isArray(body.messages)
    ? body.messages.map((m) => {
        const role = String(m?.role || '').toLowerCase();
        if (role !== 'system' && role !== 'developer' && role !== 'context') return m;
        return { ...m, content: sanitizeSystem(m.content, targetModel) };
      })
    : body.messages;
  const upstreamBody = {
    ...body,
    model: targetModel,
    ...(body.system !== undefined ? { system: sanitizeSystem(body.system, targetModel) } : {}),
    ...(Array.isArray(body.messages) ? { messages: sanitizedMessages } : {}),
  };

  const timeout = upstreamTimeout(opts, downstreamSignal);
  let up;
  try {
    up = await fetchImpl(`${baseUrl}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: timeout.signal,
    });
  } catch (err) {
    const expired = timeout.signal.aborted && !downstreamSignal?.aborted;
    timeout.settled();
    if (downstreamSignal?.aborted) return { ok: false, downstreamAborted: true };
    log(`[openbridge] native passthrough failed: ${err.message}`);
    const networkFailure = !expired && isRetryableNetworkError(err);
    return {
      ok: false,
      status: expired ? 504 : 502,
      type: 'api_error',
      message: expired
        ? `OpenBridge could not reach upstream (${redactUrl(baseUrl)}): upstream timed out`
        : `OpenBridge could not reach upstream (${redactUrl(baseUrl)}): ${err.message}`,
      authFailure: false,
      timeout: expired,
      networkFailure,
      transport: true,
    };
  }

  if (!up.ok) {
    const text = await up.text().catch(() => '');
    timeout.settled();
    if (downstreamSignal?.aborted) return { ok: false, downstreamAborted: true };
    const parsed = safeParseJson(text);
    const message = parsed?.error?.message || parsed?.message || text.slice(0, 300) || up.statusText;
    const quotaRefusal = isHardFreeQuotaFailure({
      type: parsed?.error?.type || parsed?.type,
      message,
    });
    const retryAfter = up.headers && typeof up.headers.get === 'function' ? up.headers.get('retry-after') : null;
    const nativeHeaders = collectSafeRelayHeaders(up.headers, { includeContentType: false });
    if (retryAfter && (up.status === 429 || quotaRefusal)) nativeHeaders['retry-after'] = retryAfter;
    if (quotaRefusal) nativeHeaders['x-should-retry'] = 'false';
    return {
      ok: false,
      status: up.status,
      type: statusToErrorType(up.status),
      message: withFreeTierHint(redactErrorText(message), text),
      headers: Object.keys(nativeHeaders).length ? nativeHeaders : undefined,
      authFailure: (up.status === 401 || up.status === 403) && !quotaRefusal,
      quotaRefusal,
      retryAfterMs: parseRetryAfterMs(retryAfter),
    };
  }

  if (downstreamSignal?.aborted) {
    timeout.settled();
    try {
      const pending = up.body?.cancel?.();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* already closed */ }
    return { ok: false, downstreamAborted: true };
  }
  if (!up.body) {
    timeout.settled();
    return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: missing native response body' };
  }
  const resHeaders = { connection: 'keep-alive', ...collectSafeRelayHeaders(up.headers) };
  const upType = up.headers.get('content-type');
  if (upType) resHeaders['content-type'] = upType;
  res.writeHead(up.status, resHeaders);
  const reader = up.body.getReader();
  let cancelled = false;
  const isSseResponse = String(upType || '').toLowerCase().includes('text/event-stream');
  const progress = body.stream && isSseResponse ? timeout.startStream() : null;
  const sseDecoder = new TextDecoder();
  const jsonDecoder = new TextDecoder();
  let sseRemainder = '';
  const normalize = createSseLineNormalizer();
  let sawStart = false;
  let sawStop = false;
  let failed = false;
  let jsonText = '';
  let capturedUsage = null;
  const mergeCapturedUsage = (update) => {
    if (!update || typeof update !== 'object') return;
    const next = { ...(capturedUsage || {}) };
    for (const [key, value] of Object.entries(update)) {
      if (value !== null && value !== undefined) next[key] = value;
    }
    capturedUsage = next;
  };
  const observeFrames = (raw, terminated) => {
    for (const { event, data } of parseSseEvents(raw)) {
      // An error is final for accounting, even if followed by message_stop.
      if (event === 'error' || data?.type === 'error' || data?.error) failed = true;
      if (data?.type === 'message_start') {
        if (sawStart || (event && event !== 'message_start')) failed = true;
        sawStart = true;
        mergeCapturedUsage(data.message?.usage);
      }
      if (data?.type === 'message_stop') {
        if (!terminated || !sawStart || sawStop || (event && event !== 'message_stop')) failed = true;
        sawStop = true;
      }
      mergeCapturedUsage(data?.usage);
    }
  };
  const observeSse = (text) => {
    // Normalize only the observer's copy.
    const normalized = normalize(text);
    sseRemainder += normalized;
    if (!normalized.includes('\n')) return;
    const end = sseRemainder.lastIndexOf('\n\n');
    if (end < 0) return;
    observeFrames(sseRemainder.slice(0, end), true);
    sseRemainder = sseRemainder.slice(end + 2);
  };
  const cancelReader = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      const pending = reader.cancel();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* already closed */ }
  };
  if (timeout.signal.aborted) cancelReader();
  else timeout.signal.addEventListener('abort', cancelReader, { once: true });
  try {
    while (!timeout.signal.aborted) {
      const { done: rDone, value } = await reader.read();
      if (rDone || timeout.signal.aborted) break;
      progress?.(value);
      if (isSseResponse) observeSse(sseDecoder.decode(value, { stream: true }));
      else if (jsonText.length < 2_000_000) jsonText += jsonDecoder.decode(value, { stream: true });
      if (!res.destroyed) {
        const ok = res.write(value);
        if (ok === false && typeof res.once === 'function') {
          await waitForDrain(res, timeout.signal);
        }
      }
    }
    if (isSseResponse) {
      observeSse(sseDecoder.decode());
      // Keep reported counts from an unterminated final line. EOF cannot
      // supply the blank line required to dispatch a message_stop.
      if (sseRemainder) observeFrames(sseRemainder, false);
    }
  } catch (err) {
    failed = true;
    if (downstreamSignal?.aborted) cancelReader();
    else log(`[openbridge] passthrough stream error: ${err.message}`);
  } finally {
    timeout.signal.removeEventListener('abort', cancelReader);
    timeout.settled();
    // A native stream that ended early (no message_stop, not already failed)
    // must not look complete to the client: append an explicit error frame.
    // The verdict returned below is unchanged; recovery is impossible
    // post-commit, so no retry happens here.
    if (isSseResponse && !sawStop && !downstreamSignal?.aborted && !timeout.signal.aborted && !res.destroyed && !res.writableEnded) {
      try {
        if (sseRemainder) res.write('\n\n');
        res.write('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"OpenBridge: native response ended early"}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      } catch { /* downstream already gone */ }
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  if (downstreamSignal?.aborted) return { ok: false, downstreamAborted: true };
  if (timeout.signal.aborted) return { ok: false, status: 504, type: 'api_error', message: 'OpenBridge: upstream timed out', usage: capturedUsage };
  if (failed || (isSseResponse && !sawStop)) {
    return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: native response failed or ended early', usage: capturedUsage };
  }
  if (!capturedUsage && jsonText) {
    try {
      const parsed = JSON.parse(jsonText + jsonDecoder.decode());
      if (parsed?.usage && typeof parsed.usage === 'object') capturedUsage = parsed.usage;
    } catch {
      /* non-JSON body */
    }
  }
  if (!capturedUsage) return { ok: true };
  const hasInput = ['input_tokens', 'prompt_tokens'].some((key) => Number.isFinite(Number(capturedUsage[key])));
  const hasOutput = ['output_tokens', 'completion_tokens'].some((key) => Number.isFinite(Number(capturedUsage[key])));
  return { ok: true, usage: capturedUsage, estimatedInput: !hasInput, estimatedOutput: !hasOutput };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const JSON_HDR = { 'content-type': 'application/json' };
const SSE_HDR = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' };

function sendAnthropicError(res, status, type, message, extraHeaders = null) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, extraHeaders ? { ...JSON_HDR, ...extraHeaders } : JSON_HDR);
  res.end(JSON.stringify({ type: 'error', error: { type, message: redactSecrets(message) } }));
}

/**
 * Close the connection only after the error response has been flushed.
 * Destroying the request socket first makes the client see ECONNRESET instead
 * of the 413, so the remaining request bytes are drained (discarded, never
 * buffered) and the socket is half-closed once `res` finishes.
 */
function closeSocketAfterResponse(req, res) {
  const socket = req?.socket;
  if (!socket || socket.destroyed) return;
  let closed = false;
  const close = () => {
    if (closed || socket.destroyed) return;
    closed = true;
    if (!req.complete) {
      req.on('error', () => {});
      req.resume();
    }
    socket.end();
    // A peer that keeps streaming forever must not pin the socket open.
    const timer = setTimeout(() => socket.destroy(), 2000);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
  if (res.writableFinished) close();
  else {
    res.once('finish', close);
    res.once('close', close);
  }
}

/** Deliver a body-limit error exactly once, then close the connection cleanly. */
function sendBodyLimitError(req, res, err, protocol = 'anthropic') {
  if (!res.writableEnded && !res.destroyed) {
    if (protocol === 'anthropic') {
      sendAnthropicError(res, err.statusCode, 'invalid_request_error', err.message, { connection: 'close' });
    } else {
      sendProtocolError(res, protocol, err.statusCode, err.message, 'invalid_request_error', {
        extraHeaders: { connection: 'close' },
      });
    }
  }
  closeSocketAfterResponse(req, res);
}

const MODELS_LIST_MAX_LIMIT = 1000;
// Keep the pre-pagination behavior (full catalog) by default while still
// enforcing the documented Anthropic maximum; callers can pass an explicit
// smaller limit and follow has_more/next_cursor.
const MODELS_LIST_DEFAULT_LIMIT = MODELS_LIST_MAX_LIMIT;
const MODELS_LIST_LIFECYCLES = new Set(['active', 'deprecated', 'retired']);
const MODELS_LIST_CAPABILITIES = new Set(['chat', 'text', 'tools', 'vision', 'reasoning']);

function parseModelsListQuery(url) {
  const sp = url.searchParams;
  const fail = (message) => ({ error: `OpenBridge: ${message}` });
  let limit = MODELS_LIST_DEFAULT_LIMIT;
  if (sp.has('limit')) {
    const raw = sp.get('limit');
    const trimmed = raw == null ? '' : raw.trim();
    if (!/^\d+$/.test(trimmed)) return fail(`limit must be an integer between 1 and ${MODELS_LIST_MAX_LIMIT}`);
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MODELS_LIST_MAX_LIMIT) {
      return fail(`limit must be an integer between 1 and ${MODELS_LIST_MAX_LIMIT}`);
    }
    limit = parsed;
  }
  if (sp.has('after_id') && sp.has('before_id')) {
    return fail('after_id and before_id cannot be combined');
  }
  const afterId = sp.get('after_id');
  const beforeId = sp.get('before_id');
  if (sp.has('after_id') && (!afterId || !afterId.trim())) return fail('after_id must not be empty');
  if (sp.has('before_id') && (!beforeId || !beforeId.trim())) return fail('before_id must not be empty');
  const afterCursor = afterId ? afterId.trim() : null;
  const beforeCursor = beforeId ? beforeId.trim() : null;
  const searchRaw = sp.get('search') ?? sp.get('q') ?? sp.get('query');
  const search = searchRaw != null ? searchRaw.trim().toLowerCase() : '';
  const providerRaw = sp.get('provider');
  const provider = providerRaw != null && providerRaw.trim() ? providerRaw.trim().toLowerCase() : '';
  let free = null;
  if (sp.has('free')) {
    const raw = String(sp.get('free') ?? '').trim().toLowerCase();
    if (raw === 'true' || raw === '1') free = true;
    else if (raw === 'false' || raw === '0') free = false;
    else return fail('free must be true or false');
  }
  let lifecycle = null;
  if (sp.has('lifecycle')) {
    const tokens = String(sp.get('lifecycle') ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!tokens.length || tokens.some((t) => !MODELS_LIST_LIFECYCLES.has(t))) {
      return fail('lifecycle must be active, deprecated, or retired');
    }
    lifecycle = new Set(tokens);
  }
  let capability = null;
  const capRaw = sp.get('capability') ?? sp.get('capabilities');
  if (capRaw != null) {
    const tokens = String(capRaw)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!tokens.length || tokens.some((t) => !MODELS_LIST_CAPABILITIES.has(t))) {
      return fail('capability must be chat, text, tools, vision, or reasoning');
    }
    capability = new Set(tokens);
  }
  let favorite = null;
  const favRaw = sp.get('favorite') ?? sp.get('favorites');
  if (favRaw != null) {
    const raw = String(favRaw).trim().toLowerCase();
    if (raw === 'true' || raw === '1') favorite = true;
    else if (raw === 'false' || raw === '0') favorite = false;
    else return fail('favorite must be true or false');
  }
  const filters = {};
  if (sp.has('min_context')) {
    const value = sp.get('min_context').trim();
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
      return fail('min_context must be a positive integer');
    }
    filters.minContext = Number(value);
  }
  for (const key of ['supports_tools', 'vision', 'reasoning']) {
    if (!sp.has(key)) continue;
    const raw = sp.get(key).trim().toLowerCase();
    if (!['true', '1', 'false', '0'].includes(raw)) return fail(`${key} must be true or false`);
    filters[key === 'supports_tools' ? 'tools' : key] = raw === 'true' || raw === '1';
  }
  return { limit, afterCursor, beforeCursor, search, provider, free, favorite, lifecycle, capability, ...filters };
}

function catalogEntriesForList(catalog) {
  if (Array.isArray(catalog.entries) && catalog.entries.length === (catalog.data?.length || 0)) {
    return catalog.entries;
  }
  return (catalog.data || []).map((data) => {
    const route = catalog.aliasMap?.get(data.id) || {};
    return {
      id: data.id,
      data,
      provider: route.provider || 'unknown',
      modelId: route.modelId || data.id,
      contextTokens: extractContextTokens(data),
      ...modelCapabilities(data),
      name: data.display_name || data.id,
      free: /\[free\]$/.test(data.display_name || ''),
      createdAt: data.created_at || null,
    };
  });
}

function filterCatalogEntries(entries, query) {
  return entries.filter((e) => {
    if (query.provider && String(e.provider || '').toLowerCase() !== query.provider) return false;
    if (query.free != null && Boolean(e.free) !== query.free) return false;
    if (query.favorite != null && Boolean(e.isFavorite) !== query.favorite) return false;
    // Every catalog model is active and text/chat-capable; a lifecycle filter
    // without active matches nothing, while active/chat filters keep all rows.
    if (query.lifecycle && !query.lifecycle.has('active')) return false;
    if (query.capability && ![...query.capability].some((key) => key === 'chat' || key === 'text' || e[key] === true)) return false;
    return matchesModel(e, query);
  });
}

function catalogCursorIndex(entries, cursor, catalog) {
  if (!cursor) return -1;
  const norm = normalizeModelId(cursor);
  let idx = entries.findIndex((e) => e.id === cursor || normalizeModelId(e.id) === norm);
  if (idx >= 0) return idx;
  const route = catalog.aliasMap && (catalog.aliasMap.get(cursor) || catalog.aliasMap.get(norm));
  if (route) {
    const served = servedModelId(route.provider, route.modelId);
    idx = entries.findIndex((e) => e.id === served);
  }
  return idx;
}

function statusToErrorType(status) {
  if (status === 400 || status === 409) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'api_error';
}

function withFreeTierHint(message, rawText) {
  if (/temporarily rate-limited/i.test(message || '')) return message;
  if (/freetiererror|free tier|free\s*usage|freeusage|quotaexceeded|quota exceeded|only be used from within opencode/i.test(rawText || message || '')) {
    return (
      message +
      ' (OpenCode free tier temporarily rate-limited; try another connected provider with /model or wait for the reset)'
    );
  }
  return message;
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Practical default: Claude Code image/tool payloads fit comfortably, while a
// runaway request can never buffer the old 256 MB inline.
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 30000;

// Node treats delays above the signed 32-bit range as a 1 ms timeout.
function timerMs(value) {
  const ms = positiveInt(value);
  return ms && ms <= 2147483647 ? ms : null;
}

/**
 * Parse an ordered fallback chain from a list or a comma/newline/semicolon
 * separated string (`provider/model, provider/model`). Entries are resolved
 * against connected providers later, once the catalog is available.
 */
export function parseFallbackChain(raw) {
  const entries = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const text = String(entry ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * Compute the delay before the next route attempt.
 *
 * An upstream `Retry-After` is honored verbatim (capped at `maxMs`). Otherwise
 * backoff grows exponentially from `baseMs` with 50-100% multiplicative jitter
 * to avoid synchronized retry storms across sessions.
 */
export function computeRetryDelayMs({
  attempt = 0,
  baseMs = 250,
  maxMs = 5000,
  retryAfterMs = null,
  random = Math.random,
} = {}) {
  const cap = positiveInt(maxMs) ?? 5000;
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(cap, Math.max(1, Math.round(retryAfterMs)));
  }
  const base = positiveInt(baseMs) ?? 250;
  const exponent = Math.min(30, Math.max(0, Math.floor(Number(attempt) || 0)));
  const raw = Math.min(cap, base * 2 ** exponent);
  const r = typeof random === 'function' ? Number(random()) : 0.5;
  const jitter = 0.5 + 0.5 * (Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5);
  return Math.max(0, Math.min(cap, Math.round(raw * jitter)));
}

/** Resolve request limits: explicit opts win over the environment. */
function resolveRequestLimits(opts = {}) {
  const env = opts.stateEnv || process.env;
  const upstreamTimeoutMs = timerMs(opts.upstreamTimeoutMs) ?? timerMs(env.OPENBRIDGE_UPSTREAM_TIMEOUT_MS) ?? 900000;
  const maxAttempts = positiveInt(opts.maxAttempts) ?? positiveInt(env?.OPENBRIDGE_MAX_ATTEMPTS) ?? 4;
  // Default overall deadline: per-attempt timeout x attempt cap, so a timed-out
  // first attempt still leaves budget to fail over (#9 review). An explicit
  // OPENBRIDGE_RETRY_DEADLINE_MS overrides this total budget.
  const defaultDeadlineMs = upstreamTimeoutMs * maxAttempts;
  return {
    bodyIdleTimeoutMs: timerMs(opts.bodyIdleTimeoutMs) ?? timerMs(env.OPENBRIDGE_BODY_IDLE_TIMEOUT_MS) ?? DEFAULT_BODY_IDLE_TIMEOUT_MS,
    upstreamTimeoutMs,
    streamIdleTimeoutMs: timerMs(opts.streamIdleTimeoutMs) ?? timerMs(env.OPENBRIDGE_STREAM_IDLE_TIMEOUT_MS) ?? 900000,
    retryDeadlineMs: timerMs(opts.retryDeadlineMs) ?? timerMs(env.OPENBRIDGE_RETRY_DEADLINE_MS) ?? (defaultDeadlineMs <= 2147483647 ? defaultDeadlineMs : upstreamTimeoutMs),
    maxBodyBytes:
      positiveInt(opts.maxBodyBytes) ??
      positiveInt(env?.OPENBRIDGE_MAX_BODY_BYTES) ??
      DEFAULT_MAX_BODY_BYTES,
    maxImageBytes: positiveInt(opts.maxImageBytes) ?? DEFAULT_MAX_IMAGE_BYTES,
    maxImagesPerRequest: positiveInt(opts.maxImagesPerRequest) ?? DEFAULT_MAX_IMAGES_PER_REQUEST,
    maxAttempts,
    retryBaseMs: timerMs(opts.retryBaseMs) ?? timerMs(env.OPENBRIDGE_RETRY_BASE_MS) ?? 250,
    retryMaxMs: timerMs(opts.retryMaxMs) ?? timerMs(env.OPENBRIDGE_RETRY_MAX_MS) ?? 5000,
    fallbackChain: parseFallbackChain(opts.fallbackChain ?? env.OPENBRIDGE_FALLBACK_CHAIN),
  };
}

function declaredContentLength(req) {
  const raw = req?.headers?.['content-length'];
  if (raw == null || Array.isArray(raw)) return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Buffer a request body up to `limit` bytes.
 *
 * A declared Content-Length over the limit is rejected before any body byte is
 * buffered. Streamed (chunked) bodies stop accumulating at the first chunk that
 * crosses the limit; the request is paused instead of destroyed so the caller
 * can still deliver a complete 413 response on the same socket.
 */
export function readBody(req, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : null;
  const limit = positiveInt(options?.maxBodyBytes) ?? DEFAULT_MAX_BODY_BYTES;
  const bodyIdleTimeoutMs = timerMs(options?.bodyIdleTimeoutMs) ?? DEFAULT_BODY_IDLE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const tooLarge = () => httpError(413, `OpenBridge: request body exceeds the ${limit}-byte limit`);
    const declared = declaredContentLength(req);
    if (declared !== null && declared > limit) {
      // Swallow the eventual socket error: the caller closes the connection.
      req.on('error', () => {});
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    const finish = (err) => {
      clearTimeout(timer);
      req.openbridgeBodyBytes = size;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAbort);
      req.off('close', onAbort);
      req.off('error', finish);
      if (err) {
        req.once('error', () => {}); // an aborted request can emit a late ECONNRESET
        req.pause(); // let the caller flush the error before closing the socket
        reject(err);
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) return finish(tooLarge());
      if (chunk.length) timer.refresh();
      chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onAbort = () => finish(httpError(400, 'OpenBridge: request body aborted'));
    const timer = setTimeout(() => finish(httpError(408, 'OpenBridge: request body timed out')), bodyIdleTimeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.on('end', onEnd);
    req.once('aborted', onAbort);
    req.once('close', onAbort);
    req.once('error', finish);
  });
}

async function resolveContextForModel(opts, provider, modelId, { allowRefresh = true } = {}) {
  const pid = String(provider || opts?.defaultRoute?.provider || 'unknown');
  const mid = String(modelId || '').trim().replace(/^claude-code\//, '').replace(/\[[^\]]*\]$/, '');
  let info = null;
  try {
    if (typeof opts?.resolveModelContextInfo === 'function') {
      info = await opts.resolveModelContextInfo({ provider: pid, modelId: mid, allowRefresh });
    } else {
      info = resolveModelContextInfoFromModels(opts?.contextModels || [], pid, mid);
    }
  } catch {
    info = null;
  }
  const fallback = resolveModelContextInfoFromModels(opts?.contextModels || [], pid, mid);
  const merged = info || fallback;
  return {
    provider: pid,
    modelId: mid,
    fullModelId: servedModelId(pid, mid),
    contextLimit: Number.isFinite(Number(merged?.contextTokens)) && Number(merged.contextTokens) > 0
      ? Math.floor(Number(merged.contextTokens)) : null,
    limitSource: merged?.source || 'unknown',
    upstreamContextTokens: Number.isFinite(Number(merged?.upstreamContextTokens)) && Number(merged.upstreamContextTokens) > 0
      ? Math.floor(Number(merged.upstreamContextTokens)) : null,
    overrideConflict: Boolean(merged?.overrideConflict),
  };
}

function modelRefForStatusQuery(opts, rawModel) {
  const cleaned = String(rawModel || '').trim().replace(/^claude-code\//, '').replace(/\[[^\]]*\]$/, '');
  if (!cleaned) return { provider: opts?.defaultRoute?.provider || 'unknown', modelId: opts?.defaultRoute?.modelId || 'unknown' };
  const providerIds = opts?.providers ? [...opts.providers.keys()].sort((a, b) => b.length - a.length) : [];
  for (const pid of providerIds) {
    if (cleaned.startsWith(`${pid}/`)) return { provider: pid, modelId: cleaned.slice(pid.length + 1) };
  }
  const slash = cleaned.indexOf('/');
  if (slash > 0) {
    const maybeProvider = cleaned.slice(0, slash);
    if (opts?.providers?.has?.(maybeProvider)) return { provider: maybeProvider, modelId: cleaned.slice(slash + 1) };
  }
  return { provider: opts?.defaultRoute?.provider || 'unknown', modelId: cleaned };
}

function extractProxyAuthToken(req, url = null) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match) return match[1];
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  const googKey = req.headers['x-goog-api-key'];
  if (typeof googKey === 'string' && googKey.trim()) return googKey.trim();
  const queryKey = url?.searchParams?.get('key');
  if (typeof queryKey === 'string' && queryKey.trim()) return queryKey.trim();
  return '';
}

function resolveUniversalRoute(rawModel, opts) {
  const requested = String(rawModel || '').trim().replace(/^models\//, '');
  if (requested) {
    const parsed = parseModelRef(requested, {
      providers: opts.providers,
      defaultRoute: opts.defaultRoute,
      haikuRoute: opts.haikuRoute,
      aliasMap: opts.catalog?.aliasMap,
      customAliases: opts.customAliases,
    });
    if (parsed?.provider && opts.providers.has(parsed.provider)) {
      return parsed;
    }
    const slash = requested.indexOf('/');
    if (slash > 0) {
      const p = requested.slice(0, slash);
      const m = requested.slice(slash + 1);
      if (opts.providers.has(p) && m) return { provider: p, modelId: m };
    }
  }
  return { provider: opts.defaultRoute.provider, modelId: opts.defaultRoute.modelId };
}

async function handleRequest(req, res, opts, log) {
  if (req.headers.origin !== undefined) {
    sendAnthropicError(res, 403, 'invalid_request_error', 'OpenBridge: cross-origin requests are not allowed');
    return;
  }
  if (!isLoopbackHostHeader(req.headers.host)) {
    sendAnthropicError(res, 403, 'invalid_request_error', 'OpenBridge: forbidden Host header');
    return;
  }
  const { fetchImpl, catalog } = opts;
  const url = new URL(req.url, 'http://127.0.0.1');
  const scopedPath = parseScopedPath(url.pathname);
  if (scopedPath?.invalid) {
    sendAnthropicError(res, 400, 'invalid_request_error', 'OpenBridge: invalid scoped session path');
    return;
  }
  if (scopedPath) {
    req.openbridgeTabToken = scopedPath.tabToken;
    url.pathname = scopedPath.path;
  }

  if (req.method === 'GET' && url.pathname === '/openbridge/context') {
    const tracker = opts.contextTracker;
    if (!tracker) {
      sendAnthropicError(res, 404, 'not_found_error', 'OpenBridge: context endpoint unavailable');
      return;
    }
    if (!scopedPath) {
      res.writeHead(200, JSON_HDR);
      res.end(JSON.stringify(tracker.summary()));
      return;
    }
    const token = scopedPath.tabToken;
    const launch = opts.contextTab && opts.contextTab.tabToken === token ? opts.contextTab : {};
    const modelQuery = url.searchParams.get('model');
    let modelInfo = null;
    if (modelQuery) {
      const target = modelRefForStatusQuery(opts, modelQuery);
      const { modelId, variant } = splitModelVariant(target.modelId);
      modelInfo = await resolveContextForModel(opts, target.provider, modelId, { allowRefresh: true });
      if (variant) modelInfo.variant = variant;
    }
    const snapshot = tracker.project(token, modelInfo, launch);
    if (!snapshot) {
      sendAnthropicError(res, 404, 'not_found_error', 'OpenBridge: unknown session context');
      return;
    }
    res.writeHead(200, JSON_HDR);
    res.end(JSON.stringify(snapshot));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, JSON_HDR);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Gateway model discovery — feeds Claude Code's /model picker with every
  // connected provider's models (served as claude-code/<provider>/<model>).
  // `?format=openai` (or `/v1/openai/models`) returns OpenAI-shaped list;
  // `/v1beta/models` returns Gemini-shaped list.
  if (req.method === 'GET' && url.pathname === '/v1/openai/models') {
    const allEntries = catalogEntriesForList(catalog);
    res.writeHead(200, JSON_HDR);
    res.end(
      JSON.stringify({
        object: 'list',
        data: allEntries.map((e) => ({
          id: `${e.provider}/${e.modelId || e.id}${e.variant ? '#' + e.variant : ''}`,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: e.provider || 'openbridge',
        })),
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1beta/models') {
    const allEntries = catalogEntriesForList(catalog);
    res.writeHead(200, JSON_HDR);
    res.end(
      JSON.stringify({
        models: allEntries.map((e) => {
          const mid = `${e.provider}/${e.modelId || e.id}${e.variant ? '#' + e.variant : ''}`;
          return {
            name: `models/${mid}`,
            displayName: e.data?.display_name || mid,
            supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
          };
        }),
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const query = parseModelsListQuery(url);
    if (query.error) {
      sendAnthropicError(res, 400, 'invalid_request_error', query.error);
      return;
    }
    const allEntries = catalogEntriesForList(catalog);
    const filtered = filterCatalogEntries(allEntries, query);
    if (url.searchParams.get('format') === 'openai') {
      res.writeHead(200, JSON_HDR);
      res.end(
        JSON.stringify({
          object: 'list',
          data: filtered.map((e) => ({
            id: `${e.provider}/${e.modelId || e.id}${e.variant ? '#' + e.variant : ''}`,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: e.provider || 'openbridge',
          })),
        }),
      );
      return;
    }
    const afterIdx = query.afterCursor ? catalogCursorIndex(filtered, query.afterCursor, catalog) : -1;
    if (query.afterCursor && afterIdx < 0) {
      sendAnthropicError(res, 400, 'invalid_request_error', 'OpenBridge: unknown after_id cursor');
      return;
    }
    const beforeIdx = query.beforeCursor ? catalogCursorIndex(filtered, query.beforeCursor, catalog) : -1;
    if (query.beforeCursor && beforeIdx < 0) {
      sendAnthropicError(res, 400, 'invalid_request_error', 'OpenBridge: unknown before_id cursor');
      return;
    }
    let page;
    let hasMore;
    if (query.beforeCursor) {
      const end = beforeIdx;
      const start = Math.max(0, end - query.limit);
      page = filtered.slice(start, end);
      hasMore = start > 0;
    } else {
      const start = afterIdx >= 0 ? afterIdx + 1 : 0;
      const end = Math.min(filtered.length, start + query.limit);
      page = filtered.slice(start, end);
      hasMore = end < filtered.length;
    }
    const counts = new Map();
    for (const e of page) {
      const provider = e.provider || 'unknown';
      counts.set(provider, (counts.get(provider) || 0) + 1);
    }
    const breakdown = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([provider, count]) => `${provider}:${count}`)
      .join(', ');
    log(
      `[openbridge] GET /v1/models -> ${page.length}/${filtered.length} models${breakdown ? ` (${breakdown})` : ''}`,
    );
    const lastId = page.length ? page[page.length - 1].id : null;
    const firstId = page.length ? page[0].id : null;
    res.writeHead(200, JSON_HDR);
    res.end(
      JSON.stringify({
        data: page.map((e) => e.data),
        has_more: hasMore,
        first_id: firstId,
        last_id: lastId,
        next_cursor: hasMore ? (query.beforeCursor ? firstId : lastId) : null,
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/v1/models/')) {
    let raw;
    try {
      raw = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
    } catch {
      sendAnthropicError(res, 400, 'invalid_request_error', 'OpenBridge: malformed model identifier');
      return;
    }
    const id = normalizeModelId(raw);
    const route =
      (catalog.aliasMap && (catalog.aliasMap.get(raw) || catalog.aliasMap.get(id))) || null;
    const candidate = route ? servedModelId(route.provider, route.modelId) + (route.variant ? '#' + route.variant : '') : null;
    const entry =
      catalog.data.find((m) => m.id === raw) ||
      catalog.data.find((m) => m.id === id) ||
      (candidate ? catalog.data.find((m) => m.id === candidate) : null);
    if (entry) {
      res.writeHead(200, JSON_HDR);
      res.end(JSON.stringify(entry));
    } else {
      sendAnthropicError(res, 404, 'not_found_error', `OpenBridge: unknown model ${id}`);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
    if (opts.authToken && !constantTimeEqual(extractProxyAuthToken(req), opts.authToken)) {
      sendAnthropicError(res, 401, 'authentication_error', 'OpenBridge: missing or invalid authentication token');
      return;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      sendAnthropicError(res, 415, 'invalid_request_error', 'OpenBridge: Content-Type must be application/json');
      return;
    }
    try {
      const raw = await readBody(req, opts);
      const body = safeParseJson(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) {
        throw Object.assign(new Error('Request body must be valid JSON with a messages array'), { statusCode: 400 });
      }
      if (body.tools !== undefined && !Array.isArray(body.tools)) {
        throw Object.assign(new Error('Request body tools must be an array'), { statusCode: 400 });
      }
      if (body.system !== undefined && typeof body.system !== 'string' && !Array.isArray(body.system)) {
        throw Object.assign(new Error('Request body system must be a string or array'), { statusCode: 400 });
      }
      try {
        validateInlineImages(body, opts);
      } catch (err) {
        sendAnthropicError(res, err.statusCode || 400, 'invalid_request_error', err.message);
        return;
      }
      const est = estimateTokens(body);
      res.writeHead(200, JSON_HDR);
      res.end(JSON.stringify({ input_tokens: est }));
    } catch (err) {
      if (err.statusCode === 413 || err.statusCode === 408) sendBodyLimitError(req, res, err);
      else sendAnthropicError(res, err.statusCode || 500, 'invalid_request_error', err.message);
    }
    return;
  }

  // Universal ingress routes: OpenAI Chat, OpenAI Responses, and Gemini.
  const geminiMatch = req.method === 'POST'
    ? /^\/v1beta\/models\/(.+?):(generateContent|streamGenerateContent)$/.exec(url.pathname)
    : null;
  const universalProto =
    req.method === 'POST' && url.pathname === '/v1/chat/completions'
      ? 'openai-chat'
      : req.method === 'POST' && url.pathname === '/v1/responses'
        ? 'openai-responses'
        : geminiMatch
          ? 'gemini'
          : null;
  if (universalProto) {
    if (opts.authToken && !constantTimeEqual(extractProxyAuthToken(req, url), opts.authToken)) {
      sendProtocolError(res, universalProto, 401, 'OpenBridge: missing or invalid authentication token', 'authentication_error');
      return;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      sendProtocolError(res, universalProto, 415, 'OpenBridge: Content-Type must be application/json', 'invalid_request_error');
      return;
    }
    let body;
    try {
      const raw = await readBody(req, opts);
      body = safeParseJson(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendProtocolError(res, universalProto, 400, 'Request body must be a valid JSON object', 'invalid_request_error');
        return;
      }
    } catch (err) {
      if (err.statusCode === 413 || err.statusCode === 408) {
        sendBodyLimitError(req, res, err, universalProto);
      } else {
        sendProtocolError(res, universalProto, err.statusCode || 400, err.message, 'invalid_request_error');
      }
      return;
    }
    let geminiModel = '';
    if (geminiMatch) {
      try {
        geminiModel = decodeURIComponent(geminiMatch[1]);
      } catch {
        sendProtocolError(res, 'gemini', 400, 'Malformed model identifier', 'invalid_request_error');
        return;
      }
    }
    const modelHint = geminiMatch ? geminiModel : body.model;
    const route = resolveUniversalRoute(modelHint, opts);
    if (route.variant) {
      sendProtocolError(res, universalProto, 400, 'OpenBridge: model variants require the /v1/messages serve route', 'invalid_request_error');
      return;
    }
    if (!opts.providers.get(route.provider)) {
      sendProtocolError(res, universalProto, 404, `OpenBridge: unknown provider ${route.provider}`, 'not_found_error');
      return;
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    req.once('aborted', onAbort);
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      // Failover applies to universal ingress too (#9): circular attempts run
      // under one overall deadline, errors are deferred to this loop, and the
      // next candidate comes from the configured fallback chain / default.
      const sessionId = resolveRequestSessionId(body, opts, req) || (typeof body?.prompt_cache_key === 'string' ? body.prompt_cache_key : null);
      const deadlineAt = Date.now() + (opts.retryDeadlineMs || opts.upstreamTimeoutMs || 900000);
      const tried = new Set();
      const failures = [];
      let currentRoute = route;
      let lastOutcome = null;
      let succeeded = false;
      for (let attempt = 0; attempt < (opts.maxAttempts || 4); attempt += 1) {
        if (controller.signal.aborted) break;
        if (attempt > 0 && Date.now() >= deadlineAt) break;
        const provider = opts.providers.get(currentRoute.provider);
        if (!provider) break;
        const key = `${currentRoute.provider}/${currentRoute.modelId}`;
        if (tried.has(key)) break;
        tried.add(key);
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) break;
        const attemptOpts = { ...opts, upstreamTimeoutMs: Math.max(1, Math.min(opts.upstreamTimeoutMs || 900000, remainingMs)) };
        const attemptTimeout = upstreamTimeout(attemptOpts, controller.signal);
        const attemptTrace = req.openbridgeTrace?.attempt(currentRoute);
        let outcome;
        try {
          outcome = await dispatchUniversalRequest({
            clientProtocol: universalProto,
            body,
            modelHint,
            servedModel: `${currentRoute.provider}/${currentRoute.modelId}`,
            streamHint: geminiMatch ? geminiMatch[2] === 'streamGenerateContent' : Boolean(body.stream),
            route: currentRoute,
            provider,
            fetchImpl,
            stateStore: opts.responsesStateStore,
            effortOverride: opts.effort,
            res,
            signal: controller.signal,
            attemptTimeout,
            deferError: true,
            log,
            onRetry: attemptTrace?.retry,
            sessionId,
            clientCwd: opts.clientCwd || process.cwd(),
          });
        } catch (err) {
          outcome = { ok: false, status: err.statusCode || 502, type: 'api_error', message: `OpenBridge translation failed: ${err.message}`, retryable: true };
          log(`[openbridge] universal ${universalProto} failed: ${err.stack || err.message}`);
        } finally {
          attemptTimeout.settled();
        }
        attemptTrace?.done(outcome);
        if (outcome?.aborted || controller.signal.aborted) { lastOutcome = null; break; }
        if (outcome?.ok) { succeeded = true; break; }
        const uQuota = outcome?.quotaRefusal === true || isHardFreeQuotaFailure({ type: outcome?.type, message: outcome?.message });
        const uRetryAfterMs = parseRetryAfterMs(outcome?.retryAfter);
        lastOutcome = {
          ok: false,
          status: uQuota ? 429 : outcome?.status || 502,
          type: uQuota ? 'rate_limit_error' : outcome?.type || statusToErrorType(outcome?.status || 502),
          message: outcome?.message || 'OpenBridge: upstream request failed',
          authFailure: outcome?.authFailure === true || (outcome?.authFailure === undefined && (outcome?.status === 401 || outcome?.status === 403) && !uQuota),
          quotaRefusal: uQuota,
          retryable: uQuota ? false : outcome?.retryable,
          transport: outcome?.transport === true,
          retryAfterMs: uRetryAfterMs,
          headers: uQuota && uRetryAfterMs > 0 ? { 'retry-after': String(Math.max(1, Math.ceil(uRetryAfterMs / 1000))) } : undefined,
          networkFailure: outcome?.networkFailure === true,
          timeout: outcome?.timeout === true,
        };
        failures.push({ route: { provider: currentRoute.provider, modelId: currentRoute.modelId }, outcome: lastOutcome });
        if (res.headersSent) break;
        const rejected = lastOutcome.authFailure === true;
        const modelMissing = !rejected && (
          lastOutcome.status === 404 ||
          /model[_\s-]?not[_\s-]?found|unknown model|does not exist/i.test(`${lastOutcome.type || ''} ${lastOutcome.message || ''}`)
        );
        const retryable = isRetryableFailure(lastOutcome);
        if (!rejected && !modelMissing && !retryable) break;
        if (rejected) {
          markInvalidRoute(opts.invalidProviders, currentRoute.provider, currentRoute.modelId, {
            providerObj: provider,
            modelScoped: isModelSpecificAuthError(lastOutcome),
            ttlMs: resolveAuthInvalidationTtlMs(opts.authInvalidationTtlMs),
          });
          opts.warnAuthOnce?.(currentRoute.provider);
        }
        const next = await selectFailoverRoute({
          requestedRoute: currentRoute,
          defaultRoute: opts.defaultRoute,
          haikuRoute: opts.haikuRoute,
          providers: opts.providers,
          invalidProviders: opts.invalidProviders,
          catalog: opts.catalog,
          sessionId,
          opts,
          log,
          tried,
        });
        if (!next) break;
        if (retryable) {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) break;
          const legacyCap = Number.isFinite(Number(opts.gatewayRetryDelayMs)) && opts.gatewayRetryDelayMs != null
            ? Math.max(0, Number(opts.gatewayRetryDelayMs))
            : null;
          const delayMs = Math.min(
            computeRetryDelayMs({
              attempt,
              baseMs: opts.retryBaseMs ?? 250,
              maxMs: opts.retryMaxMs ?? 5000,
              retryAfterMs: lastOutcome.retryAfterMs ?? null,
              random: typeof opts.retryRandom === 'function' ? opts.retryRandom : Math.random,
            }),
            legacyCap ?? (opts.retryMaxMs ?? 5000),
            remaining,
          );
          if (delayMs > 0 && !controller.signal.aborted) {
            await new Promise((resolve) => {
              const onAbort2 = () => { clearTimeout(timer); resolve(); };
              const timer = setTimeout(() => { controller.signal.removeEventListener('abort', onAbort2); resolve(); }, delayMs);
              controller.signal.addEventListener('abort', onAbort2, { once: true });
            });
          }
          if (controller.signal.aborted) { lastOutcome = null; break; }
          if (Date.now() >= deadlineAt) break;
        }
        req.openbridgeTrace?.failover(currentRoute, next, modelMissing ? 'model_missing' : rejected ? 'credentials_rejected' : 'retryable_failure');
        currentRoute = next;
      }
      if (!succeeded && lastOutcome && !res.headersSent && !controller.signal.aborted) {
        const finalOutcome = withAggregateFailure(lastOutcome, failures);
        sendProtocolError(
          res,
          universalProto,
          finalOutcome.status || 502,
          finalOutcome.message || 'OpenBridge: upstream request failed',
          finalOutcome.type || statusToErrorType(finalOutcome.status || 502),
          { retryable: finalOutcome.retryable !== false, code: finalOutcome.status === 400 ? finalOutcome.code || null : null, extraHeaders: finalOutcome.headers || null },
        );
      }
    } catch (err) {
      log(`[openbridge] universal ${universalProto} failed: ${err.stack || err.message}`);
      sendProtocolError(res, universalProto, err.statusCode || 502, `OpenBridge translation failed: ${err.message}`, 'api_error');
    } finally {
      req.removeListener('aborted', onAbort);
    }
    return;
  }

  if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
    sendAnthropicError(res, 404, 'not_found_error', `OpenBridge: unknown endpoint ${req.method} ${url.pathname}`);
    return;
  }

  if (opts.authToken && !constantTimeEqual(extractProxyAuthToken(req), opts.authToken)) {
    sendAnthropicError(res, 401, 'authentication_error', 'OpenBridge: missing or invalid authentication token');
    return;
  }
  if (!isJsonContentType(req.headers['content-type'])) {
    sendAnthropicError(res, 415, 'invalid_request_error', 'OpenBridge: Content-Type must be application/json');
    return;
  }

  try {
    await handleMessages(req, res, opts, log);
  } catch (err) {
    log(`[openbridge] /v1/messages failed: ${err.stack || err.message}`);
    const status = err.statusCode || 502;
    const type = status === 413 ? 'invalid_request_error' : 'api_error';
    sendAnthropicError(res, status, type, `OpenBridge translation failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Local `opencode serve` lane for OpenCode-managed providers
// ---------------------------------------------------------------------------

/** Fold an SSE chat-completion stream into one OpenAI-shaped response. */
export function collectSseToOpenai(rawText) {
  let model = 'unknown';
  let content = '';
  let reasoning = '';
  let finish = null;
  let usage = null;
  const toolCalls = new Map();
  for (const ev of parseSseEvents(rawText)) {
    const d = ev.data;
    if (!d || typeof d !== 'object') continue;
    if (d.error) throw new Error(d.error.message || 'upstream stream error');
    model = upstreamModel(d.model) || model;
    usage = mergeUsage(usage, d.usage);
    for (const choice of d.choices || []) {
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta || {};
      const chunkText =
        typeof delta.content === 'string'
          ? delta.content
          : typeof choice.message?.content === 'string'
            ? choice.message.content
            : '';
      if (chunkText) content += chunkText;
      const chunkReasoning =
        typeof delta.reasoning === 'string'
          ? delta.reasoning
          : typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof choice.message?.reasoning === 'string'
              ? choice.message.reasoning
              : typeof choice.message?.reasoning_content === 'string'
                ? choice.message.reasoning_content
                : '';
      if (chunkReasoning) reasoning += chunkReasoning;
      for (const tc of delta.tool_calls || choice.message?.tool_calls || []) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const cur = toolCalls.get(idx) || { id: null, type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) cur.id = tc.id;
        if (tc.function && tc.function.name) cur.function.name += tc.function.name;
        if (tc.function && tc.function.arguments) cur.function.arguments += tc.function.arguments;
        toolCalls.set(idx, cur);
      }
      const legacyCall = delta.function_call || choice.message?.function_call;
      if (legacyCall) {
        const cur = toolCalls.get('legacy') || { id: legacyCall.id || null, type: 'function', function: { name: '', arguments: '' } };
        if (legacyCall.name) cur.function.name += legacyCall.name;
        if (legacyCall.arguments) cur.function.arguments += legacyCall.arguments;
        toolCalls.set('legacy', cur);
      }
    }
  }
  // Keep reasoning in its own field; openaiToAnthropic turns it into a
  // separate thinking block instead of visible assistant text.
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size) {
    message.tool_calls = [...toolCalls.entries()]
      .sort((a, b) => (typeof a[0] === 'number' ? a[0] : Number.MAX_SAFE_INTEGER) - (typeof b[0] === 'number' ? b[0] : Number.MAX_SAFE_INTEGER))
      .map(([, v], i) => ({ ...v, id: v.id || `call_${i}` }));
  }
  return {
    id: `chatcmpl-${Date.now()}`,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finish || (toolCalls.size ? 'tool_calls' : 'stop'),
      },
    ],
    usage: usage || {},
  };
}

const GATEWAY_BUSY = new Set([502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only *explicit* free-tier / quota refusals. A generic "free tier" mention in
// an unrelated 403 must not suppress credential failover or error masking.
const HARD_QUOTA_RE =
  /freeusage|free usage limit|quotaexceeded|quota exceeded|only be used from within opencode/i;

/** Parse a `Retry-After` value (delta seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  const delta = at - Date.now();
  return delta > 0 ? delta : 0;
}

/** Whole seconds still left in a timestamped entry (at least 1). */
export function remainingCooldownSeconds(entry, now = Date.now()) {
  return Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
}

/** Serve failures that mean the run itself was attempted (not a start failure). */
const SERVE_RUN_FAILURE_CODES = new Set([
  'SERVE_TIMEOUT',
  'SERVE_REQUEST_TIMEOUT',
  'SERVE_RUN_FAILED',
  'SERVE_RUN_INTERRUPTED',
  'SERVE_EMPTY_ANSWER',
  'SERVE_PERMISSION_REJECTED',
  'SERVE_TOOL_BLOCKED',
  'PROMPT_FAILED',
]);

/** Is this failure an explicit free-tier / quota refusal? */
function isHardFreeQuotaFailure(failure) {
  if (!failure) return false;
  return HARD_QUOTA_RE.test(`${failure.type || ''} ${failure.message || ''}`);
}

/** Is this failure a quota/rate-limit refusal worth surfacing as 429? */
function isQuotaFailure(failure) {
  if (!failure) return false;
  if (failure.status === 429) return true;
  return isHardFreeQuotaFailure(failure);
}

function retryAfterSecondsFromFailure(last, now = Date.now()) {
  if (!last) return null;
  if (Number.isFinite(last.retryAfterMs) && last.retryAfterMs > 0) {
    return Math.max(1, Math.ceil(last.retryAfterMs / 1000));
  }
  if (last.retryAfter === null || last.retryAfter === undefined || last.retryAfter === '') return null;
  const parsed = parseRetryAfterMs(last.retryAfter);
  if (parsed === null || parsed === 0) return null;
  return Math.max(1, Math.ceil(parsed / 1000));
}

/** Human-readable, lane-labeled summary of one upstream failure. */
export function formatLaneFailure(last, now = Date.now()) {
  if (!last) return 'no response';
  const message = last.message || 'no response';
  const statusPart = last.status ? `HTTP ${last.status}: ` : '';
  const retrySeconds = retryAfterSecondsFromFailure(last, now);
  const retry = retrySeconds ? `, retry-after ${retrySeconds}s` : '';
  return `${statusPart}${message}${retry}`;
}

const SERVE_DEAD_CAUSE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
// Request/response timeouts and caller aborts do not prove the server process
// is dead; respawning on them causes duplicate work and masks the real failure.
const SERVE_NON_DEAD_CAUSE_CODES = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR']);

/** Could this serveChat() failure mean the local `opencode serve` process is dead/unreachable? */
export function isServeDeadError(err) {
  if (!err) return false;
  if (err.code === 'SERVE_REQUEST_TIMEOUT' || err.code === 'SERVE_CANCELLED') return false;
  const causeCode = err.causeCode || (err.cause && err.cause.code) || null;
  if (causeCode && SERVE_NON_DEAD_CAUSE_CODES.has(causeCode)) return false;
  if (
    err.code === 'SERVE_UNREACHABLE' ||
    err.code === 'SERVER_UNAVAILABLE' ||
    err.code === 'SERVER_EXITED' ||
    err.code === 'SERVER_TIMEOUT' ||
    err.code === 'SERVER_SPAWN_FAILED'
  ) {
    return true;
  }
  if (causeCode && SERVE_DEAD_CAUSE_CODES.has(causeCode)) return true;
  return /fetch failed|ECONNREFUSED|ECONNRESET|EPIPE/i.test(String(err.message || ''));
}

/** Diagnostic suffix for logs: child pid/exit/stderr tail plus full fetch cause. */
function describeServeFailure(server, err) {
  const bits = [];
  if (server && server.pid !== undefined && server.pid !== null) bits.push(`pid ${server.pid}`);
  if (server && server.exited) {
    const code = server.exitCode !== null && server.exitCode !== undefined ? ` code ${server.exitCode}` : '';
    const sig = server.exitSignal ? ` signal ${server.exitSignal}` : '';
    bits.push(`exited${code}${sig}`);
  }
  if (err) {
    const cause = err.cause;
    const causeCode = err.causeCode || (cause && cause.code);
    const causeMsg = cause && cause.message;
    const causeText = [causeCode, causeMsg && causeMsg !== causeCode ? causeMsg : ''].filter(Boolean).join(': ');
    if (causeText) bits.push(`cause ${causeText}`);
  }
  const tail = server && server.stderrTail ? String(server.stderrTail).trim().split(/\r?\n/).slice(-5).join(' | ') : '';
  if (tail) bits.push(`stderr: ${tail}`);
  return bits.length ? ` [${bits.join('; ')}]` : '';
}

/** Strip leaked reasoning wrappers from a buffered OpenAI-shaped response. */
function sanitizeOpenaiLike(json) {
  if (!json) return json;
  for (const choice of json.choices || []) {
    const msg = choice && choice.message;
    if (msg && typeof msg.content === 'string') msg.content = stripThinkTags(msg.content);
  }
  return json;
}

const STATEFUL_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a model reference is Claude Code's tiered/background alias. */
export function isAliasRequest(requestedModel, rawModel, canonicalModel, defaultRoute, haikuRoute, customAliases = null) {
  const rawKey = String(rawModel || '').split('[')[0].trim();
  if (rawKey && lookupCustomAlias(rawKey, customAliases)) {
    return BACKGROUND_ALIAS_KEYS.has(rawKey.toLowerCase());
  }
  const servedDefault = servedModelId(defaultRoute.provider, defaultRoute.modelId);
  const servedHaiku = servedModelId(haikuRoute.provider, haikuRoute.modelId);
  if (canonicalModel === servedHaiku && canonicalModel !== servedDefault) return true;
  if (rawKey && ALIAS_TIER_RE.test(rawKey)) return true;
  return false;
}

/** Should a provider retry/mark credential invalid on 401/403? */
function isCredentialRejected(status) {
  return status === 401 || status === 403;
}

/**
 * Whether a failed attempt outcome is transient and may fail over to the
 * next candidate route (#9). Pre-commit only: once bytes are sent there is
 * nothing safe to fail over. Hard quota refusals stay terminal (the client
 * was told not to retry), and credential failures keep their own branch.
 */
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * Classify a fetch/transport error as a transient network or timeout failure
 * (#9). Covers Node/undici error codes on the error itself and nested causes,
 * plus the AbortError produced when the per-attempt deadline expires.
 */
export function isRetryableNetworkError(err, { timedOut = false } = {}) {
  if (timedOut) return true;
  if (!err) return false;
  const codes = [err.code, err.cause?.code, err.causeCode].filter(Boolean);
  if (codes.some((code) => RETRYABLE_NETWORK_CODES.has(String(code)))) return true;
  if (err.name === 'AbortError') return true;
  const text = `${err.message || ''} ${err.cause?.message || ''}`;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|network/i.test(text);
}

export function isRetryableFailure(outcome) {
  if (!outcome || outcome.ok || outcome.downstreamAborted) return false;
  if (outcome.committed || outcome.headersSent) return false;
  if (outcome.quotaRefusal === true || outcome.retryable === false) return false;
  if (outcome.authFailure) return false;
  if (outcome.networkFailure === true || outcome.timeout === true) return true;
  // Synthetic transport failures (no upstream HTTP response) are retryable
  // only when classified as network/timeout above; a genuine upstream 502
  // response carries no `transport` flag and falls through to status checks.
  if (outcome.transport === true) return false;
  const status = outcome.status;
  return status === 429 || status === 529 || (status >= 500 && status <= 599);
}

function describeFailedAttempt(route, outcome) {
  const label = servedModelId(route.provider, route.modelId);
  const status = outcome?.status ? `HTTP ${outcome.status}` : 'error';
  const detail = String(outcome?.message || outcome?.type || 'request failed').replace(/\s+/g, ' ').trim().slice(0, 160);
  return detail ? `${label} (${status}: ${detail})` : `${label} (${status})`;
}

/** Append an aggregate summary once more than one route attempt has failed (#9). */
function withAggregateFailure(outcome, failures) {
  if (!outcome || !Array.isArray(failures) || failures.length < 2) return outcome;
  const summary = failures.map(({ route, outcome: failed }) => describeFailedAttempt(route, failed)).join('; ');
  const base = outcome.message || 'OpenBridge: upstream request failed';
  return { ...outcome, message: `${base} OpenBridge: all ${failures.length} route attempts failed: ${summary}` };
}

export function routeIsFreeOpencode(providerId, modelId, provider) {
  const providerIsOpencode = providerId === 'opencode' || provider?.integrationID === 'opencode' || /^console-/.test(providerId || '');
  if (!providerIsOpencode) return false;
  const listedFree = provider?.freeModels && typeof provider.freeModels.has === 'function' && provider.freeModels.has(modelId);
  if (listedFree) return true;
  // Use full model metadata when available so pricing metadata stays authoritative.
  const meta = modelMetaFor(provider, modelId);
  if (meta && typeof meta === 'object') return isFreeOpencodeModel(modelId, meta);
  // No catalog metadata: fall back to shared detector (name heuristic only when no pricing).
  return isFreeOpencodeModel(modelId);
}

function modelMetaFor(provider, modelId) {
  const meta = provider && provider.modelMeta && typeof provider.modelMeta === 'object' ? provider.modelMeta[modelId] : null;
  if (meta && typeof meta === 'object') return meta;
  if (provider && Array.isArray(provider.liveModels)) {
    const hit = provider.liveModels.find((m) => m && m.modelId === modelId);
    if (hit) return hit;
  }
  return null;
}

function providerBaseUrlFor(provider, modelId) {
  const meta = modelMetaFor(provider, modelId);
  return String((meta && meta.baseUrl) || provider?.baseUrl || '').replace(/\/+$/, '');
}

function explicitRouteProtocol(provider, modelId) {
  const meta = modelMetaFor(provider, modelId);
  if (meta && meta.protocol) return meta.protocol;
  if (meta && meta.package) return modelProtocolFromPackage(meta.package);
  if (provider && provider.protocol && provider.protocol !== 'serve') return provider.protocol;
  if (provider && provider.package) return modelProtocolFromPackage(provider.package);
  return null;
}

function providerProtocolFor(provider, modelId) {
  const explicit = explicitRouteProtocol(provider, modelId);
  if (explicit) return explicit;
  return provider?.compat === 'anthropic' ? 'anthropic-messages' : 'openai-chat';
}

function providerExtraHeaders(provider, modelId) {
  const meta = modelMetaFor(provider, modelId);
  const out = {};
  for (const map of [provider?.headers, meta?.headers]) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && !/^(authorization|x-api-key|cookie)$/i.test(k)) out[k] = v;
    }
  }
  return out;
}

// Validation errors can echo the original prompt under input or request.
function validationReason(text) {
  const parsed = safeParseJson(text) ?? text;
  const errors = [parsed, parsed?.error, parsed?.detail, parsed?.error?.detail].flat();
  return errors
    .flatMap((item) => typeof item === 'string' ? item : [item?.type, item?.code, item?.param, item?.message, item?.msg, item?.loc])
    .flat()
    .filter((value) => typeof value === 'string')
    .join(' ');
}

/** Retry only a validation error naming the optional usage parameter. */
export function streamUsageRetryBody(body, status, text) {
  if (!body.stream_options?.include_usage || ![400, 422].includes(status)) return null;
  const reason = validationReason(text);
  if (!/\b(?:stream_options|include_usage)\b/i.test(reason)) return null;
  const normalized = reason.replace(/[_-]/g, ' ');
  if (HARD_QUOTA_RE.test(normalized) || /insufficient quota|rate limit/i.test(normalized)) return null;
  const { stream_options, ...retry } = body;
  return retry;
}

function resolveServeVariant(route, body, variants) {
  const effort = body.output_config?.effort;
  const thinking = body.thinking;
  const requested = thinking?.type === 'disabled' ? 'none' : effort;
  const variant = route.variant || (variants.includes(requested) ? requested : undefined);
  const thinkingHandled = !thinking?.type ||
    (thinking.type === 'adaptive' && Boolean(variant)) ||
    (thinking.type === 'disabled' && variant === 'none');
  const ignored = (effort != null && effort !== variant) || !thinkingHandled || thinking?.budget_tokens != null;
  return { variant, ignored };
}

/**
 * Execute one route attempt. Returns a structured outcome so handleMessages
 * can fail over on auth failures before any bytes were written to `res`.
 */
async function attemptRoute({
  res,
  body,
  req,
  route,
  provider,
  opts,
  log,
  requestedModel,
  requestedRoute = null,
  writeEvent,
  isBackground = false,
  sessionId = null,
  beforeResponse = null,
  downstreamSignal = null,
  onRetry = () => {},
}) {
  const { fetchImpl } = opts;
  const target = route.modelId;
  const downstreamAborted = () => ({
    ok: false,
    downstreamAborted: true,
    status: 499,
    type: 'api_error',
    message: 'OpenBridge: client disconnected',
    authFailure: false,
  });
  const routeServedModel = servedModelId(route.provider, route.modelId);
  const matchesRequestedRoute =
    !requestedRoute ||
    (route.provider === requestedRoute.provider && route.modelId === requestedRoute.modelId);
  const servingModel = (matchesRequestedRoute && requestedModel) || routeServedModel;
  const protocol = providerProtocolFor(provider, target);
  // OpenCode owns authentication for its managed models. Even when a model
  // advertises a compatible HTTP protocol, route it through local `opencode serve`.
  const usesServe = usesServeLane(provider, route.provider);

  const warnAutoModeIfRequested = (lane) => {
    if (detectAutoModeRequest(req, body).requested) {
      opts.warnAutoModeOnce?.({ providerId: route.provider, modelId: target, lane });
    }
  };
  if (usesServe) {
    warnAutoModeIfRequested('opencode serve');
    const variants = opts.catalog.variantsByModel.get(routeServedModel) || [];
    const { variant, ignored } = resolveServeVariant(route, body, variants);
    if (ignored) opts.warnServeEffortOnce(route, isBackground);
    const outcome = await handleServeLane({
      res,
      body,
      route: variant ? { ...route, variant } : route,
      provider,
      opts,
      log,
      requestedModel: servingModel,
      writeEvent,
      isBackground,
      sessionId,
      signal: downstreamSignal,
      onRetry,
    });
    if (outcome && (outcome.ok || outcome.downstreamAborted)) return outcome;
    return outcome || { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: opencode serve lane failed' };
  }

  const baseUrl = providerBaseUrlFor(provider, target);
  if (!isDirectlyCallableProtocol(protocol)) {
    return {
      ok: false,
      status: 400,
      type: 'invalid_request_error',
      message: `OpenBridge: ${route.provider}/${target} uses ${protocol || 'an unsupported protocol'}, which OpenBridge cannot call directly. Run it inside OpenCode or pick another model with /model.`,
      authFailure: false,
    };
  }

  const extraHeaders = providerExtraHeaders(provider, target);
  const nativeCapable = provider.nativeAnthropic === true || provider.compat === 'anthropic';
  const explicitProtocol = explicitRouteProtocol(provider, target);
  const useNative =
    nativeCapable &&
    (explicitProtocol === 'anthropic-messages' || modelFamily(target) === 'anthropic') &&
    !opts.forceTranslation;

  if (useNative) {
    const outcome = await relayAnthropicNative({
      opts,
      body,
      targetModel: target,
      baseUrl,
      token: provider.token,
      req,
      res,
      fetchImpl,
      log,
      authScheme: provider.authScheme || 'bearer',
      extraHeaders,
      downstreamSignal,
    });
    if (outcome && (outcome.ok || outcome.downstreamAborted)) return outcome;
    return outcome || { ok: false, status: 502, type: 'api_error', message: 'native passthrough failed' };
  }

  warnAutoModeIfRequested('OpenAI translation');
  const openaiBody = anthropicToOpenai(body, {
    model: target,
    haikuModel: target,
    maxImageBytes: opts.maxImageBytes,
    maxImagesPerRequest: opts.maxImagesPerRequest,
  });
  const authScheme = provider.authScheme || 'bearer';
  const upstreamAuthHeaders =
    authScheme === 'x-api-key'
      ? { 'x-api-key': provider.token, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${provider.token}` };

  const timeout = upstreamTimeout(opts, downstreamSignal);
  const send = async (payload) => {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...extraHeaders,
        ...upstreamAuthHeaders,
        'content-type': 'application/json',
        accept: openaiBody.stream ? 'text/event-stream' : 'application/json',
        'user-agent': userAgent(),
      },
      body: JSON.stringify(payload),
      signal: timeout.signal,
    });
    const errorText = response.ok ? '' : await response.text().catch(() => '');
    return { response, errorText };
  };
  let result;
  try {
    result = await send(openaiBody);
    // Never retry (or fail over) once the client that asked is already gone.
    const retry = downstreamSignal?.aborted
      ? null
      : streamUsageRetryBody(openaiBody, result.response.status, result.errorText);
    if (retry) {
      onRetry('stream_usage_rejected');
      result = await send(retry);
    }
  } catch (err) {
    const expired = timeout.signal.aborted && !downstreamSignal?.aborted;
    timeout.settled();
    if (downstreamSignal?.aborted) return downstreamAborted();
    log(`[openbridge] upstream fetch failed (${route.provider}): ${err.message}`);
    const networkFailure = !expired && isRetryableNetworkError(err);
    return {
      ok: false,
      status: expired ? 504 : 502,
      type: 'api_error',
      message: expired
        ? `OpenBridge could not reach ${route.provider} (${redactUrl(baseUrl)}): upstream timed out`
        : `OpenBridge could not reach ${route.provider} (${redactUrl(baseUrl)}): ${err.message}`,
      authFailure: false,
      timeout: expired,
      networkFailure,
      transport: true,
    };
  }

  const up = result.response;
  if (!up.ok) {
    const text = result.errorText;
    timeout.settled();
    if (downstreamSignal?.aborted) return downstreamAborted();
    const parsed = safeParseJson(text);
    const message = parsed?.error?.message || parsed?.message || text.slice(0, 300) || up.statusText;
    const quotaRefusal = isHardFreeQuotaFailure({
      type: parsed?.error?.type || parsed?.type,
      message,
    });
    const retryAfter = up.headers && typeof up.headers.get === 'function' ? up.headers.get('retry-after') : null;
    const quotaHeaders = {};
    if (retryAfter && (up.status === 429 || quotaRefusal)) quotaHeaders['retry-after'] = retryAfter;
    if (quotaRefusal) quotaHeaders['x-should-retry'] = 'false';
    const effectiveStatus = quotaRefusal && up.status !== 429 ? 429 : up.status;
    log(`[openbridge] ${route.provider} upstream ${up.status}: ${redactErrorText(message)}`);
    return {
      ok: false,
      status: effectiveStatus,
      type: effectiveStatus === 429 ? 'rate_limit_error' : statusToErrorType(up.status),
      message: withFreeTierHint(redactErrorText(message), text),
      headers: Object.keys(quotaHeaders).length ? quotaHeaders : undefined,
      authFailure: isCredentialRejected(up.status) && !quotaRefusal,
      quotaRefusal,
      retryAfterMs: parseRetryAfterMs(retryAfter),
    };
  }

  // Keep the client alias for an echoed model and the route label on failover.
  const resolveModel = (reported) => {
    const actual = upstreamModel(reported);
    return matchesRequestedRoute && actual && actual !== target ? actual : servingModel;
  };

  if (openaiBody.stream) {
    let served;
    let response = up;
    try {
      // Both the live bridge and buffered background requests consume this body.
      if (up.body && /text\/event-stream/i.test(up.headers.get('content-type'))) {
        const progress = timeout.startStream();
        const stream = up.body.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            progress(chunk);
            controller.enqueue(chunk);
          },
        }), { signal: timeout.signal });
        response = new Response(stream, { headers: up.headers });
      }
      served = await writeLaneResponse({
        res,
        up: response,
        requestBody: body,
        resolveModel,
        writeEvent,
        log,
        wantsStream: true,
        sanitizeThink: provider?.sanitizeThink === true,
        bufferForBackground: isBackground,
        signal: timeout.signal,
        downstreamSignal,
      });
    } finally {
      timeout.settled(); // response fully consumed — no pending timer at exit
      // The live bridge can return at [DONE] before the transport reaches EOF.
      if (response !== up && !response.body.locked) response.body.cancel().catch(() => {});
    }
    if (served?.aborted) {
      return downstreamSignal?.aborted ? downstreamAborted() : { ok: false, status: 504, type: 'api_error', message: 'OpenBridge: upstream timed out while streaming' };
    }
    if (served?.ok === false) return served;
    if (served && served.truncated) {
      if (downstreamSignal?.aborted) return downstreamAborted();
      onRetry('stream_truncated');
      if (served.buffered || isBackground) {
        return await recoverTruncatedBuffered({ res, body, route, opts, log, requestedModel: servingModel, writeEvent, signal: downstreamSignal });
      }
      return await recoverTruncatedStream({ res, body, route, opts, log, writeEvent, nextIndex: served.nextIndex, usage: served.usage, signal: downstreamSignal });
    }
    return { ok: true, usage: served?.usage, estimatedInput: served?.estimatedInput, estimatedOutput: served?.estimatedOutput };
  }

  const text = up.body ? await up.text().catch(() => '') : '';
  timeout.settled();
  if (downstreamSignal?.aborted) return downstreamAborted();
  const ctype = (up.headers && typeof up.headers.get === 'function' ? up.headers.get('content-type') : '') || '';
  let json = null;
  if (ctype.includes('text/event-stream')) {
    // A buffered SSE answer without a terminal frame is truncated, never a complete end_turn.
    if (!sseSawTerminal(text)) {
      log('[openbridge] upstream stream ended before completion while buffering non-stream response');
      return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: upstream stream ended before completion' };
    }
    try { json = collectSseToOpenai(text); } catch { log('[openbridge] upstream stream error while buffering non-stream response'); }
  } else {
    json = safeParseJson(text);
  }
  if (!json) {
    return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: upstream returned a non-JSON response' };
  }
  if (json?.error || !json?.choices?.[0]?.message) {
    return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: upstream returned no valid chat completion' };
  }
  if (provider?.sanitizeThink === true) json = sanitizeOpenaiLike(json);
  if (beforeResponse) await beforeResponse();
  const anth = openaiToAnthropic(json, resolveModel(json.model), body);
  res.writeHead(200, JSON_HDR);
  res.end(JSON.stringify(anth));
  return { ok: true, usage: anth.usage, estimatedInput: tokenCount(json.usage?.prompt_tokens) === undefined, estimatedOutput: tokenCount(json.usage?.completion_tokens) === undefined };
}

/**
 * Resolve the route for a background/alias (ANTHROPIC_DEFAULT_*) request.
 * Preference order: the session's own active model, the requested tier, the
 * configured haiku route, the launch default. Never prefers opencode-go when
 * the active session runs on another usable provider, and never picks a
 * provider whose credential or model-specific route has failed within the
 * invalidation TTL (60 seconds by default).
 */
export const AUTH_INVALIDATION_TTL_MS = 60_000;

function resolveAuthInvalidationTtlMs(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return AUTH_INVALIDATION_TTL_MS;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : AUTH_INVALIDATION_TTL_MS;
}

function credentialFingerprint(provider) {
  const token = typeof provider?.token === 'string' ? provider.token : '';
  return token ? createHash('sha256').update(token).digest('hex').slice(0, 16) : '';
}

function isModelSpecificAuthError(outcome) {
  const text = `${outcome?.type || ''} ${outcome?.message || ''}`;
  // Credential-wide rejections can still echo the requested model name; never
  // treat those as model-specific or failover will retry the same dead key.
  if (/(invalid|expired|bad|missing|incorrect|revoked).{0,16}(api[\s_-]?key|token|credential|auth)|authentication failed|unauthorized api/i.test(text)) {
    return false;
  }
  return /\bmodel\b/i.test(text);
}

function authScopeKey(provider, { modelId = null, tokenHash = '' } = {}) {
  if (modelId) return `${provider}\0m:${modelId}`;
  if (tokenHash) return `${provider}\0k:${tokenHash}`;
  return String(provider || '');
}

function isInvalidRoute(invalidProviders, providerOrRoute, modelId = null, { providers = null, now = Date.now() } = {}) {
  if (!invalidProviders) return false;
  const provider = typeof providerOrRoute === 'object' && providerOrRoute ? providerOrRoute.provider : providerOrRoute;
  const model = typeof providerOrRoute === 'object' && providerOrRoute ? providerOrRoute.modelId : modelId;
  if (!provider) return false;
  if (invalidProviders instanceof Set) return invalidProviders.has(provider);
  const tokenHash = providers?.get ? credentialFingerprint(providers.get(provider)) : '';
  const keys = [
    ...(model ? [authScopeKey(provider, { modelId: model })] : []),
    ...(tokenHash ? [authScopeKey(provider, { tokenHash })] : []),
    authScopeKey(provider),
  ];
  if (invalidProviders instanceof Map) {
    for (const key of keys) {
      const expiresAt = invalidProviders.get(key);
      if (expiresAt === undefined) continue;
      if (typeof expiresAt === 'number' && expiresAt <= now) {
        invalidProviders.delete(key);
        continue;
      }
      return true;
    }
    return false;
  }
  if (typeof invalidProviders.has === 'function') {
    return keys.some((k) => invalidProviders.has(k));
  }
  return false;
}

function markInvalidRoute(invalidProviders, provider, modelId = null, { providerObj = null, modelScoped = false, ttlMs = AUTH_INVALIDATION_TTL_MS, now = Date.now() } = {}) {
  if (!invalidProviders || !provider) return;
  if (invalidProviders instanceof Map) {
    const tokenHash = modelScoped ? '' : credentialFingerprint(providerObj);
    const key = modelScoped
      ? authScopeKey(provider, { modelId })
      : authScopeKey(provider, { tokenHash });
    invalidProviders.set(key, now + ttlMs);
    return;
  }
  if (typeof invalidProviders.add === 'function') {
    invalidProviders.add(provider);
  }
}

function clearInvalidRoute(invalidProviders, provider, modelId = null, { providerObj = null } = {}) {
  if (!invalidProviders || !provider) return;
  if (invalidProviders instanceof Map) {
    invalidProviders.delete(authScopeKey(provider, { modelId }));
    const tokenHash = credentialFingerprint(providerObj);
    if (tokenHash) invalidProviders.delete(authScopeKey(provider, { tokenHash }));
    invalidProviders.delete(authScopeKey(provider));
    return;
  }
  if (typeof invalidProviders.delete === 'function') {
    invalidProviders.delete(provider);
  }
}

/**
 * Pick the safest provider/model route for background/alias traffic: a
 * session's preferred route (when provided), the requested route, the
 * configured haiku route, the launch default. Never prefers opencode-go when
 * the active session runs on another usable provider, and never picks a
 * provider/credential/model whose auth recently failed within the TTL.
 */
export function resolveSafeBackgroundRoute({ defaultRoute, haikuRoute, requestedRoute, providers, invalidProviders, alias, preferredRoute = null }) {
  const usable = (r) => Boolean(r && providers.has(r.provider) && !isInvalidRoute(invalidProviders, r, null, { providers }));
  const avoidGo = (r) =>
    alias && r.provider === 'opencode-go' && defaultRoute.provider !== 'opencode-go' && usable(defaultRoute);
  for (const candidate of [preferredRoute, requestedRoute, haikuRoute, defaultRoute]) {
    if (!usable(candidate) || avoidGo(candidate)) continue;
    return candidate;
  }
  return defaultRoute;
}

/** Resolve one explicit `provider/model` (or served alias) fallback-chain entry. */
function resolveConfiguredRouteRef(raw, { providers, aliasMap, customAliases } = {}) {
  let ref = normalizeModelId(String(raw || '').trim());
  const bracket = ref.indexOf('[');
  if (bracket > 0) ref = ref.slice(0, bracket);
  if (ref.startsWith('claude-ob-')) ref = ref.slice('claude-ob-'.length);
  ref = ref.trim();
  if (!ref) return null;
  const aliasHit = (aliasMap && (aliasMap.get(ref) || aliasMap.get(`${MODEL_ID_PREFIX}/${ref}`))) || lookupCustomAlias(ref, customAliases);
  if (aliasHit) {
    return aliasHit.provider && providers?.has?.(aliasHit.provider) ? aliasHit : null;
  }
  const slash = ref.indexOf('/');
  if (slash <= 0) return null;
  const provider = ref.slice(0, slash);
  const { modelId, variant } = splitModelVariant(ref.slice(slash + 1));
  if (!modelId || !providers?.has?.(provider)) return null;
  return variant ? { provider, modelId, variant } : { provider, modelId };
}

/**
 * Pick the next failover target.
 *
 * Order: user-configured `OPENBRIDGE_FALLBACK_CHAIN` entries first, then the
 * saved session route, then the default route, then remaining connected
 * providers in deterministic (sorted) order. OpenCode only contributes a model
 * when its catalog advertises one — there is no hard-coded last-resort model.
 */
async function selectFailoverRoute({ requestedRoute, defaultRoute, haikuRoute, providers, invalidProviders, catalog, sessionId, opts, log, tried = null }) {
  const candidates = [];
  for (const entry of opts?.fallbackChain || []) {
    const resolved = resolveConfiguredRouteRef(entry, {
      providers,
      aliasMap: catalog?.aliasMap,
      customAliases: opts?.customAliases,
    });
    if (resolved) candidates.push(resolved);
    else log(`[openbridge] ignoring unknown fallback chain entry: ${entry}`);
  }
  try {
    const sessionRef = sessionId ? await lookupSessionModelRef(sessionId, opts, { log }) : null;
    if (sessionRef) {
      const parsed = parseModelRef(sessionRef, { providers, defaultRoute, haikuRoute, aliasMap: catalog?.aliasMap, customAliases: opts?.customAliases });
      if (parsed && providers.has(parsed.provider)) candidates.push(parsed);
    }
  } catch {
    /* best effort */
  }
  if (defaultRoute) candidates.push(defaultRoute);
  // Remaining configured providers in deterministic provider-id order. Include
  // free models served by OpenCode only when the catalog actually lists one.
  for (const pid of [...providers.keys()].sort()) {
    if (pid === 'opencode') {
      const modelId = pickFreeOpencodeModel(catalog, providers);
      if (modelId) candidates.push({ provider: 'opencode', modelId });
    } else {
      const entry = (catalog?.data || []).find((m) => (catalog?.aliasMap?.get(m.id)?.provider) === pid && !isInvalidRoute(invalidProviders, catalog.aliasMap.get(m.id), null, { providers }));
      const hit = entry ? catalog.aliasMap.get(entry.id) : null;
      if (hit) candidates.push(hit);
    }
  }
  if (!candidates.some((c) => c.provider === 'opencode') && providers.has('opencode')) {
    const modelId = pickFreeOpencodeModel(catalog, providers);
    if (modelId) candidates.push({ provider: 'opencode', modelId });
  }
  const seen = new Set();
  const ordered = [];
  for (const c of candidates) {
    if (!c || !c.provider || !c.modelId) continue;
    const key = `${c.provider}/${c.modelId}`;
    if (seen.has(key) || isInvalidRoute(invalidProviders, c, null, { providers })) continue;
    seen.add(key);
    if (tried?.has(key)) continue;
    if (c.provider === requestedRoute.provider && c.modelId === requestedRoute.modelId) continue;
    ordered.push(c);
  }
  log(`[openbridge] failover candidates: ${ordered.map((c) => servedModelId(c.provider, c.modelId)).join(', ') || '(none)'}`);
  return ordered[0] || null;
}

function pickFreeOpencodeModel(catalog, providers, fallbackModel = null) {
  for (const m of catalog?.data || []) {
    const route = catalog.aliasMap?.get(m.id);
    if (!route || route.provider !== 'opencode') continue;
    if (routeIsFreeOpencode(route.provider, route.modelId, providers.get(route.provider))) return route.modelId;
  }
  return fallbackModel || null;
}

const SERVE_STREAM_KEEPALIVE_MS = 15000;
const SERVE_STREAM_KEEPALIVE_GRACE_MS = 15000;
// A serve run that emits nothing for this long still opens the SSE message so
// Claude Code shows the turn in progress instead of a silent spinner.
const SERVE_PROGRESS_GRACE_MS = 15000;
// Cadence of mid-stream message_delta events carrying the running token count.
const SERVE_PROGRESS_USAGE_MS = 2000;

function formatServeTimeoutSeconds(timeoutMs, elapsedMs) {
  const raw = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Number.isFinite(elapsedMs) && elapsedMs > 0
      ? elapsedMs
      : null;
  if (raw === null) return '';
  const seconds = raw / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(2)));
}

/** Emit SSE comments while a streaming serve request waits for its answer. */
function createServeSseKeepalive({ res, graceMs, intervalMs, signal }) {
  let graceTimer = null;
  let intervalTimer = null;
  let started = false;
  let stopped = false;
  const clearTimers = () => {
    if (graceTimer) clearTimeout(graceTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    graceTimer = null;
    intervalTimer = null;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimers();
    try { res.removeListener?.('close', stop); } catch { /* best effort */ }
    signal?.removeEventListener?.('abort', stop);
  };
  const writeComment = () => {
    if (stopped || res.writableEnded || res.destroyed) {
      stop();
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      stop();
    }
  };
  const begin = () => {
    graceTimer = null;
    if (stopped || signal?.aborted || res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      try {
        res.writeHead(200, SSE_HDR);
      } catch {
        stop();
        return;
      }
    }
    started = true;
    writeComment();
    if (stopped) return;
    intervalTimer = setInterval(writeComment, intervalMs);
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  }
  try { res.once?.('close', stop); } catch { /* best effort */ }
  if (!stopped) graceTimer = setTimeout(begin, Math.max(0, graceMs));
  return {
    get started() {
      return started;
    },
    stop,
  };
}

async function handleServeLane({ res, body, route, provider, opts, log, requestedModel, writeEvent, isBackground = false, signal = null, onRetry = () => {} }) {
  const chatImpl = typeof opts.chatImpl === 'function' ? opts.chatImpl : serveChat;
  const { fetchImpl } = opts;
  const wantsStream = body.stream === true;
  const keepaliveMs = Number.isFinite(opts?.serveKeepaliveMs) && opts.serveKeepaliveMs > 0
    ? opts.serveKeepaliveMs
    : SERVE_STREAM_KEEPALIVE_MS;
  const keepaliveGraceMs = Number.isFinite(opts?.serveKeepaliveGraceMs) && opts.serveKeepaliveGraceMs >= 0
    ? opts.serveKeepaliveGraceMs
    : SERVE_STREAM_KEEPALIVE_GRACE_MS;
  if (typeof opts.ensureServe !== 'function') {
    return {
      ok: false,
      status: 502,
      type: 'api_error',
      message:
        'OpenBridge: local opencode serve is not available for this provider. Start OpenCode or pick another model with /model.',
      headers: { 'x-should-retry': 'false' },
      authFailure: false,
      serveFailed: true,
    };
  }
  const keepalive = wantsStream
    ? createServeSseKeepalive({ res, graceMs: keepaliveGraceMs, intervalMs: keepaliveMs, signal })
    : null;
  let server = null;
  const progressGraceMs = Number.isFinite(opts?.serveProgressGraceMs) && opts.serveProgressGraceMs >= 0
    ? opts.serveProgressGraceMs
    : SERVE_PROGRESS_GRACE_MS;
  const progressUsageMs = Number.isFinite(opts?.serveProgressUsageMs) && opts.serveProgressUsageMs > 0
    ? opts.serveProgressUsageMs
    : SERVE_PROGRESS_USAGE_MS;

  // Serve-lane tool calls are encoded as `<openbridge_tool_call>` tags in the
  // text. Use the shared markdown-aware streaming parser so backtick-quoted or
  // fenced examples in prose never swallow the rest of the stream, while real
  // completed tags emit as tool_use blocks immediately.
  const serveTools = Array.isArray(body?.tools) ? body.tools : [];
  const toolChoiceNone =
    body?.tool_choice === 'none' ||
    (body?.tool_choice && typeof body.tool_choice === 'object' && body.tool_choice.type === 'none');
  const liveModel = servedModelId(route.provider, route.modelId);
  let liveSink = null;
  let liveCommitted = false;
  let deferredLiveThinking = '';
  let sawLiveText = false;
  let unclosedToolTagChars = 0;
  let currentFinishReason = '';
  let progressTimer = null;
  let progressGraceTimer = null;
  // Counts of tool calls already emitted live, keyed by name+input, so finish
  // can emit only the remainder without suppressing genuinely distinct
  // identical calls.
  const liveToolCounts = new Map();
  const serveToolKey = (call) => `${String(call?.name || '')}\u0000${safeStringify(call?.input ?? {})}`;
  const consumeLiveTool = (call) => {
    const key = serveToolKey(call);
    const count = liveToolCounts.get(key) || 0;
    if (count <= 0) return false;
    if (count === 1) liveToolCounts.delete(key);
    else liveToolCounts.set(key, count - 1);
    return true;
  };
  const clearProgressTimers = () => {
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    if (progressGraceTimer) {
      clearTimeout(progressGraceTimer);
      progressGraceTimer = null;
    }
  };
  const ensureLiveSink = () => {
    if (liveSink) return liveSink;
    liveSink = createAnthropicSseSink(writeEvent, {
      sanitizeThink: true,
      requestBody: body,
      defaultModel: liveModel,
    });
    liveCommitted = true;
    keepalive?.stop();
    if (!res.headersSent) res.writeHead(200, SSE_HDR);
    progressTimer = setInterval(() => {
      if (signal?.aborted || res.destroyed || res.writableEnded) {
        clearProgressTimers();
        return;
      }
      try {
        const emitted = liveSink?.emitProgressUsage?.();
        // Keep the committed stream alive during genuine provider silence
        // without inventing content or token counts.
        if (!emitted) liveSink?.ping?.();
      } catch {
        /* stream already closed */
      }
    }, progressUsageMs);
    if (typeof progressTimer.unref === 'function') progressTimer.unref();
    return liveSink;
  };
  const emitLiveText = (text) => {
    if (!text) return;
    sawLiveText = true;
    ensureLiveSink().handleDelta({
      model: liveModel,
      choices: [{ index: 0, delta: { content: text } }],
    });
  };
  const emitLiveThinking = (text) => {
    if (!text) return;
    ensureLiveSink().handleThinking(text, liveModel);
  };
  const queueLiveThinking = (text) => {
    if (!text) return;
    if (sawLiveText) {
      // Interleaving a thinking block closes the active text block mid-token.
      // Hold it until the turn boundary so streamed text stays contiguous.
      deferredLiveThinking += text;
      return;
    }
    emitLiveThinking(text);
  };
  const emitLiveToolCall = (call) => {
    if (!call || typeof call.name !== 'string' || !call.name.trim()) return;
    if (toolChoiceNone) return;
    const key = serveToolKey(call);
    liveToolCounts.set(key, (liveToolCounts.get(key) || 0) + 1);
    ensureLiveSink().emitLiveToolCall(call);
  };
  const liveTagParser = createServeToolTagParser({
    tools: serveTools,
    onText: emitLiveText,
    onToolCall: emitLiveToolCall,
    onMalformedTag: (tagBlock) => {
      log(
        `[openbridge] opencode serve ignored malformed or unknown tool tag ${JSON.stringify({
          model: route.modelId,
          tagChars: tagBlock.length,
        })}`,
      );
      emitLiveText(
        '[OpenBridge: ignored malformed or unknown <openbridge_tool_call> tag.]',
      );
    },
    onUnclosedTag: (rest) => {
      unclosedToolTagChars = rest.length;
      log(
        `[openbridge] opencode serve terminated unclosed tool tag at stream end ${JSON.stringify({
          model: route.modelId,
          partialTagChars: rest.length,
          finishReason: currentFinishReason || null,
        })}`,
      );
    },
  });
  const pushLiveText = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    if (signal?.aborted || res.destroyed || res.writableEnded) return;
    liveTagParser.push(chunk);
  };
  const handleServeProgress = (event) => {
    if (!event || typeof event !== 'object') return;
    if (signal?.aborted || res.destroyed || res.writableEnded) return;
    if (event.type === 'text') {
      pushLiveText(event.delta);
      return;
    }
    if (event.type === 'thinking') {
      queueLiveThinking(event.delta);
      return;
    }
    if (event.type === 'tool') {
      const name = typeof event.name === 'string' && event.name ? event.name : 'tool';
      const state = event.state ? ` (${event.state})` : '';
      queueLiveThinking(`[OpenCode step: ${name}${state}]\n`);
    }
  };
  const flushHeldText = (finishReason = '') => {
    currentFinishReason = finishReason;
    const result = liveTagParser.flush();
    if (result?.sawUnclosedTag && finishReason !== 'length') {
      emitLiveText(
        `\n\n[OpenBridge: truncated <openbridge_tool_call> tag (${unclosedToolTagChars} chars) was not executed.]`,
      );
    }
  };
  const startSilenceProgress = () => {
    if (!wantsStream || progressGraceMs <= 0) return;
    progressGraceTimer = setTimeout(() => {
      progressGraceTimer = null;
      if (liveCommitted || signal?.aborted || res.destroyed || res.writableEnded) return;
      // Open the message so Claude Code shows the model and elapsed time while
      // the serve run is still silent. No fabricated thinking text: real
      // reasoning, text and tool events stream in as the provider emits them.
      ensureLiveSink();
      liveSink.start?.(liveModel);
    }, progressGraceMs);
    if (typeof progressGraceTimer.unref === 'function') progressGraceTimer.unref();
  };
  // The native MCP tool bridge publishes Claude Code's own tool definitions to
  // OpenCode. OpenCode Zen's free tier refuses such requests (a request with
  // Claude-style tool names gets `FreeUsageLimitError`), so free models keep
  // the prompt-tool channel instead; paid/key-backed routes get the bridge.
  const bridgeForRoute = opts.toolBridge && !routeIsFreeOpencode(route.provider, route.modelId, provider) ? opts.toolBridge : null;
  const attemptServe = async () => {
    server = await opts.ensureServe();
    return chatImpl({
      server,
      providerID: route.provider,
      modelId: route.modelId,
      ...(route.variant ? { variant: route.variant } : {}),
      body,
      fetchImpl,
      log,
      signal,
      ...(bridgeForRoute ? { toolBridge: bridgeForRoute } : {}),
      ...(wantsStream ? { onProgress: handleServeProgress } : {}),
    });
  };
  try {
    startSilenceProgress();
    let answer;
    try {
      answer = await attemptServe();
    } catch (err) {
      // The client went away: never restart the serve bridge or retry for it.
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      // Once text has been streamed the SSE document is committed; a retry
      // would duplicate it, so report the error through the committed path.
      if (!isServeDeadError(err) || liveCommitted) throw err;
      log(
        `[openbridge] opencode serve bridge failed${describeServeFailure(server, err)}: ${err.message}; restarting local opencode serve once`,
      );
      if (typeof opts.invalidateServe === 'function') {
        try {
          opts.invalidateServe(server);
        } catch {
          /* best effort */
        }
      } else if (server && typeof server.close === 'function' && !server.exited) {
        try {
          server.close();
        } catch {
          /* best effort */
        }
      }
      onRetry('serve_restarted');
      answer = await attemptServe();
    }
    if (signal?.aborted) return { ok: false, downstreamAborted: true };
    const visibleText = stripThinkTags(answer && answer.text ? answer.text : '');
    const toolCalls = Array.isArray(answer?.toolCalls) ? answer.toolCalls : [];
    const rawFinish = typeof answer?.finishReason === 'string' ? answer.finishReason.trim().toLowerCase() : '';
    const mappedFinish = toolCalls.length
      ? 'tool_calls'
      : rawFinish === 'length'
        ? 'length'
        : rawFinish === 'content_filter' || rawFinish === 'content-filter' || rawFinish === 'refusal'
          ? 'content_filter'
          : 'stop';
    const answerModelId = typeof answer?.modelId === 'string' && answer.modelId.trim() ? answer.modelId.trim() : '';
    const actualModel = servedModelId(route.provider, answerModelId || route.modelId);
    const message = { role: 'assistant', content: visibleText };
    if (toolCalls.length) {
      message.content = visibleText || null;
      message.tool_calls = toolCalls.map((call, index) => ({
        id: call?.id || `call_${index}`,
        type: 'function',
        function: {
          name: call?.name || 'unknown_tool',
          arguments: safeStringify(call?.input ?? {}),
        },
      }));
    }
    const synth = {
      id: `chatcmpl-serve-${Date.now()}`,
      model: actualModel,
      choices: [
        {
          index: 0,
          message,
          finish_reason: mappedFinish,
        },
      ],
      usage: {},
    };
    let sseMeta = null;
    if (wantsStream) {
      clearProgressTimers();
      if (liveCommitted) {
        // Narration was streamed live; finish with any tool calls that were not
        // already emitted when their <openbridge_tool_call> tag completed.
        flushHeldText(mappedFinish);
        if (deferredLiveThinking) {
          const pendingThinking = deferredLiveThinking;
          deferredLiveThinking = '';
          emitLiveThinking(pendingThinking);
        }
        const pendingCalls = toolCalls.filter((call) => !consumeLiveTool(call));
        if (pendingCalls.length) {
          liveSink.handleDelta({
            model: actualModel,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: pendingCalls.map((call, index) => ({
                    index,
                    id: call?.id || `call_${index}`,
                    type: 'function',
                    function: {
                      name: call?.name || 'unknown_tool',
                      arguments: safeStringify(call?.input ?? {}),
                    },
                  })),
                },
                finish_reason: 'tool_calls',
              },
            ],
          });
        }
        sseMeta = liveSink.finish(mappedFinish);
      } else {
        // Nothing was streamed (or chatImpl produced no progress events):
        // emit the whole answer as one SSE document.
        keepalive?.stop();
        if (!res.headersSent) res.writeHead(200, SSE_HDR);
        sseMeta = bridgeNonStreamIntoSse(synth, actualModel, writeEvent, body);
      }
      if (typeof writeEvent.drain === 'function') await writeEvent.drain();
      await endResponse(res);
    } else {
      const anth = openaiToAnthropic(synth, actualModel, body);
      sseMeta = { usage: anth.usage };
      res.writeHead(200, JSON_HDR);
      res.end(JSON.stringify(anth));
    }
    return { ok: true, usage: sseMeta?.usage, estimatedInput: true, estimatedOutput: true, variant: route.variant };
  } catch (err) {
    keepalive?.stop();
    clearProgressTimers();
    if (signal?.aborted) return { ok: false, downstreamAborted: true };
    const cause = err && err.cause;
    const causeText = cause ? ` (cause ${[err.causeCode || cause.code, cause.message].filter(Boolean).join(': ')})` : '';
    log(`[openbridge] opencode serve bridge failed${describeServeFailure(server, err)}: ${err.message}${causeText}`);
    const headers = { 'x-should-retry': 'false' };
    const hint = 'Run the model inside OpenCode, or pick another connected provider model with /model.';
    const serveQuota = isQuotaFailure({
      status: err && err.errorStatus,
      type: err && err.errorType,
      message: err && err.message,
    });
    const emitCommittedError = async (rawOutcome) => {
      const outcome = { ...rawOutcome, message: redactSecrets(rawOutcome.message) };
      if (!res.headersSent) return outcome;
      // Even a keepalive commits the headers. Both serve deadlines must
      // signal a non-retryable error in the stream itself from here on.
      const { headers: _headers, ...committed } = outcome;
      const errorType = outcome.status === 504 ? 'invalid_request_error' : outcome.type || 'api_error';
      if (liveCommitted) {
        // A message_start was already streamed: report the failure in place
        // instead of opening a second message. Claude Code collapses SSE
        // error frames into a generic "Server error mid-response", so emit
        // the real reason as final visible text too before the error frame.
        liveSink.emitErrorNotice(outcome.message);
        liveSink.closeOnError();
        writeEvent('error', { type: 'error', error: { type: errorType, message: outcome.message } });
        writeEvent('message_stop', { type: 'message_stop' });
      } else {
        writeSseError(writeEvent, outcome.message, servedModelId(route.provider, route.modelId), errorType, true);
      }
      if (typeof writeEvent?.drain === 'function') await writeEvent.drain();
      await endResponse(res);
      return { ...committed, type: errorType, headersSent: true };
    };
    if (serveQuota) {
      let retryMs = Number.isFinite(err && err.retryAfterMs) ? err.retryAfterMs : null;
      if (retryMs === null && err && err.retryAfter !== undefined) {
        const parsed = parseRetryAfterMs(err.retryAfter);
        if (parsed !== null) retryMs = parsed;
      }
      if (retryMs !== null && retryMs > 0) headers['retry-after'] = String(Math.max(1, Math.ceil(retryMs / 1000)));
      const reset = formatQuotaResetText(retryMs);
      const detail = sanitizeQuotaDetail((err && err.hint) || (err && err.message) || '');
      const detailText = detail ? ` ${detail}` : '';
      const scope = routeIsFreeOpencode(route.provider, route.modelId, provider) ? 'OpenCode free tier' : 'OpenCode';
      return await emitCommittedError({
        ok: false,
        status: 429,
        type: 'rate_limit_error',
        message: `OpenBridge: ${scope} temporarily rate-limited${reset ? `, ${reset}` : ''}.${detailText} Try another connected provider with /model or wait for the reset.`,
        headers,
        authFailure: false,
        serveFailed: true,
        // The serve lane already ran (and internally retried/recovered);
        // outer failover after quota is the user's /model choice, not ours.
        retryable: false,
      });
    }
    if (err && err.code === 'SERVE_TOOL_BLOCKED') {
      const tool = typeof err.tool === 'string' && err.tool
        ? err.tool.replace(/[^\w.:-]/g, '?').slice(0, 64)
        : 'interactive tool';
      const status = typeof err.toolStatus === 'string' && err.toolStatus
        ? ` (status: ${err.toolStatus.replace(/[^\w.:-]/g, '?').slice(0, 32)})`
        : '';
      const message = `OpenBridge: OpenCode built-in "${tool}" tool is waiting for interactive input${status} in a headless session. OpenBridge cannot answer it; reply in text or use Claude Code's AskUserQuestion instead. Run the model inside OpenCode, or pick another connected provider model with /model.`;
      return await emitCommittedError({
        ok: false,
        status: 504,
        type: 'api_error',
        message,
        headers: { 'x-should-retry': 'false' },
        authFailure: false,
        serveFailed: true,
        retryable: false,
      });
    }
    if (err && err.code === 'SERVE_STALLED') {
      const phase = err.phase === 'first_progress' ? 'first_progress' : 'mid_stream';
      const seconds = formatServeTimeoutSeconds(err.timeoutMs, err.elapsedMs);
      const modelLabel = route.modelId || servedModelId(route.provider, route.modelId);
      const lastTool = typeof err.lastToolName === 'string' && err.lastToolName
        ? `; last tool: ${err.lastToolName.replace(/[^\w.:/-]/g, '?').slice(0, 64)}${err.lastToolState ? ` (${String(err.lastToolState).replace(/[^\w.:-]/g, '?').slice(0, 32)})` : ''}`
        : '';
      const message =
        phase === 'first_progress'
          ? `OpenBridge: OpenCode model run stalled before first output${seconds ? ` after ${seconds}s` : ''} (model: ${modelLabel}${lastTool}). Run the model inside OpenCode, or pick another connected provider model with /model.`
          : `OpenBridge: OpenCode model run stopped progressing${seconds ? ` after ${seconds}s` : ''} (model: ${modelLabel}${lastTool}). Run the model inside OpenCode, or pick another connected provider model with /model.`;
      return await emitCommittedError({
        ok: false,
        status: 504,
        type: 'api_error',
        message,
        headers: { 'x-should-retry': 'false' },
        authFailure: false,
        serveFailed: true,
        retryable: false,
      });
    }
    if (err && err.code === 'SERVE_TIMEOUT') {
      const seconds = formatServeTimeoutSeconds(err.timeoutMs, err.elapsedMs);
      const message = `OpenBridge: OpenCode model run timed out${seconds ? ` after ${seconds}s` : ''}. Run the model inside OpenCode, or pick another connected provider model with /model.`;
      return await emitCommittedError({
        ok: false,
        status: 504,
        type: 'api_error',
        message,
        headers: { 'x-should-retry': 'true' },
        authFailure: false,
        serveFailed: true,
        // A timed-out serve run may still be executing; never fail the same
        // turn over to another provider behind its back.
        retryable: false,
      });
    }
    const rawStatus = Number(err && err.errorStatus);
    const errorStatus = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : null;
    const authFailure = errorStatus === 401 || errorStatus === 403;
    const modelMissing =
      errorStatus === 404 ||
      /model[_\s-]?not[_\s-]?found|unknown model|does not exist/i.test(
        `${(err && err.errorType) || ''} ${(err && err.message) || ''}`,
      );
    const status = authFailure ? errorStatus : modelMissing ? errorStatus || 404 : 502;
    const type = authFailure ? 'authentication_error' : modelMissing ? 'not_found_error' : 'api_error';
    const detail = err && err.message ? redactErrorText(err.message) : 'unknown error';
    const typeDetail =
      err && err.errorType && !detail.includes(err.errorType) ? ` (${err.errorType})` : '';
    const label = isServeDeadError(err) ? 'local opencode serve failed' : 'OpenCode run failed';
    return await emitCommittedError({
      ok: false,
      status,
      type,
      message: `OpenBridge: ${label} (${detail}${typeDetail}). ${hint}`,
      headers,
      authFailure,
      serveFailed: true,
      // Serve-lane generic failures already consumed inner lane retries;
      // only auth/model-missing fail over from here (existing semantics).
      retryable: false,
    });
  } finally {
    keepalive?.stop();
    clearProgressTimers();
  }
}

/** Did a raw SSE document contain an explicit finish_reason? ([DONE] alone is not terminal proof.) */
function sseSawTerminal(raw) {
  for (const ev of parseSseEvents(raw)) {
    const choices = ev.data && ev.data.choices;
    if (Array.isArray(choices) && choices.some((c) => c && c.finish_reason)) return true;
  }
  return false;
}

/** A structurally valid Anthropic SSE error document (message_start -> error -> stop). */
function writeSseError(writeEvent, message, model = 'unknown', errorType = 'api_error', includeNotice = false) {
  writeEvent('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
  if (includeNotice) {
    // Claude Code collapses SSE error frames into a generic mid-response
    // banner. Emit the real reason as a text block so it stays visible.
    writeEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    writeEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: String(message) },
    });
    writeEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
  }
  writeEvent('error', { type: 'error', error: { type: errorType, message } });
  writeEvent('message_stop', { type: 'message_stop' });
}

/**
 * A buffered (background) lane answer turned out to be truncated before any
 * bytes were written. Retry once through `opencode serve`; only if that fails
 * emit an explicit error document (never a truncated "success").
 */
async function recoverTruncatedBuffered({ res, body, route, opts, log, requestedModel, writeEvent, signal = null }) {
  log('[openbridge] upstream stream ended before completion; retrying through opencode serve');
  if (signal?.aborted) return { ok: false, downstreamAborted: true };
  if (typeof opts.ensureServe === 'function') {
    try {
      const server = await opts.ensureServe();
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      const answer = await serveChat({
        server,
        providerID: route.provider,
        modelId: route.modelId,
        body,
        fetchImpl: opts.fetchImpl,
        log,
        signal,
      });
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      const visibleText = stripThinkTags(answer.text || '');
      const toolCalls = Array.isArray(answer?.toolCalls) ? answer.toolCalls : [];
      const message = { role: 'assistant', content: visibleText };
      if (toolCalls.length) {
        message.content = visibleText || null;
        message.tool_calls = toolCalls.map((call, index) => ({
          id: call?.id || `call_${index}`,
          type: 'function',
          function: { name: call?.name || 'unknown_tool', arguments: safeStringify(call?.input ?? {}) },
        }));
      }
      const answerModelId = typeof answer?.modelId === 'string' && answer.modelId.trim() ? answer.modelId.trim() : '';
      const actualModel = servedModelId(route.provider, answerModelId || route.modelId);
      const synth = {
        id: `chatcmpl-serve-${Date.now()}`,
        model: actualModel,
        choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
        usage: {},
      };
      res.writeHead(200, SSE_HDR);
      bridgeNonStreamIntoSse(synth, actualModel, writeEvent, body);
      if (typeof writeEvent.drain === 'function') await writeEvent.drain();
      await endResponse(res);
      return { ok: true };
    } catch (err) {
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      log(`[openbridge] opencode serve retry after truncation failed: ${err.message}`);
    }
  }
  if (signal?.aborted) return { ok: false, downstreamAborted: true };
  res.writeHead(200, SSE_HDR);
  writeSseError(writeEvent, 'Upstream stream ended before completion and the local opencode retry failed.');
  if (typeof writeEvent.drain === 'function') await writeEvent.drain();
  await endResponse(res);
  return { ok: false };
}

/**
 * The upstream closed the SSE stream before a terminal frame. For foreground
 * requests, retry once through `opencode serve` and append the complete answer
 * instead of silently ending the turn mid-word. Only if that retry fails is a
 * truncation error surfaced.
 */
async function recoverTruncatedStream({ res, body, route, opts, log, writeEvent, nextIndex, usage, signal = null }) {
  log('[openbridge] upstream stream ended before completion; retrying through opencode serve');
  if (signal?.aborted) return { ok: false, downstreamAborted: true };
  if (typeof opts.ensureServe === 'function') {
    try {
      const server = await opts.ensureServe();
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      const answer = await serveChat({
        server,
        providerID: route.provider,
        modelId: route.modelId,
        body,
        fetchImpl: opts.fetchImpl,
        log,
        signal,
      });
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      const text = stripThinkTags(answer.text || '');
      const toolCalls = Array.isArray(answer?.toolCalls) ? answer.toolCalls : [];
      let index = typeof nextIndex === 'number' ? nextIndex : 1;
      let outputChars = text.length;
      if (text) {
        writeEvent('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        writeEvent('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: `\n\n${text}` },
        });
        writeEvent('content_block_stop', { type: 'content_block_stop', index });
        index += 1;
      }
      for (const call of toolCalls) {
        const inputJson = safeStringify(call?.input ?? {});
        outputChars += inputJson.length;
        writeEvent('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: call?.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
            name: call?.name || 'unknown_tool',
            input: {},
          },
        });
        writeEvent('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: inputJson },
        });
        writeEvent('content_block_stop', { type: 'content_block_stop', index });
        index += 1;
      }
      writeEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: toolCalls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { ...usage, output_tokens: usage.output_tokens + Math.ceil(outputChars / 4) },
      });
      writeEvent('message_stop', { type: 'message_stop' });
      if (typeof writeEvent.drain === 'function') await writeEvent.drain();
      await endResponse(res);
      return { ok: true };
    } catch (err) {
      if (signal?.aborted) return { ok: false, downstreamAborted: true };
      log(`[openbridge] opencode serve retry after truncation failed: ${err.message}`);
    }
  }
  if (signal?.aborted) return { ok: false, downstreamAborted: true };
  writeEvent('error', {
    type: 'error',
    error: { type: 'api_error', message: 'Upstream stream ended before completion and the local opencode retry failed.' },
  });
  writeEvent('message_stop', { type: 'message_stop' });
  if (typeof writeEvent.drain === 'function') await writeEvent.drain();
  await endResponse(res);
  return { ok: false };
}

/**
 * Write an upstream lane response as Anthropic SSE or JSON.
 * `bufferForBackground` folds a streamed answer into one complete message:
 * background/alias helpers must never receive a truncated fragment.
 * Returns `{ truncated, nextIndex, usage }` when a foreground stream ended early.
 */
async function writeLaneResponse({ res, up, requestBody, resolveModel, writeEvent, log, wantsStream, sanitizeThink = false, bufferForBackground = false, signal = null, downstreamSignal = null }) {
  const ctype = (up.headers && typeof up.headers.get === 'function' ? up.headers.get('content-type') : '') || '';
  const isSse = /text\/event-stream/i.test(ctype);
  const aborted = () => Boolean(signal?.aborted || downstreamSignal?.aborted);
  const drain = async () => {
    if (typeof writeEvent.drain === 'function') await writeEvent.drain(signal);
  };

  // A committed SSE response can finish with an error. Do not let its HTTP
  // 200 count as a successful attempt or persist the selected model.
  const failStream = async (rawMessage, started = false) => {
    const message = redactErrorText(rawMessage);
    if (!res.headersSent) res.writeHead(200, SSE_HDR);
    if (started) {
      writeEvent('error', { type: 'error', error: { type: 'api_error', message } });
      writeEvent('message_stop', { type: 'message_stop' });
    } else {
      writeSseError(writeEvent, message, resolveModel());
    }
    await drain();
    await endResponse(res);
    return { ok: false, status: 502, type: 'api_error', headersSent: true };
  };

  if (wantsStream && (bufferForBackground || !isSse || !up.body)) {
    // Background helpers and JSON fallbacks get the whole answer at once.
    let raw;
    try {
      raw = await up.text();
    } catch {
      if (aborted()) return { aborted: true, truncated: false };
      const message = 'OpenBridge: failed to read upstream response';
      // A background transport failure still has an uncommitted HTTP response.
      if (bufferForBackground) return { ok: false, status: 502, type: 'api_error', message };
      return failStream(message);
    }
    if (aborted()) return { aborted: true, truncated: false };
    let json = null;
    try {
      json = isSse ? collectSseToOpenai(raw) : safeParseJson(raw);
    } catch (err) {
      return failStream(`Upstream stream error: ${err.message}`);
    }
    // An explicit error at EOF must win over recovery for a missing [DONE].
    if (isSse && !sseSawTerminal(raw)) return { truncated: true, buffered: true };
    if (json?.error || !json?.choices?.[0]?.message) {
      return failStream('OpenBridge: upstream returned no valid chat completion');
    }
    if (sanitizeThink) json = sanitizeOpenaiLike(json);
    res.writeHead(200, SSE_HDR);
    const meta = bridgeNonStreamIntoSse(json, resolveModel(json.model), writeEvent, requestBody);
    await drain();
    await endResponse(res);
    return { truncated: false, ...meta };
  }

  if (wantsStream) {
    res.writeHead(200, SSE_HDR);
    try {
      const bridged = await bridgeOpenaiStreamToAnthropic(up.body, writeEvent, log, { sanitizeThink, requireFinish: true, requestBody, signal, resolveModel, liveTools: true });
      if (bridged.aborted) return { aborted: true, truncated: false };
      if (bridged.complete === false) return { truncated: true, nextIndex: bridged.nextIndex, usage: bridged.usage };
      await drain();
      await endResponse(res);
      return { truncated: false, usage: bridged.usage, estimatedInput: bridged.estimatedInput, estimatedOutput: bridged.estimatedOutput };
    } catch (err) {
      if (aborted()) return { aborted: true, truncated: false };
      log(`[openbridge] free-lane stream bridge failed: ${err.message}`);
      return failStream(`Upstream stream error: ${err.message}`, true);
    }
  }

  // Claude Code asked for JSON but the lane always streams: buffer and convert.
  let raw;
  try {
    raw = await up.text();
  } catch (err) {
    if (aborted()) return { aborted: true, truncated: false };
    sendAnthropicError(res, 502, 'api_error', redactErrorText(`Upstream stream error: ${err.message}`));
    return { truncated: false };
  }
  if (aborted()) return { aborted: true, truncated: false };
  let json;
  try {
    json = isSse ? collectSseToOpenai(raw) : safeParseJson(raw);
  } catch (err) {
    sendAnthropicError(res, 502, 'api_error', redactErrorText(`Upstream stream error: ${err.message}`));
    return { truncated: false };
  }
  if (isSse && !sseSawTerminal(raw)) {
    sendAnthropicError(res, 502, 'api_error', 'OpenBridge: upstream stream ended without a finish reason');
    return { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: upstream stream ended without a finish reason', truncated: false };
  }
  if (json && sanitizeThink) json = sanitizeOpenaiLike(json);
  if (!json) {
    sendAnthropicError(res, 502, 'api_error', 'OpenBridge: free lane returned a non-JSON response');
    return { truncated: false };
  }
  const anth = openaiToAnthropic(json, resolveModel(json.model), requestBody);
  res.writeHead(200, JSON_HDR);
  res.end(JSON.stringify(anth));
  return { truncated: false, usage: anth.usage, estimatedInput: tokenCount(json.usage?.prompt_tokens) === undefined, estimatedOutput: tokenCount(json.usage?.completion_tokens) === undefined };
}

/** Wait for a response write to drain when backpressure is signaled. */
export function waitForDrain(res, signal = null) {
  if (!res || res.destroyed || res.writableEnded || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const abortSignal = signal && typeof signal.addEventListener === 'function' ? signal : null;
    const done = () => {
      if (settled) return;
      settled = true;
      res.removeListener?.('drain', done);
      res.removeListener?.('close', done);
      res.removeListener?.('error', done);
      abortSignal?.removeEventListener?.('abort', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
    abortSignal?.addEventListener('abort', done, { once: true });
    if (abortSignal?.aborted) done();
  });
}

async function endResponse(res) {
  if (!res || res.destroyed || res.writableEnded) return;
  try {
    await new Promise((resolve) => res.end(resolve));
  } catch {
    /* already closed */
  }
}

function normalizeSessionId(value) {
  if (typeof value === 'string' && value.includes(',')) {
    return normalizeSessionId(value.split(','));
  }
  if (Array.isArray(value)) {
    const uniq = [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))];
    return uniq.length === 1 ? normalizeSessionId(uniq[0]) : null;
  }
  if (value == null || typeof value === 'object') return null;
  const hit = extractClaudeSessionId(value);
  if (hit) return hit;
  const raw = String(value).trim();
  return raw && raw !== 'null' && raw !== 'undefined' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/.test(raw) ? raw : null;
}

function resolveRequestSessionId(body, opts, req) {
  for (const k of ['x-openbridge-session-id', 'x-claude-session-id', 'x-session-id']) {
    const val = req?.headers?.[k];
    if (val === undefined || val === null) continue;
    // An explicit header is authoritative: if it is empty, skip it; if it is
    // malformed or conflicts with another value, return null (ephemeral) and
    // never fall through to body metadata/pins from a different identifier.
    if (typeof val === 'string' && !val.trim()) continue;
    if (Array.isArray(val) && !val.some((v) => String(v ?? '').trim())) continue;
    return normalizeSessionId(val);
  }
  const meta = body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : null;
  return (
    normalizeSessionId(meta?.session_id ?? meta?.sessionId ?? body?.session_id ?? body?.sessionId) ||
    extractClaudeSessionId(meta?.user_id ?? body?.user_id) ||
    normalizeSessionId(opts?.resumeSessionId ?? opts?.sessionId)
  );
}

// Only the error code is logged: state errors can carry file paths.
function describeStateError(err) {
  return err?.code || err?.name || 'error';
}

async function lookupSessionModelRef(sessionId, opts, { withMeta = false, log = () => {} } = {}) {
  if (!sessionId) return null;
  const lookup = typeof opts.readSessionModel === 'function' ? opts.readSessionModel : (sid) => readSessionModelAsync(sid, { env: opts.stateEnv || process.env });
  try {
    const hit = await lookup(sessionId);
    const model = !hit ? null : typeof hit === 'string' ? normalizeServedModel(hit) : hit.model ? normalizeServedModel(hit.model) : (hit.provider && hit.modelId ? normalizeServedModel(null, hit.provider, hit.modelId) : null);
    return !model ? null : withMeta ? { model, revision: Number.isInteger(hit?.revision) ? hit.revision : 0 } : model;
  } catch (err) {
    log(`[openbridge] session pin lookup failed (${describeStateError(err)}); continuing without a stored pin`);
    return null;
  }
}

async function saveSessionModelSelection(opts, payload, log = () => {}) {
  try {
    if (typeof opts.rememberSessionModel === 'function') return await opts.rememberSessionModel(payload);
    if (typeof opts.rememberModel === 'function') return await opts.rememberModel(payload);
    return await rememberSessionModelAsync({ ...payload, env: opts.stateEnv || process.env });
  } catch (err) {
    log(`[openbridge] session pin save failed (${describeStateError(err)})`);
    return false; // remembering is best effort
  }
}

async function handleMessages(req, res, opts, log) {
  const {
    providers,
    defaultRoute,
    haikuRoute,
    catalog,
    warnAuthOnce = () => {},
    invalidProviders = new Set(),
  } = opts;
  let raw;
  try {
    raw = await readBody(req, opts);
  } catch (err) {
    if (err.statusCode === 413 || err.statusCode === 408) {
      sendBodyLimitError(req, res, err);
      return;
    }
    throw err;
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    sendAnthropicError(res, 400, 'invalid_request_error', 'OpenBridge: request body is not valid JSON');
    return;
  }
  try {
    validateMessagesBody(body);
    validateInlineImages(body, opts);
    validateMaxTokens(body);
  } catch (err) {
    sendAnthropicError(res, err.statusCode || 400, 'invalid_request_error', err.message);
    return;
  }

  // Downstream disconnect scope: the request body is fully read at this point,
  // so any later client disappearance can safely cancel upstream work. `req`
  // 'close' is deliberately ignored (it fires when the body finishes, not when
  // the client leaves); downstreamAbort watches `res` close before the
  // response finished plus `req` 'aborted', and cleans itself up on close.
  const downstream = downstreamAbort(req, res);
  const downstreamSignal = downstream.signal;

  const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
  const requestedModel = rawModel || servedModelId(defaultRoute.provider, defaultRoute.modelId);
  const sessionId = resolveRequestSessionId(body, opts, req);
  const storedPin = await lookupSessionModelRef(sessionId, opts, { withMeta: true, log });
  const storedSessionModel = storedPin ? storedPin.model : null;
  const expectedRevision = storedPin ? storedPin.revision : 0;
  const parseOpts = { providers, defaultRoute, haikuRoute, aliasMap: catalog.aliasMap, customAliases: opts.customAliases };
  const rawNoSuffix = rawModel.split('[')[0];
  const looksServed = rawNoSuffix.startsWith(`${MODEL_ID_PREFIX}/`);
  const bareRaw = normalizeModelId(rawNoSuffix);
  const bareSlash = bareRaw.indexOf('/');
  const rawProvider = bareSlash > 0 ? bareRaw.slice(0, bareSlash) : null;
  const rawModelPart = bareSlash > 0 ? bareRaw.slice(bareSlash + 1) : null;
  const isKnownProviderModel = Boolean(
    rawProvider &&
      rawModelPart &&
      (typeof providers.has === 'function' ? providers.has(rawProvider) : Boolean(providers[rawProvider])),
  );
  const customAliasHit = lookupCustomAlias(rawNoSuffix, opts.customAliases);
  const isCustomModelAlias = Boolean(customAliasHit && !BACKGROUND_ALIAS_KEYS.has(rawNoSuffix.toLowerCase()));
  const explicitPick = looksServed || isKnownProviderModel || isCustomModelAlias;
  const explicitRawProviderModel = isKnownProviderModel && !looksServed && !isCustomModelAlias;

  const servedDefault = servedModelId(defaultRoute.provider, defaultRoute.modelId);
  const servedHaiku = servedModelId(haikuRoute.provider, haikuRoute.modelId);
  const isConversationTurn = Array.isArray(body.tools) && body.tools.length > 0;
  const parsedRequested = rawModel ? parseModelRef(requestedModel, parseOpts) : defaultRoute;
  const canonicalRequested = servedModelId(parsedRequested.provider, parsedRequested.modelId);
  const requestedAlias =
    !looksServed &&
    !isKnownProviderModel &&
    !isCustomModelAlias &&
    isAliasRequest(requestedModel, rawModel, canonicalRequested, defaultRoute, haikuRoute, opts.customAliases);
  const requestedBackgroundDefault =
    !parsedRequested.variant && !isConversationTurn &&
    (canonicalRequested === servedHaiku || canonicalRequested === servedDefault || requestedAlias);
  const bareResumeDefault =
    Boolean(!parsedRequested.variant && opts.resumeMode && !opts.resumeSessionId && !opts.lockModel) &&
    (canonicalRequested === servedDefault || canonicalRequested === servedHaiku);

  // Session restore: a pinned/resumed session's own /model pick wins for
  // generic aliases, bare-resume defaults, and tool-less background helper
  // calls. A pin whose provider already rejected credentials is ignored (and
  // healed after failover) instead of replaying the 401 forever.
  const storedRoute = storedSessionModel ? parseModelRef(storedSessionModel, parseOpts) : null;
  const storedUsable = Boolean(
    storedRoute && providers.has(storedRoute.provider) && !isInvalidRoute(invalidProviders, storedRoute, null, { providers }),
  );
  const preferredRoute = storedUsable && !opts.lockModel ? storedRoute : null;
  let route;
  let sessionEnforced = false;
  if (
    storedSessionModel &&
    storedUsable &&
    !opts.lockModel &&
    (!rawModel || !explicitPick || (!explicitRawProviderModel && (requestedBackgroundDefault || bareResumeDefault)))
  ) {
    route = storedRoute;
    sessionEnforced = true;
    log(`[openbridge] session ${sessionId}: restored model ${servedModelId(route.provider, route.modelId)}`);
  } else {
    route = parsedRequested;
  }

  // Background/alias (ANTHROPIC_DEFAULT_*) traffic follows the session's
  // active model instead of a launch-time (possibly expired) haiku provider.
  const alias = !explicitPick && requestedAlias;
  if (alias) {
    route = resolveSafeBackgroundRoute({
      defaultRoute,
      haikuRoute,
      requestedRoute: route,
      providers,
      invalidProviders,
      alias,
      preferredRoute,
    });
  }

  if (!providers.has(route.provider)) {
    sendAnthropicError(res, 400, 'invalid_request_error', `OpenBridge: unknown provider "${route.provider}" in model "${requestedModel}"`);
    return;
  }

  const contextTabToken = req.openbridgeTabToken || (sessionId ? `session:${sessionId}` : null);
  if (route.variant) {
    const variants = catalog.variantsByModel.get(servedModelId(route.provider, route.modelId)) || [];
    if (!usesServeLane(providers.get(route.provider), route.provider) || !variants.includes(route.variant)) {
      const allowed = variants.length ? variants.join(', ') : 'none advertised';
      sendAnthropicError(res, 400, 'invalid_request_error', `OpenBridge: unsupported variant "${route.variant}" for ${route.provider}/${route.modelId}. Available variants: ${allowed}`);
      return;
    }
  }
  const contextLaunch = contextTabToken && opts.contextTab && opts.contextTab.tabToken === contextTabToken ? opts.contextTab : {};
  const contextModel = await resolveContextForModel(opts, route.provider, route.modelId, { allowRefresh: true });
  const contextEnv = opts.contextEnv || process.env;
  if (opts.contextGuard !== false && isContextGuardEnabled(contextEnv) && contextModel.contextLimit !== null) {
    const estimated = estimateTokens(body);
    const reserve = Number.isFinite(Number(opts.contextReserveTokens))
      ? Math.max(0, Math.floor(Number(opts.contextReserveTokens)))
      : resolveContextReserve(contextModel.contextLimit, contextEnv);
    const budget = Math.max(0, contextModel.contextLimit - reserve);
    if (estimated > budget) {
      log(`[openbridge] context overflow: tab=${contextLaunch.tabId || contextTabToken || 'root'} model=${contextModel.provider}/${contextModel.modelId} estimated=${estimated} budget=${budget} limit=${contextModel.contextLimit} reserve=${reserve} source=${contextModel.limitSource} launch=${contextLaunch.launchWindowTokens ?? 'unknown'}`);
      sendAnthropicError(res, 400, 'invalid_request_error', `prompt is too long: ${estimated} tokens > ${budget} maximum`, { 'x-should-retry': 'false' });
      return;
    }
  }

  // Per-session /model persistence: remember the model selected inside this
  // Claude Code session without touching the default for future fresh
  // sessions. Background calls (no tools) never overwrite a session pick.
  const canonicalModel = servedModelId(route.provider, route.modelId);
  const switchedAway = canonicalModel !== servedDefault && canonicalModel !== servedHaiku;
  const targetsBackgroundRoute =
    canonicalModel === servedHaiku ||
    (route.provider === haikuRoute.provider && route.modelId === haikuRoute.modelId);
  const explicitModelRef = explicitPick || switchedAway;
  const storedCanonical = storedSessionModel ? normalizeServedModel(storedSessionModel) : null;
  // A raw provider/model request that bypasses a usable stored pin is a one-off
  // request for this turn; it must not replace the session's saved pick, which
  // generic aliases and background calls keep restoring.
  const oneOffPinBypass = Boolean(storedUsable && explicitRawProviderModel);
  let pendingSessionSelection = null;
  if (sessionId && !sessionEnforced && explicitModelRef && !oneOffPinBypass) {
    const backgroundNoise =
      !isConversationTurn &&
      (targetsBackgroundRoute ||
        (canonicalModel === servedDefault && storedCanonical && storedCanonical !== canonicalModel));
    const unswitchedDefault = !storedCanonical && canonicalModel === servedDefault;
    if (!backgroundNoise && !unswitchedDefault && canonicalModel !== storedCanonical) {
      pendingSessionSelection = { expectedRevision, expectedModel: storedSessionModel };
    }
  }
  const saveGlobalDefault = Boolean(
    pendingSessionSelection && !opts.lockModel && isConversationTurn &&
    rawModel && explicitPick,
  );
  const isBackground =
    !isConversationTurn &&
    (targetsBackgroundRoute ||
      alias ||
      (sessionEnforced && requestedBackgroundDefault));

  // Backpressure-aware Anthropic SSE writer shared by every route attempt.
  let drainPromise = null;
  const writeEvent = (name, data) => {
    if (res.destroyed || res.writableEnded || downstreamSignal.aborted) return true;
    const ok = res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    if (ok === false && !drainPromise) {
      drainPromise = waitForDrain(res, downstreamSignal).then(() => {
        drainPromise = null;
      });
    }
    return ok;
  };
  writeEvent.drain = (signal = null) => {
    if (!drainPromise) return Promise.resolve();
    const abortSignal = signal && signal !== downstreamSignal && typeof signal.addEventListener === 'function' ? signal : null;
    if (!abortSignal) return drainPromise;
    if (abortSignal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        abortSignal.removeEventListener('abort', done);
        resolve();
      };
      abortSignal.addEventListener('abort', done, { once: true });
      drainPromise.then(done, done);
    });
  };

  // Route attempts with credential failover: a 401/403 marks the provider
  // invalid for this process and the request is retried on the session's
  // active model, the default route, or a free model via `opencode serve` instead
  // of surfacing the error to Claude Code.
  const tried = new Set();
  let current = route;
  let lastOutcome = null;
  let failedOver = false;
  let failoverReason = null;
  let successfulRoutePersisted = false;
  let routePersistAttempted = false;
  const persistSuccessfulRoute = async () => {
    const failedStoredPin = Boolean(
      failedOver &&
      storedRoute &&
      route.provider === storedRoute.provider &&
      route.modelId === storedRoute.modelId,
    );
    const heal =
      !oneOffPinBypass &&
      !opts.lockModel &&
      ((failedOver && !isBackground) ||
        failedStoredPin ||
        Boolean(storedSessionModel && !storedUsable));
    const selection = pendingSessionSelection && !opts.lockModel;
    if (successfulRoutePersisted || routePersistAttempted || !sessionId || (!heal && !selection)) return;
    // beforeResponse and the post-outcome call both target the same turn;
    // run the explicit two-attempt policy once per turn.
    routePersistAttempted = true;
    // Only a confirmed save counts as persisted; one retry covers a transient
    // write failure within this turn. A revision/model conflict also returns
    // false and simply leaves the newer stored pin untouched.
    const payload = {
      sessionId,
      provider: current.provider,
      modelId: current.modelId,
      model: servedModelId(current.provider, current.modelId),
      expectedRevision: selection ? pendingSessionSelection.expectedRevision : expectedRevision,
      expectedModel: selection ? pendingSessionSelection.expectedModel : storedSessionModel,
    };
    for (let attempt = 1; attempt <= 2 && !successfulRoutePersisted; attempt++) {
      // A short pause gives a briefly held state lock time to clear before the retry.
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, SESSION_PIN_RETRY_DELAY_MS));
      const saved = await saveSessionModelSelection(opts, payload, log);
      if (saved === true) {
        successfulRoutePersisted = true;
      } else if (attempt === 2) {
        log(`[openbridge] session pin for ${servedModelId(current.provider, current.modelId)} was not saved after 2 attempts`);
      }
    }
    if (saveGlobalDefault) {
      try {
        await rememberModelSelectionAsync({ provider: current.provider, modelId: current.modelId, env: opts.stateEnv || process.env });
      } catch {
        /* remembering the default is best effort */
      }
    }
  };
  const failures = [];
  const retryDeadlineMs = opts.retryDeadlineMs || opts.upstreamTimeoutMs || 900000;
  const attemptDeadlineAt = Date.now() + retryDeadlineMs;
  for (let attempt = 0; attempt < (opts.maxAttempts || 4); attempt += 1) {
    if (downstreamSignal.aborted) return;
    if (attempt > 0 && Date.now() >= attemptDeadlineAt) break;
    const provider = providers.get(current.provider);
    if (!provider) break;
    const key = `${current.provider}/${current.modelId}`;
    if (tried.has(key)) break;
    tried.add(key);

    log(`[openbridge] route: ${current.provider} -> ${current.modelId}`);

    const attemptStart = Date.now();
    const remainingMs = attemptDeadlineAt - attemptStart;
    if (remainingMs <= 0) break;
    const attemptOpts = {
      ...opts,
      upstreamTimeoutMs: Math.max(1, Math.min(opts.upstreamTimeoutMs || 900000, remainingMs)),
    };
    const attemptTrace = req.openbridgeTrace?.attempt(current);
    let outcome;
    if (
      typeof provider.invoke === 'function' ||
      provider.compat === 'openai-responses' ||
      provider.compat === 'gemini'
    ) {
      const attemptTimeout = upstreamTimeout(attemptOpts, downstreamSignal);
      let uRes;
      try {
        uRes = await dispatchUniversalRequest({
          clientProtocol: 'anthropic',
          body,
          modelHint: requestedModel,
          servedModel: servedModelId(current.provider, current.modelId),
          streamHint: Boolean(body.stream),
          route: current,
          provider,
          fetchImpl: opts.fetchImpl,
          stateStore: opts.responsesStateStore,
          effortOverride: opts.effort,
          res,
          signal: downstreamSignal,
          attemptTimeout,
          deferError: true,
          log,
          onRetry: attemptTrace?.retry,
          sessionId,
          clientCwd: opts.clientCwd || process.cwd(),
        });
      } finally {
        attemptTimeout.settled();
      }
      const uQuota = uRes.quotaRefusal === true || isHardFreeQuotaFailure({ type: uRes.type, message: uRes.message });
      const uAuth = uRes.authFailure === true || (uRes.authFailure === undefined && (uRes.status === 401 || uRes.status === 403) && !uQuota);
      const uRetryAfterMs = parseRetryAfterMs(uRes.retryAfter);
      // Hard quota refusals surface as terminal 429s on every lane (#9 review):
      // never credential failures, never SDK-retryable, Retry-After forwarded.
      const uHeaders = uQuota && uRetryAfterMs > 0 ? { 'retry-after': String(Math.max(1, Math.ceil(uRetryAfterMs / 1000))) } : undefined;
      outcome = uRes.aborted
        ? { downstreamAborted: true }
        : uRes.ok
          ? {
              ok: true,
              usage: {
                input_tokens: uRes.usage?.inputTokens || 0,
                output_tokens: uRes.usage?.outputTokens || 0,
                cache_read_input_tokens: uRes.usage?.cacheReadTokens || 0,
                cache_creation_input_tokens: uRes.usage?.cacheWriteTokens || 0,
              },
            }
          : {
              ok: false,
              status: uQuota ? 429 : uRes.status || 502,
              type: uQuota ? 'rate_limit_error' : uRes.type || statusToErrorType(uRes.status || 502),
              message: uRes.message,
              authFailure: uAuth,
              quotaRefusal: uQuota,
              retryable: uQuota ? false : uRes.retryable,
              transport: uRes.transport === true,
              networkFailure: uRes.networkFailure === true,
              timeout: uRes.timeout === true,
              retryAfterMs: uRetryAfterMs,
              headers: uHeaders,
              committed: res.headersSent,
              headersSent: res.headersSent,
            };
    } else {
      outcome = await attemptRoute({
        res,
        body,
        req,
        route: current,
        provider,
        opts: attemptOpts,
        log,
        requestedModel,
        requestedRoute: parsedRequested,
        writeEvent,
        isBackground,
        sessionId,
        beforeResponse: persistSuccessfulRoute,
        downstreamSignal,
        onRetry: attemptTrace?.retry,
      });
    }
    attemptTrace?.done(outcome);
    // The client is gone: never fail over, retry, or record a provider
    // failure for a disconnect that was not the upstream's fault.
    if (outcome?.downstreamAborted) return;
    try {
      opts.recordStat?.({ provider: current.provider, modelId: current.modelId, ok: Boolean(outcome?.ok), status: outcome?.ok ? 200 : (outcome?.status || 502), latencyMs: Date.now() - attemptStart, free: routeIsFreeOpencode(current.provider, current.modelId, provider), inputTokens: outcome?.usage?.input_tokens || 0, outputTokens: outcome?.usage?.output_tokens || 0, cacheReadTokens: outcome?.usage?.cache_read_input_tokens || 0, cacheWriteTokens: outcome?.usage?.cache_creation_input_tokens || 0, estimatedInput: Boolean(outcome?.estimatedInput), estimatedOutput: Boolean(outcome?.estimatedOutput), authFailure: Boolean(outcome?.authFailure), failover: attempt > 0, failoverReason: attempt > 0 ? failoverReason : null });
    } catch { /* stats must never break request handling */ }
    if (outcome?.ok) clearInvalidRoute(invalidProviders, current.provider, current.modelId, { providerObj: provider });
    // A native stream can report real usage before failing. Keep that
    // context visible without treating the route as successful.
    if (outcome?.ok || (res.headersSent && outcome?.usage)) {
      try {
        const modelInfo = await resolveContextForModel(opts, current.provider, current.modelId);
        opts.contextTracker?.updateAfterResponse(contextTabToken, {
          model: { ...modelInfo, variant: outcome.variant },
          usage: outcome.usage,
          fallbackInputTokens: estimateTokens(body),
          estimatedInput: Boolean(outcome.estimatedInput),
          estimatedOutput: Boolean(outcome.estimatedOutput),
          messageCount: Array.isArray(body.messages) ? body.messages.length : null,
          isConversationTurn,
          sessionId,
          launch: contextLaunch,
        });
      } catch {
        /* context tracking must never fail a request */
      }
    }
    if (outcome?.ok) {
      // Heal a stale per-session pin (e.g. an old opencode-go haiku entry)
      // only after the failover route actually served the answer.
      await persistSuccessfulRoute();
      return;
    }
    if (res.headersSent) {
      lastOutcome = outcome || { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: no upstream response' };
      break;
    }

    lastOutcome = outcome || { ok: false, status: 502, type: 'api_error', message: 'OpenBridge: no upstream response' };
    failures.push({ route: { provider: current.provider, modelId: current.modelId }, outcome: lastOutcome });
    const rejected = lastOutcome.authFailure === true;
    const modelMissing = !rejected && (
      lastOutcome.status === 404 ||
      /model[_\s-]?not[_\s-]?found|unknown model|does not exist/i.test(`${lastOutcome.type || ''} ${lastOutcome.message || ''}`)
    );
    const retryable = isRetryableFailure(lastOutcome);
    if (!rejected && !modelMissing && !retryable) break;

    if (rejected) {
      const ttlMs = resolveAuthInvalidationTtlMs(opts.authInvalidationTtlMs);
      markInvalidRoute(invalidProviders, current.provider, current.modelId, {
        providerObj: provider,
        modelScoped: isModelSpecificAuthError(lastOutcome),
        ttlMs,
      });
      warnAuthOnce(current.provider);
    }
    const next = await selectFailoverRoute({
      requestedRoute: current,
      defaultRoute,
      haikuRoute,
      providers,
      invalidProviders,
      catalog,
      sessionId,
      opts,
      log,
      tried,
    });
    if (!next) break;
    if (retryable) {
      // Bounded backoff before the next candidate: exponential with jitter,
      // honoring Retry-After, capped by retryMaxMs and by the time remaining
      // in the overall retry deadline (#9). Same-route retry stays with the
      // inner lane retries — this loop only fails over between routes.
      const remainingMs = attemptDeadlineAt - Date.now();
      if (remainingMs <= 0) break;
      const legacyCap = Number.isFinite(Number(opts.gatewayRetryDelayMs)) && opts.gatewayRetryDelayMs != null
        ? Math.max(0, Number(opts.gatewayRetryDelayMs))
        : null;
      const maxMs = legacyCap ?? (opts.retryMaxMs ?? 5000);
      const delayMs = Math.min(
        computeRetryDelayMs({
          attempt,
          baseMs: opts.retryBaseMs ?? 250,
          maxMs: opts.retryMaxMs ?? 5000,
          retryAfterMs: lastOutcome.retryAfterMs ?? null,
          random: typeof opts.retryRandom === 'function' ? opts.retryRandom : Math.random,
        }),
        maxMs,
        remainingMs,
      );
      if (delayMs > 0 && !downstreamSignal.aborted) {
        await new Promise((resolve) => {
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => {
            downstreamSignal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          downstreamSignal.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (downstreamSignal.aborted) return;
      if (Date.now() >= attemptDeadlineAt) break;
    }
    failoverReason = `${current.provider}:${lastOutcome.status || (modelMissing ? 404 : 401)}`;
    req.openbridgeTrace?.failover(current, next, modelMissing ? 'model_missing' : rejected ? 'credentials_rejected' : 'retryable_failure');
    failedOver = true;
    current = next;
  }

  if (downstreamSignal.aborted) return;
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const finalStatus = lastOutcome?.status || 502;
  const freeTraffic =
    routeIsFreeOpencode(current.provider, current.modelId, providers.get(current.provider)) ||
    routeIsFreeOpencode(route.provider, route.modelId, providers.get(route.provider));
  if ((isBackground || freeTraffic) && lastOutcome && lastOutcome.authFailure === true) {
    // Never surface a raw 401 for free/background traffic. Classify strictly by
    // authFailure so quota/refusal responses are not rewritten to 502.
    sendAnthropicError(
      res,
      502,
      'api_error',
      withFreeTierHint(`OpenBridge: no working provider for this request (${lastOutcome.message || 'credentials rejected'}).`, ''),
    );
    return;
  }
  const finalOutcome = withAggregateFailure(lastOutcome, failures);
  const finalHeaders = { ...(finalOutcome?.headers || {}) };
  if (finalOutcome?.retryable === false && !Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'x-should-retry')) {
    finalHeaders['x-should-retry'] = 'false';
  }
  sendAnthropicError(
    res,
    finalStatus,
    finalOutcome?.type || statusToErrorType(finalStatus),
    finalOutcome?.message || 'OpenBridge: upstream request failed',
    Object.keys(finalHeaders).length ? finalHeaders : null,
  );
}

function shutdown(server, sockets) {
  return new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
    const t = setTimeout(resolve, 1500);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Start the ephemeral translation proxy on 127.0.0.1:0.
 *
 * opts: { baseUrl, token, model, haikuModel, chatPath='/chat/completions',
 *         allowNativeAnthropic=false, fetchImpl=fetch, logger=null,
 *         models=[...catalog for /v1/models discovery], warn=null, authScheme,
 *         onRequestTrace=null (called with one sanitized entry per request) }
 * Resolves to { server, port, setQuiet, close }.
 */
export function startProxy(opts) {
  const {
    baseUrl,
    token,
    model,
    haikuModel,
    allowNativeAnthropic = false,
    fetchImpl = fetch,
    logger = null,
    warn = null,
    onRequestTrace = null,
    authScheme = 'bearer',
    providerLabel = 'upstream',
  } = opts || {};
  // Everything the proxy says goes through these two, so quiet mode and
  // redaction (messages quote upstream errors, URLs and serve stderr) live here.
  const quietState = { on: false };
  const say = (sink) => (message) => {
    if (sink && !quietState.on) sink(redactSecrets(message));
  };
  const log = say(logger);
  const writeWarn = say(warn);

  // Provider registry: either an explicit Map/array of provider connections or
  // the legacy single-upstream opts (baseUrl/token/model).
  const providers = new Map();
  let catalogModels = Array.isArray(opts?.models) ? opts.models : [];
  if (opts?.providers) {
    const entries = typeof opts.providers.entries === 'function' && !Array.isArray(opts.providers)
      ? [...opts.providers.entries()]
      : (Array.isArray(opts.providers) ? opts.providers : Object.entries(opts.providers));
    for (const [id, cfg] of entries) {
      if (!id || !cfg) continue;
      const freeModels = cfg.freeModels instanceof Set ? new Set(cfg.freeModels) : new Set();
      // Populate from the synced catalog (single source of truth for free flags).
      for (const m of catalogModels) {
        if (!m || m.provider !== id || m.free !== true) continue;
        const modelId = m.modelId || (typeof m.id === 'string' ? m.id.split('/').slice(1).join('/') : null) || m.id;
        if (modelId) freeModels.add(modelId);
      }
      // Also honor already-normalized live/model metadata when present.
      const liveModels = Array.isArray(cfg.liveModels) ? cfg.liveModels : [];
      for (const m of liveModels) {
        const modelId = m?.modelId || m?.id;
        if (modelId && m?.free === true) freeModels.add(modelId);
      }
      const modelMeta = cfg.modelMeta && typeof cfg.modelMeta === 'object' ? cfg.modelMeta : null;
      if (modelMeta) {
        for (const [modelId, meta] of Object.entries(modelMeta)) {
          if (meta?.free === true && modelId) freeModels.add(modelId);
        }
      }
      providers.set(id, {
        baseUrl: String(cfg.baseUrl || '').replace(/\/+$/, ''),
        token: cfg.token || '',
        authScheme: cfg.authScheme || 'bearer',
        compat: cfg.compat || (cfg.nativeAnthropic ? 'anthropic' : 'openai'),
        nativeAnthropic: cfg.nativeAnthropic === true || cfg.compat === 'anthropic',
        label: cfg.label || id,
        integrationID: cfg.integrationID || null,
        viaServe: cfg.viaServe === true,
        live: cfg.live === true,
        sanitizeThink: cfg.sanitizeThink === true,
        protocol: cfg.protocol || null,
        package: cfg.package || null,
        headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : {},
        liveModels,
        modelMeta,
        freeModels: freeModels.size ? freeModels : undefined,
        ...(typeof cfg.invoke === 'function' ? { invoke: cfg.invoke } : {}),
      });
    }
  }
  // Backward compatible single-provider mode (and the last-resort fallback).
  const legacyId = 'default';
  if (!providers.size && baseUrl && token) {
    const freeModels = new Set();
    for (const m of catalogModels) {
      if (!m || m.free !== true) continue;
      const modelId = m.modelId || (typeof m.id === 'string' ? m.id.split('/').slice(1).join('/') : null) || m.id;
      if (modelId) freeModels.add(modelId);
    }
    providers.set(legacyId, {
      baseUrl: String(baseUrl).replace(/\/+$/, ''),
      token,
      authScheme,
      compat: allowNativeAnthropic ? 'anthropic' : 'openai',
      nativeAnthropic: allowNativeAnthropic,
      sanitizeThink: opts?.sanitizeThink === true,
      label: providerLabel,
      freeModels: freeModels.size ? freeModels : undefined,
    });
  }

  const defaultRoute = opts?.defaultRoute && opts.defaultRoute.provider && opts.defaultRoute.modelId
    ? { provider: opts.defaultRoute.provider, modelId: opts.defaultRoute.modelId, variant: opts.defaultRoute.variant }
    : { provider: legacyId, modelId: model };
  const haikuRoute = opts?.haikuRoute && opts.haikuRoute.provider && opts.haikuRoute.modelId
    ? { provider: opts.haikuRoute.provider, modelId: opts.haikuRoute.modelId, variant: opts.haikuRoute.variant }
    : { provider: defaultRoute.provider, modelId: haikuModel || defaultRoute.modelId };
  if (!providers.has(defaultRoute.provider) && providers.size === 1) {
    // Legacy callers pass model= without a provider; adopt the only provider.
    const [onlyId, onlyCfg] = [...providers.entries()][0];
    defaultRoute.provider = onlyId;
    haikuRoute.provider = onlyId;
    void onlyCfg;
  }
  if (!providers.has(defaultRoute.provider)) {
    throw new Error(`OpenBridge: default provider "${defaultRoute.provider}" is not in the provider registry`);
  }

  // One clear stderr hint per provider on 401/403 — never spammy, and never
  // while Claude Code's TUI owns the terminal (setQuiet(true) at spawn time):
  // a background auth failure must fail over silently instead of corrupting
  // the input bar.
  const warnedProviders = new Set();
  const warnAuthOnce = (pid) => {
    if (quietState.on) return;
    const id = pid || defaultRoute.provider;
    if (warnedProviders.has(id)) return;
    warnedProviders.add(id);
    const label = providers.get(id)?.label || id;
    writeWarn(
      `[openbridge] ${label} rejected the credentials (401/403). Run \`opencode auth login\` to refresh them, ` +
        `or switch connections with \`openbridge --provider <name> claude\` (see \`openbridge --list\`).`,
    );
  };
  let warnedAutoMode = false;
  const warnAutoModeOnce = ({ providerId, modelId, lane }) => {
    if (quietState.on || warnedAutoMode) return;
    warnedAutoMode = true;
    const target = servedModelId(providerId, modelId);
    const msg =
      `[openbridge] Auto Mode server-side safety check cannot run on ${target} (${lane} drops \`safeguards\` and \`anthropic-beta\`). ` +
      'Use `shift+tab` (accept edits) / `--permission-mode acceptEdits`, or switch to a Claude model on a native Anthropic provider. ' +
      'Non-Claude launches default to acceptEdits; mid-session /model switches to non-native routes cannot use Auto Mode.';
    log(msg);
    writeWarn(msg);
  };

  const loggedServeEffort = new Set();
  const warnedServeEffort = new Set();
  const warnServeEffortOnce = ({ provider, modelId }, isBackground) => {
    if (quietState.on) return;
    const key = JSON.stringify([provider, modelId]);
    const msg = `[openbridge] opencode serve could not apply all requested reasoning settings for ${servedModelId(provider, modelId)}. ` +
      'Check output_config.effort and thinking against the available model variants.';
    if (!loggedServeEffort.has(key)) {
      loggedServeEffort.add(key);
      log(msg);
    }
    if (!isBackground && !warnedServeEffort.has(key)) {
      warnedServeEffort.add(key);
      writeWarn(msg);
    }
  };

  // Routes whose credentials were rejected recently (keyed by provider+model
  // with a TTL) so a transient or model-specific 401/403 does not permanently
  // disable a healthy provider for the lifetime of the proxy.
  const invalidProviders = new Map();
  const authInvalidationTtlMs = resolveAuthInvalidationTtlMs(opts?.authInvalidationTtlMs);

  // Legacy single-provider callers pass bare model ids; tag them with the
  // synthesized provider so discovery ids and routing agree.
  if (!opts?.providers && !opts?.defaultRoute && Array.isArray(catalogModels)) {
    catalogModels = catalogModels.map((m) => ({
      ...m,
      provider: legacyId,
      modelId: m.modelId || m.id,
      id: `${legacyId}/${m.modelId || m.id}`,
    }));
  }
  const favorites = opts?.favorites ?? readFavorites({ env: opts?.stateEnv || process.env });
  const catalog = buildModelCatalog(catalogModels, { defaultRoute, favorites, warn: writeWarn, providers });
  const contextTracker = opts?.contextTracker || createContextTracker({
    ...(Number.isFinite(Number(opts?.contextTtlMs)) ? { ttlMs: Math.max(1000, Math.floor(Number(opts.contextTtlMs))) } : {}),
    ...(Number.isFinite(Number(opts?.contextMaxTabs)) ? { maxTabs: Math.max(1, Math.floor(Number(opts.contextMaxTabs))) } : {}),
  });
  if (opts?.contextTab?.tabToken) contextTracker.getOrCreate(opts.contextTab.tabToken, opts.contextTab);
  const customAliases = new Map();
  for (const [k, v] of Object.entries(resolveModelAliases({ aliases: opts?.aliases, config: opts?.config, env: opts?.env || {}, models: catalog.entries, providerIds: [...providers.keys()], aliasMap: catalog.aliasMap }))) {
    customAliases.set(k, v);
    if (!customAliases.has(k.toLowerCase())) customAliases.set(k.toLowerCase(), v);
  }
  if (!(opts?.haikuRoute?.provider && opts.haikuRoute.modelId) && !haikuModel) {
    const bgAlias = customAliases.get('background') || customAliases.get('haiku');
    if (bgAlias) Object.assign(haikuRoute, bgAlias);
  }
  const forceTranslation = opts?.forceTranslation === true || process.env.OPENBRIDGE_TRANSLATION === 'always-openai';

  // Layer 2: one lazily-started local `opencode serve`, reused for the whole
  // session and torn down with the proxy.
  // `generation`/`owner` identify *which* startup attempt produced a promise:
  // an invalidation from an older request must never clear a newer one.
  const serveState = {
    server: null,
    serverGeneration: 0,
    starting: null,
    startingController: null,
    startingGeneration: 0,
    generation: 0,
    closed: false,
  };
  const injectedServe = typeof opts?.ensureServe === 'function' ? opts.ensureServe : null;
  const startServerImpl = typeof opts?.startOpencodeServerImpl === 'function' ? opts.startOpencodeServerImpl : startOpencodeServer;
  // The MCP tool bridge only applies to a proxy-owned `opencode serve` child
  // (its URL has to be in the child's config at spawn time). Injected servers
  // keep the prompt-tag tool fallback.
  const serveToolBridge =
    injectedServe || opts?.serveToolBridge === false
      ? null
      : opts?.serveToolBridge && typeof opts.serveToolBridge.ensureStarted === 'function'
        ? opts.serveToolBridge
        : createServeToolBridge({ log });
  const closeServerQuietly = (server) => {
    if (!server || typeof server.close !== 'function' || server.exited) return;
    try {
      server.close();
    } catch {
      /* best effort */
    }
  };
  const resetServe = (server = null) => {
    // A late exit from an old child must never clear a newer cached server.
    if (server && serveState.server && serveState.server !== server) return;
    const cached = serveState.server;
    const cachedGeneration = serveState.serverGeneration;
    serveState.server = null;
    serveState.serverGeneration = 0;
    // Only drop a startup promise that is no newer than the invalidated server:
    // a concurrent request may already be starting its replacement, and that
    // startup must not be clobbered (nor invalidated) by this one.
    if (serveState.starting && serveState.startingGeneration <= cachedGeneration) {
      try { serveState.startingController?.abort(); } catch { /* best effort */ }
      serveState.starting = null;
      serveState.startingController = null;
      serveState.startingGeneration = 0;
    }
    closeServerQuietly(cached);
    if (injectedServe) closeServerQuietly(server);
  };
  const ensureServe = injectedServe || (() => {
    if (serveState.closed) {
      return Promise.reject(new Error('OpenBridge: the local opencode serve bridge is already closed'));
    }
    if (serveState.server && !serveState.server.exited) return Promise.resolve(serveState.server);
    if (serveState.server && serveState.server.exited) {
      serveState.server = null;
      serveState.starting = null;
      serveState.startingController = null;
      serveState.startingGeneration = 0;
    }
    if (!serveState.starting) {
      const generation = ++serveState.generation;
      const controller = new AbortController();
      serveState.startingGeneration = generation;
      serveState.startingController = controller;
      const bridgeReady = serveToolBridge
        ? serveToolBridge.ensureStarted().catch((err) => {
            log(`[openbridge] serve tool bridge failed to start: ${err?.message || err}`);
            return '';
          })
        : Promise.resolve('');
      serveState.starting = bridgeReady
        .then((bridgeUrl) =>
          startServerImpl({ binary: opts?.opencodeBinary, signal: controller.signal, log, ...(bridgeUrl ? { bridgeUrl, bridgeToken: serveToolBridge.token } : {}) }),
        )
        .then((server) => {
          // `proxy.close()` (or a newer invalidation) landed while the child was
          // starting: never cache or leak it, close it immediately.
          if (serveState.closed || serveState.generation !== generation) {
            closeServerQuietly(server);
            throw new Error('OpenBridge: the local opencode serve bridge was closed during startup');
          }
          serveState.server = server;
          serveState.serverGeneration = generation;
          serveState.starting = null;
          serveState.startingController = null;
          if (server && typeof server.onExit === 'function') {
            server.onExit(() => {
              if (serveState.server === server) {
                serveState.server = null;
                serveState.serverGeneration = 0;
                serveState.starting = null;
                serveState.startingController = null;
                serveState.startingGeneration = 0;
              }
            });
          }
          return server;
        })
        .catch((err) => {
          if (serveState.startingGeneration === generation) {
            serveState.starting = null;
            serveState.startingController = null;
            serveState.startingGeneration = 0;
          }
          throw err;
        });
    }
    return serveState.starting;
  });
  const closeServe = async (waitMs = 500) => {
    serveState.closed = true;
    serveState.generation += 1;
    const server = serveState.server;
    const pending = serveState.starting;
    const controller = serveState.startingController;
    serveState.server = null;
    serveState.serverGeneration = 0;
    serveState.starting = null;
    serveState.startingController = null;
    serveState.startingGeneration = 0;
    closeServerQuietly(server);
    if (controller) {
      try { controller.abort(); } catch { /* best effort */ }
    }
    if (pending) {
      let timer;
      await Promise.race([
        pending.then((late) => closeServerQuietly(late), () => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
    }
    try {
      await serveToolBridge?.close?.();
    } catch {
      /* best effort */
    }
  };

  const statsEnabled = opts?.recordStats !== false && (!process.env.NODE_TEST_CONTEXT || Boolean(opts?.stateEnv) || opts?.recordStats === true);
  const pendingStats = [];
  let flushTimer = null, flushChain = Promise.resolve();
  const flushStats = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!pendingStats.length) return flushChain;
    const batch = pendingStats.splice(0);
    return (flushChain = flushChain.then(() => recordStatsAsync(batch, { env: opts?.stateEnv || process.env })).catch((e) => log(`[openbridge] stats write failed: ${e?.message || e}`)));
  };
  const recordStat = statsEnabled ? (ev) => {
    pendingStats.push({ ...ev, ts: Date.now() });
    if (pendingStats.length >= 20) flushStats();
    else if (!flushTimer) { flushTimer = setTimeout(flushStats, 200); flushTimer.unref?.(); }
  } : null;

  const responsesStateStore = opts?.responsesStateStore || createResponsesStateStore();
  const sharedOpts = {
    ...resolveRequestLimits(opts),
    providers,
    defaultRoute,
    haikuRoute,
    fetchImpl,
    responsesStateStore,
    effort: opts?.effort || null,
    warnAuthOnce,
    warnAutoModeOnce,
    warnServeEffortOnce,
    catalog,
    customAliases,
    forceTranslation,
    opencodeBinary: opts?.opencodeBinary,
    ensureServe,
    invalidateServe: resetServe,
    toolBridge: serveToolBridge,
    chatImpl: opts?.chatImpl,
    serveKeepaliveMs: opts?.serveKeepaliveMs,
    serveKeepaliveGraceMs: opts?.serveKeepaliveGraceMs,
    serveProgressGraceMs: opts?.serveProgressGraceMs,
    serveProgressUsageMs: opts?.serveProgressUsageMs,
    gatewayRetryDelayMs: opts?.gatewayRetryDelayMs,
    stateEnv: opts?.stateEnv,
    rememberModel: opts?.rememberModel,
    rememberSessionModel: opts?.rememberSessionModel,
    readSessionModel: opts?.readSessionModel,
    resumeSessionId: opts?.resumeSessionId || opts?.sessionId || null,
    resumeMode: Boolean(opts?.resumeMode),
    lockModel: Boolean(opts?.lockModel),
    authToken: typeof opts?.authToken === 'string' && opts.authToken ? opts.authToken : null,
    invalidProviders,
    authInvalidationTtlMs,
    recordStat,
    contextTracker,
    contextModels: catalogModels,
    resolveModelContextInfo: opts?.resolveModelContextInfo,
    contextTab: opts?.contextTab,
    contextGuard: opts?.contextGuard,
    contextReserveTokens: opts?.contextReserveTokens,
    contextEnv: opts?.contextEnv,
  };

  const emitTrace = async (entry) => {
    try {
      await onRequestTrace(entry);
    } catch (err) {
      log(`[openbridge] request trace failed: ${err?.message || err}`);
    }
  };
  const server = http.createServer((req, res) => {
    if (onRequestTrace) req.openbridgeTrace = startRequestTrace({ req, res, emit: emitTrace });
    handleRequest(req, res, sharedOpts, log)
      .catch((err) => {
        log(`[openbridge] request handler error: ${err.stack || err.message}`);
        sendAnthropicError(res, 500, 'api_error', `OpenBridge proxy error: ${err.message}`);
      })
      .finally(() => req.openbridgeTrace?.finish());
  });
  server.on('clientError', (err, socket) => {
    log(`[openbridge] client error: ${err.message}`);
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch { /* ignore */ }
  });

  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  let closePromise = null;

  const listenPort = Number.isInteger(Number(opts?.port)) && Number(opts.port) >= 0 && Number(opts.port) <= 65535 ? Number(opts.port) : 0;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        providers,
        contextTracker,
        /**
         * Silence `logger` and `warn`. bin/cli.js calls setQuiet(true) once an
         * interactive claude TUI owns the terminal. `onRequestTrace` still runs:
         * it is a separate opt-in and never writes to the terminal itself.
         */
        setQuiet(flag) {
          quietState.on = Boolean(flag);
        },
        close: async () => {
          if (!closePromise) {
            closePromise = (async () => {
              await flushStats();
              await closeServe();
              contextTracker.dispose();
              await shutdown(server, sockets);
            })();
          }
          return closePromise;
        },
      });
    });
  });
}


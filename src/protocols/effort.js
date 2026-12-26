// src/protocols/effort.js — reasoning effort across clients and models.
//
// Every client names effort differently and every model tops out at a different
// level. Requests carry one canonical level, and each backend gets the closest
// level it supports: never above what was asked, unless its minimum is higher.

export const EFFORT_LEVELS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/** Normalize any client's spelling to a canonical level, or null when unset. */
export function normalizeEffort(value) {
  const level = String(value ?? '').trim().toLowerCase().replace(/^thinking_level_/, '').replace(/^x-high$/, 'xhigh');
  return EFFORT_LEVELS.includes(level) ? level : null;
}

/** Older clients send a thinking-token budget instead of a level. */
export function effortFromBudget(tokens) {
  if (tokens === null || tokens === undefined) return null;
  const n = Number(tokens);
  if (!Number.isFinite(n) || n < 0) return null; // -1 means "let the model decide"
  if (n === 0) return 'none';
  if (n <= 4096) return 'low';
  if (n <= 16384) return 'medium';
  if (n <= 32768) return 'high';
  return 'xhigh';
}

/** Pick the highest supported level not above `effort`, else the lowest one. */
export function clampEffort(effort, supported) {
  const wanted = EFFORT_LEVELS.indexOf(effort);
  if (wanted < 0) return null;
  const ranks = (supported || []).map(l => EFFORT_LEVELS.indexOf(l)).filter(r => r >= 0).sort((a, b) => a - b);
  if (!ranks.length) return null;
  return EFFORT_LEVELS[ranks.filter(r => r <= wanted).at(-1) ?? ranks[0]];
}

/**
 * Whether an upstream error is about the effort we sent. OpenAI's message may
 * only quote the value: "Unsupported value: 'max' is not supported...".
 */
export function isEffortError(message, sent = '') {
  const text = String(message || '');
  return /effort|thinking.?(level|config|budget)|reasoning/i.test(text)
    || Boolean(sent && new RegExp(`['"\`]${sent}['"\`]`, 'i').test(text));
}

/**
 * Read the levels an upstream says it accepts, e.g. "(available: low, high)" or
 * "Supported values are: 'low' and 'high'". Empty means it takes none.
 */
export function parseSupportedEfforts(message) {
  const text = String(message || '');
  const at = [...text.matchAll(/available|supported (?:values|levels|efforts)|valid (?:values|levels)|one of|must be/gi)].at(-1);
  if (!at) return [];
  const words = text.slice(at.index).toLowerCase().match(/[a-z]+/g) || [];
  return EFFORT_LEVELS.filter(level => words.includes(level));
}

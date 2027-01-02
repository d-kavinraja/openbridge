// OpenBridge redaction helpers.
//
// Upstream URLs can carry credentials (userinfo, query, fragment, path) and
// upstream error text can echo keys. Everything OpenBridge logs or returns as
// an error goes through here first, so a pasted log or error is safe to share.

const MASK = '***';
const INVALID_URL = '[invalid URL]';

/** Upper bound for upstream error text that is logged or returned. */
export const MAX_ERROR_TEXT = 1000;

// Known API key and token prefixes. `*` is allowed below because some providers
// echo a partly masked key. Models are also named `xai-...` and `pplx-...`, so
// those two need a long unbroken run after the prefix.
const KEY_PREFIXES = [
  'sk-', 'csk-', 'rk-', 'glpat-', 'nvapi-', '(?:xai|pplx)-(?=[A-Za-z0-9]{20})',
  'gh[pousr]_', 'github_pat_', 'gsk_', 'hf_', 'r8_', 'aiapi_', 'mart_', 'ull_',
  'xox[abeoprs]-', 'AIza', 'AKIA', 'ASIA', 'ya29\\.',
].join('|');
const KEY_RE = new RegExp(`(?<![A-Za-z0-9])(${KEY_PREFIXES})[A-Za-z0-9_*-]{8,}`, 'g');
const JWT_RE = /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}/g;
// A digit or real length is required, so prose such as "Bearer authentication"
// or "password: required" stays readable.
const SECRET_VALUE = '(?:(?=[A-Za-z0-9._~+/*-]*\\d)[A-Za-z0-9._~+/*-]{8,}|[A-Za-z0-9._~+/*-]{16,})={0,2}';
const SCHEME_RE = new RegExp(`\\b(Bearer|Basic)(\\s+)${SECRET_VALUE}`, 'gi');
// In a header the word before the value says what it is, so length does not matter.
const AUTH_HEADER_RE = /\b(authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=*-]+/gi;
const NAMED_RE = new RegExp(
  `((?:api[-_ ]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|secret|password|authorization)["']?(?:\\s+provided)?\\s*[:=]\\s*["']?)${SECRET_VALUE}`,
  'gi',
);
// `opencode serve` prints its generated password in this form.
const SERVER_PASSWORD_RE = /\b(server password\s+)\S+/gi;
// Stops before a nested URL so that each one is redacted on its own.
const URL_RE = /\b(?:https?|wss?):\/\/(?:(?!(?:https?|wss?):\/\/)[^\s"<>`])+/gi;
// The lookbehind keeps a long run of punctuation from being rescanned.
const URL_TRAILING_RE = /(?<![)\]}.,;:!?'\\])[)\]}.,;:!?'\\]+$/;

const KEY_SEGMENT_RE = new RegExp(`^(?:${KEY_PREFIXES}|eyJ)[A-Za-z0-9_*.-]{8,}`);

function isSecretPathSegment(segment) {
  if (KEY_SEGMENT_RE.test(segment)) return true;
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(segment)) return true;
  // One long unbroken run of letters and digits. Model ids have separators.
  if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9]{20,}$/.test(segment)) return true;
  return segment.length >= 32 && /^[\w-]+$/.test(segment) && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment);
}

function redactQuery(search) {
  return search
    .slice(1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      // A bare parameter can itself be the secret.
      return eq > 0 ? `${pair.slice(0, eq)}=${MASK}` : MASK;
    })
    .join('&');
}

/**
 * Mask the credentials in one http(s)/ws(s) URL: userinfo, every query value,
 * the fragment and key-like path segments. Scheme, host, port and the rest of
 * the path stay. Anything else fails closed: it cannot be masked in part.
 */
export function redactUrl(value) {
  const text = String(value ?? '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    return INVALID_URL;
  }
  if (!/^(?:https?|wss?):$/.test(url.protocol)) return INVALID_URL;
  const segments = url.pathname.split('/');
  const path = segments.map((s) => (isSecretPathSegment(s) ? MASK : s)).join('/');
  const hasUserinfo = Boolean(url.username || url.password);
  if (!hasUserinfo && !url.search && !url.hash && path === url.pathname) return text;
  // URL adds a slash to a bare host. Leave it out so the URL reads as configured.
  const shownPath = path === '/' && !/^\w+:\/\/[^/?#]*\//.test(text) ? '' : path;
  const userinfo = hasUserinfo ? `${MASK}:${MASK}@` : '';
  const query = url.search ? `?${redactQuery(url.search)}` : '';
  return `${url.protocol}//${userinfo}${url.host}${shownPath}${query}${url.hash ? `#${MASK}` : ''}`;
}

/** Mask URLs' credentials and key-like tokens anywhere in `text`. */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(URL_RE, (match) => {
      const trailing = match.match(URL_TRAILING_RE)?.[0] || '';
      return `${redactUrl(trailing ? match.slice(0, -trailing.length) : match)}${trailing}`;
    })
    .replace(AUTH_HEADER_RE, `$1${MASK}`)
    .replace(SCHEME_RE, `$1$2${MASK}`)
    .replace(KEY_RE, `$1${MASK}`)
    .replace(JWT_RE, MASK)
    .replace(NAMED_RE, `$1${MASK}`)
    .replace(SERVER_PASSWORD_RE, `$1${MASK}`);
}

/** Redact upstream error text and bound its length. */
export function redactErrorText(text, max = MAX_ERROR_TEXT) {
  // Redact first: cutting a key in half would hide it from the patterns.
  const clean = redactSecrets(text);
  return clean.length > max ? `${clean.slice(0, max)}... [truncated]` : clean;
}

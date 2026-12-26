import { spawnSafe } from '../spawn.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serializeCanonicalPrompt } from './claude-cli.js';
import { clampEffort, parseSupportedEfforts } from '../protocols/effort.js';
import { classifyCliFailure, promptTooLong } from './subprocess.js';

const MAX_OUTPUT = 8 * 1024 * 1024;
const CODEX_MAX_CHARS = 1024 * 1024;
// AGY cuts every message at 192 KiB without an error, which would lose the
// newest turns and the tool instructions. Longer prompts go in several messages.
const AGY_PART_BYTES = 180_000;
const AGY_MAX_PARTS = 6;

// The inner CLI is only a model. If it could use its own tools it would act on
// this machine behind the outer client's back, bypassing that client's
// permission prompts. A prompt can't enforce that, so these switches do.
const CODEX_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent',
  'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use',
  'image_generation', 'view_image',
];
const AGY_SETTINGS = JSON.stringify({
  permissions: {
    allow: [],
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
  },
});

/** Build the locked-down argument list for an inner `codex` or `agy` run. */
export function buildPrintArgs(id, modelId = null, effort = null) {
  const model = modelId && modelId !== 'default' ? ['--model', modelId] : [];
  if (id === 'codex') {
    return [
      'exec', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral',
      '--sandbox', 'read-only', '--json',
      ...CODEX_DISABLED_FEATURES.flatMap(name => ['--disable', name]),
      '-c', 'web_search="disabled"',
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...model, '-',
    ];
  }
  return [
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--sandbox', '--disable-slash-commands', '--settings', AGY_SETTINGS,
    ...model,
    ...(effort ? ['--effort', effort] : []),
  ];
}

/** Split text into pieces of at most `maxBytes` UTF-8 bytes, on line breaks if possible. */
export function splitByBytes(text, maxBytes) {
  const parts = [];
  const bytes = Buffer.from(text, 'utf8');
  let start = 0;
  while (bytes.length - start > maxBytes) {
    let end = start + maxBytes;
    const newline = bytes.lastIndexOf(10, end - 1);
    if (newline > start + maxBytes / 2) end = newline + 1;
    else while ((bytes[end] & 0xc0) === 0x80) end--; // don't cut a character in half
    parts.push(bytes.toString('utf8', start, end));
    start = end;
  }
  parts.push(bytes.toString('utf8', start));
  return parts;
}

/** Build AGY's stdin: one user message, or several when the prompt is long. */
export function buildAgyInput(prompt) {
  const parts = splitByBytes(prompt, AGY_PART_BYTES);
  if (parts.length > AGY_MAX_PARTS) throw promptTooLong('agy');
  const message = content => JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n';
  if (parts.length === 1) return { stdin: message(prompt), turns: 1 };
  const stdin = parts.map((part, i) => message(i < parts.length - 1
    ? `Part ${i + 1} of ${parts.length} of one long message. Do not act on it yet. Reply with only OK.\n\n${part}`
    : `Part ${i + 1} of ${parts.length}, the last part. Join the parts in order and answer the whole message now.\n\n${part}`)).join('');
  return { stdin, turns: parts.length };
}

/** Return the end index of the JSON object starting at `start`, or -1. */
function jsonObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Split a reply into text and tool calls. Models often add a sentence before
 * the JSON or request several tools at once, so the whole reply is scanned.
 */
export function parseToolReply(text, tools = []) {
  const names = new Set(tools.map(tool => tool.name));
  const calls = [];
  let prose = '';
  let at = 0;
  const marker = /\{\s*"openbridge_tool"\s*:/g;
  for (let m; (m = marker.exec(text));) {
    const end = jsonObjectEnd(text, m.index);
    if (end < 0) break;
    let call = null;
    try { call = JSON.parse(text.slice(m.index, end)); } catch { /* not a call */ }
    const input = call?.input ?? {};
    if (!call || !names.has(call.openbridge_tool) || typeof input !== 'object' || Array.isArray(input)) continue;
    prose += text.slice(at, m.index);
    at = end;
    marker.lastIndex = end;
    calls.push({
      type: 'tool_use', name: call.openbridge_tool, input,
      id: 'call_' + randomUUID().replaceAll('-', ''),
    });
  }
  if (!calls.length) return [{ type: 'text', text }];
  prose = (prose + text.slice(at)).replace(/```(?:json)?\s*```/g, '').trim();
  return [...(prose ? [{ type: 'text', text: prose }] : []), ...calls];
}

/** Pull the answer, usage, and any failure message out of a CLI's JSONL output. */
export function parsePrintOutput(id, raw) {
  let text = '';
  let usage = null;
  let failure = '';
  let turns = 0;
  for (const line of raw.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (id === 'codex') {
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text || '';
      else if (event.type === 'turn.completed' && event.usage) {
        // Codex counts cached tokens inside input_tokens.
        const cached = event.usage.cached_input_tokens || 0;
        usage = {
          inputTokens: Math.max(0, (event.usage.input_tokens || 0) - cached),
          outputTokens: event.usage.output_tokens || 0,
          cacheReadTokens: cached,
        };
      } else if (event.type === 'turn.failed') failure = event.error?.message || 'turn failed';
      else if (event.type === 'error') failure ||= event.message || '';
    } else if (event.event === 'result' && event.result) {
      const { status, response, usage: u } = event.result;
      turns++;
      text = status === 'SUCCESS' ? response || '' : '';
      if (status !== 'SUCCESS') failure = event.result.error || response || status || 'turn failed';
      if (u) {
        usage = {
          inputTokens: u.input_tokens || 0,
          outputTokens: u.output_tokens || 0,
          cacheReadTokens: u.cache_read_tokens || 0,
        };
      }
    }
  }
  return { text, usage, failure, turns };
}

function runCli({ binary, args, stdin, cwd, env, signal, timeoutMs, id, spawnImpl }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(binary, args, { cwd, env, signal, timeout: timeoutMs, stdio: 'pipe', windowsHide: true });
    let output = '';
    let stderr = '';
    let oversized = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (oversized) return;
      output += chunk;
      if (output.length > MAX_OUTPUT) {
        oversized = true;
        child.kill();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.once('error', reject);
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') reject(err); });
    child.on('close', (code, sig) => {
      if (oversized) return reject(new Error(id + ' CLI output limit exceeded'));
      if (code !== 0) {
        const raw = parsePrintOutput(id, output).failure || stderr;
        // `raw` is only for deciding on a retry; it is never sent to the client.
        return reject(Object.assign(classifyCliFailure(id, raw, Boolean(sig)), { raw }));
      }
      resolve(output);
    });
    child.stdin.end(stdin);
  });
}

/** Use the installed client's own login. Credentials never enter an HTTP request here. */
export async function invokePrintBackend({
  request, modelId, signal, binary, id, env, timeoutMs = 600000, spawnImpl = spawnSafe,
  effortLevels = null, learned = new Map(),
}) {
  signal?.throwIfAborted();
  const tools = request.toolChoice?.type === 'none' ? [] : request.tools || [];
  const prompt = [
    serializeCanonicalPrompt(request),
    'You are the model behind another client. Your own built-in tools are disabled, so never call them. You run in an empty throwaway directory: only the transcript above describes the client\'s machine and working directory.',
    ...(tools.length ? [
      'To use one of the client tools below, reply with ONLY this JSON on one line, one line per call: {"openbridge_tool":"NAME","input":{}}. Use the exact name and follow its schema. The client runs it and sends you the result. If the results you need are already present, answer from them.',
      JSON.stringify(tools),
    ] : []),
  ].join('\n');
  if (id === 'codex' && prompt.length > CODEX_MAX_CHARS) throw promptTooLong(id);
  const { stdin, turns } = id === 'codex' ? { stdin: prompt, turns: 1 } : buildAgyInput(prompt);

  // "gemini-4-neon-high" already names its effort, and AGY refuses a second one.
  const pinned = id === 'agy' && /-(low|medium|high|xhigh|max)$/.test(modelId || '');
  const levels = learned.get(modelId) || effortLevels;
  let effort = pinned || !request.effort ? null : levels ? clampEffort(request.effort, levels) : request.effort;

  const cwd = mkdtempSync(join(tmpdir(), 'openbridge-' + id + '-'));
  try {
    const run = () => runCli({ binary, args: buildPrintArgs(id, modelId, effort), cwd, env, signal, timeoutMs, id, spawnImpl, stdin });
    let raw;
    try {
      raw = await run();
    } catch (err) {
      // AGY checks effort before doing any work and lists what the model allows.
      if (!effort || !/has no ".*" effort/i.test(err.raw || '')) throw err;
      learned.set(modelId, parseSupportedEfforts(err.raw));
      effort = clampEffort(request.effort, learned.get(modelId));
      raw = await run();
    }
    const result = parsePrintOutput(id, raw);
    const { text, usage, failure } = result;
    if (failure && !text) throw classifyCliFailure(id, failure);
    if (id === 'agy' && result.turns < turns) throw classifyCliFailure(id, 'stopped early');
    if (!text.trim()) throw new Error(id + ' CLI returned no answer');
    const content = parseToolReply(text, tools);
    return {
      model: modelId, content, usage,
      stopReason: content.some(part => part.type === 'tool_use') ? 'tool_use' : 'end_turn',
    };
  } finally {
    // The child can hold its working directory briefly on Windows.
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
  }
}

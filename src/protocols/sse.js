// src/protocols/sse.js — Tiny shared SSE parser/writer helpers for all adapters.

/**
 * Incrementally parse Server-Sent Events from a Web ReadableStream, Node
 * Readable, or raw string. Invokes `onEvent({ event, data })` for each frame,
 * including a trailing event without a blank line.
 */
export async function consumeSseStream(readable, onEvent, { signal = null } = {}) {
  let buffer = '';
  let currentEvent = '';
  let dataLines = [];

  const flushFrame = () => {
    if (!dataLines.length && !currentEvent) return;
    const data = dataLines.join('\n');
    const event = currentEvent || 'message';
    currentEvent = '';
    dataLines = [];
    if (data || event !== 'message') onEvent({ event, data });
  };

  const processText = (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        flushFrame();
      } else if (line.startsWith(':')) {
        // SSE comment / keepalive
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
  };

  if (typeof readable === 'string') {
    processText(readable);
    if (buffer.length) {
      const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      }
      buffer = '';
    }
    flushFrame();
    return;
  }

  const decoder = new TextDecoder();
  if (readable && typeof readable.getReader === 'function') {
    const reader = readable.getReader();
    const onAbort = () => { reader.cancel(signal.reason).catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) {
          onAbort();
          break;
        }
        const { value, done } = await reader.read();
        if (done) break;
        processText(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  } else if (readable && typeof readable[Symbol.asyncIterator] === 'function') {
    for await (const chunk of readable) {
      if (signal?.aborted) break;
      processText(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
    }
  }

  if (signal?.aborted) return;
  const tail = decoder.decode();
  if (tail) processText(tail);
  if (buffer.length) {
    const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
    if (line.startsWith('data:')) {
      const val = line.slice(5);
      dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
    } else if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    }
    buffer = '';
  }
  flushFrame();
}

/** Format a named SSE frame (`event: <name>\ndata: <json>\n\n`). */
export function formatNamedSse(event, data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

/** Best-effort JSON object parser that repairs common truncated/dirty payloads. */
export function safeParseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

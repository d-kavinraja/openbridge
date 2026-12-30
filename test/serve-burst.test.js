import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serveChat } from '../src/opencode.js';

async function runBurst(t, duringNarration) {
  let send;
  let polls = 0;
  const chunks = [];
  let detached = false;
  let timer;
  t.after(() => clearTimeout(timer));
  const toolBridge = {
    registerSession(id, { onToolCall }) {
      send = (key) => {
        if (!detached) onToolCall({ id: key, name: 'lookup', input: { key: 'x' } });
      };
      return () => { detached = true; };
    },
  };
  const fetchImpl = async (url, { method } = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/session' && method === 'POST') return Response.json({ data: { id: 'burst' } });
    if (path.endsWith('/permission')) return Response.json({ data: [] });
    if (path.endsWith('/message')) {
      if (++polls === 1) {
        send('a');
        // A normal poll expires before the quiet period between bridge calls.
        if (!duringNarration) timer = setTimeout(() => send('b'), 38);
      } else if (duringNarration) {
        send('b');
      }
      return Response.json({ data: [{ type: 'assistant', id: 'msg', time: { created: 1 },
        content: [{ type: 'text', text: polls === 1 ? 'Checking' : 'Checking both entries.' }] }] });
    }
    return Response.json({});
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test' }, modelId: 'mock-1',
    body: { messages: [{ role: 'user', content: 'Check twice' }], tools: [{ name: 'lookup', input_schema: { type: 'object' } }] },
    onProgress(event) {
      if (event.type === 'text') chunks.push(event.delta);
    },
    fetchImpl, toolBridge, pollMs: 10, timeoutMs: 3000,
  });
  assert.equal(detached, true);
  assert.equal(answer.text, 'Checking both entries.');
  assert.equal(chunks.join(''), answer.text);
  assert.deepEqual(answer.toolCalls.map((call) => call.id), ['a', 'b']);
}

test('a fast poll does not end a bridge burst early', (t) => runBurst(t, false));
test('calls received while reading the final narration stay in the same burst', (t) => runBurst(t, true));

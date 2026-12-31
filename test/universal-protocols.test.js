// test/universal-protocols.test.js — Canonical IR, Variation Shield, and
// protocol adapter round-trip tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicStreamEmitter } from '../src/protocols/anthropic.js';
import { createGeminiStreamEmitter, parseGeminiStreamToCanonical } from '../src/protocols/gemini.js';
import { createOpenaiChatStreamEmitter, parseOpenaiChatStreamToCanonical } from '../src/protocols/openai-chat.js';
import { createOpenaiResponsesStreamEmitter } from '../src/protocols/openai-responses.js';
import {
  anthropicResponseToCanonical,
  anthropicToCanonical,
  canonicalToAnthropicRequest,
  canonicalToAnthropicResponse,
  canonicalToGeminiRequest,
  canonicalToGeminiResponse,
  canonicalToOpenaiChatRequest,
  canonicalToOpenaiChatResponse,
  canonicalToOpenaiResponsesRequest,
  canonicalToOpenaiResponsesResponse,
  createResponsesStateStore,
  foldMidConversationSystem,
  geminiResponseToCanonical,
  geminiToCanonical,
  normalizeToolCallId,
  openaiChatResponseToCanonical,
  openaiChatToCanonical,
  openaiResponsesResponseToCanonical,
  openaiResponsesToCanonical,
  sanitizeJsonSchema,
  sanitizeToolName,
  stripUnsupportedParams,
} from '../src/protocols/index.js';

test('sanitizeJsonSchema: strips Gemini-rejected keywords and converts const/nullable', () => {
  const dirty = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'tool-schema',
    title: 'ReadFile',
    type: 'object',
    additionalProperties: false,
    $defs: { foo: { type: 'string' } },
    properties: {
      path: { type: ['string', 'null'], description: 'file path', default: 'a.txt', examples: ['b.txt'] },
      mode: { const: 'readonly' },
      fmt: { type: 'string', format: 'uri' },
      when: { type: 'string', format: 'date-time' },
      nested: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
      items: { type: 'array' },
    },
    required: ['path', 'nonexistent'],
  };

  const gem = sanitizeJsonSchema(dirty, 'gemini');
  assert.equal(gem.$schema, undefined);
  assert.equal(gem.$id, undefined);
  assert.equal(gem.title, undefined);
  assert.equal(gem.additionalProperties, undefined);
  assert.equal(gem.$defs, undefined);
  assert.equal(gem.properties.path.type, 'string');
  assert.equal(gem.properties.path.nullable, true);
  assert.equal(gem.properties.path.default, undefined);
  assert.deepEqual(gem.properties.mode.enum, ['readonly']);
  assert.equal(gem.properties.fmt.format, undefined);
  assert.equal(gem.properties.when.format, 'date-time');
  assert.equal(gem.properties.nested.type, 'string');
  assert.equal(gem.properties.nested.nullable, true);
  assert.deepEqual(gem.properties.items.items, { type: 'string' });
  assert.deepEqual(gem.required, ['path']);
});

test('normalizeToolCallId and sanitizeToolName clamp length and invalid chars', () => {
  const longId = `call:${'x'.repeat(90)}/end`;
  const normalized = normalizeToolCallId(longId, 'anthropic', 0);
  assert.ok(normalized.length <= 64);
  assert.match(normalized, /^[a-zA-Z0-9_-]+$/);
  assert.equal(normalizeToolCallId('', 'openai-chat', 7), 'call_7');

  const nameMap = new Map();
  const cleanName = sanitizeToolName('mcp.server/read file', nameMap);
  assert.match(cleanName, /^[a-zA-Z0-9_-]+$/);
  assert.equal(nameMap.get(cleanName), 'mcp.server/read file');
});

test('foldMidConversationSystem folds non-leading system turns into nearest user turn', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'leading' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    { role: 'system', content: [{ type: 'text', text: 'mid-reminder' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
    { role: 'system', content: [{ type: 'text', text: 'trailing-reminder' }] },
  ];
  const folded = foldMidConversationSystem(messages);
  assert.equal(folded[0].role, 'system');
  assert.equal(folded.filter((m) => m.role === 'system').length, 1);
  assert.ok(folded[3].content[0].text.includes('<system-reminder>'));
  assert.ok(folded[3].content[0].text.includes('mid-reminder'));
  assert.ok(folded[3].content[folded[3].content.length - 1].text.includes('trailing-reminder'));
});

test('stripUnsupportedParams removes proprietary keys per target protocol', () => {
  const payload = {
    model: 'test',
    safeguards: { enabled: true },
    cache_control: { type: 'ephemeral' },
    previous_response_id: 'resp_1',
    store: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
  };
  const openai = stripUnsupportedParams(payload, 'openai-chat');
  assert.equal(openai.safeguards, undefined);
  assert.equal(openai.cache_control, undefined);
  assert.equal(openai.previous_response_id, undefined);
  assert.equal(openai.messages[0].content[0].cache_control, undefined);

  const anth = stripUnsupportedParams(payload, 'anthropic');
  assert.equal(anth.store, undefined);
  assert.equal(anth.previous_response_id, undefined);
  assert.deepEqual(anth.safeguards, { enabled: true });
});

test('round-trip preserves system, text, tool_use, and tool_result across all 4 protocols', () => {
  const anthropicReq = {
    model: 'claude-sonnet-4',
    system: 'Be concise.',
    max_tokens: 512,
    messages: [
      { role: 'user', content: 'Check weather in NYC' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling tool.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'NYC' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"temp":72}' }],
      },
    ],
    tools: [
      {
        name: 'get_weather',
        description: 'Get weather',
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ],
  };

  const ir = anthropicToCanonical(anthropicReq);
  assert.equal(ir.system, 'Be concise.');
  assert.equal(ir.tools.length, 1);

  const asOpenai = canonicalToOpenaiChatRequest(ir);
  assert.equal(asOpenai.messages[0].role, 'system');
  assert.equal(asOpenai.tools[0].function.name, 'get_weather');
  assert.equal(openaiChatToCanonical(asOpenai).tools[0].name, 'get_weather');

  const asResp = canonicalToOpenaiResponsesRequest(ir);
  assert.equal(asResp.instructions, 'Be concise.');
  assert.equal(asResp.input.some((i) => i.type === 'function_call'), true);
  assert.equal(asResp.input.some((i) => i.type === 'function_call_output'), true);
  assert.equal(openaiResponsesToCanonical(asResp).messages.length, 4);

  const asGem = canonicalToGeminiRequest(ir);
  assert.equal(asGem.systemInstruction.parts[0].text, 'Be concise.');
  assert.equal(asGem.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.equal(geminiToCanonical(asGem).tools[0].name, 'get_weather');

  const asAnth = canonicalToAnthropicRequest(ir);
  assert.equal(asAnth.system, 'Be concise.');
  assert.equal(asAnth.tools[0].name, 'get_weather');
});

test('OpenAI Chat keeps image labels beside their images in Responses input', () => {
  const req = openaiResponsesToCanonical({
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'Before:' },
        { type: 'input_image', image_url: 'https://example.com/before.png' },
        { type: 'input_text', text: 'After:' },
        { type: 'input_image', image_url: 'data:image/png;base64,YWZ0ZXI=' },
      ],
    }],
  });
  assert.deepEqual(canonicalToOpenaiChatRequest(req).messages[0].content, [
    { type: 'text', text: 'Before:' },
    { type: 'image_url', image_url: { url: 'https://example.com/before.png' } },
    { type: 'text', text: 'After:' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,YWZ0ZXI=' } },
  ]);
});

test('OpenAI Chat preserves image order after tool results and joins text-only parts', () => {
  const req = anthropicToCanonical({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'lookup', id: 'call_1', input: {} }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'ok' },
        { type: 'image', source: { type: 'url', url: 'https://example.com/result.png' } },
        { type: 'text', text: 'Describe this image.' },
      ] },
    ],
  });
  const { messages } = canonicalToOpenaiChatRequest(req);
  assert.equal(messages[0].content, 'one\ntwo');
  assert.deepEqual(messages.slice(2), [
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    { role: 'user', content: [
      { type: 'image_url', image_url: { url: 'https://example.com/result.png' } },
      { type: 'text', text: 'Describe this image.' },
    ] },
  ]);
});

test('Gemini reserves explicit result IDs before matching other results by name', () => {
  const req = geminiToCanonical({
    contents: [
      { role: 'model', parts: [
        { functionCall: { name: 'lookup', id: 'call-1' } },
        { functionCall: { name: 'lookup', id: 'call-2' } },
        { functionCall: { name: 'read', id: 'call-3' } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'read', response: {} } },
        { functionResponse: { name: 'lookup', response: {} } },
        { functionResponse: { name: 'lookup', id: 'call-1', response: {} } },
      ] },
    ],
  });
  const results = canonicalToAnthropicRequest(req).messages.at(-1).content;
  assert.deepEqual(results.map((r) => r.tool_use_id), ['call-3', 'call-2', 'call-1']);
});

test('Gemini thoughtSignature is preserved on model tool_use turns', () => {
  const gemBody = {
    contents: [
      { role: 'user', parts: [{ text: 'run' }] },
      {
        role: 'model',
        parts: [
          { text: 'thinking...', thought: true, thoughtSignature: 'sig-thought-1' },
          { functionCall: { name: 'exec', args: { cmd: 'ls' } }, thoughtSignature: 'sig-fc-2' },
        ],
      },
    ],
  };
  const ir = geminiToCanonical(gemBody);
  const back = canonicalToGeminiRequest(ir);
  assert.equal(back.contents[1].parts[0].thoughtSignature, 'sig-thought-1');
  assert.equal(back.contents[1].parts[1].thoughtSignature, 'sig-fc-2');

  const gemResp = geminiResponseToCanonical({
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'ping', args: {} }, thoughtSignature: 'sig-resp-3' }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  const backResp = canonicalToGeminiResponse(gemResp, 'gemini-2.5-pro');
  assert.equal(backResp.candidates[0].content.parts[0].thoughtSignature, 'sig-resp-3');
  assert.equal(backResp.usageMetadata.promptTokenCount, 10);
});

test('Codex MCP namespaces survive tool calls, streaming and follow-up history', () => {
  const toolNames = new Map();
  const call = { type: 'function_call', namespace: 'mcp__probe', name: 'get_marker', call_id: 'call_test', arguments: '{}' };
  const req = openaiResponsesToCanonical({
    tools: [{ type: 'namespace', name: call.namespace, tools: [{ type: 'function', name: call.name }] }],
    input: [call, { type: 'function_call_output', call_id: call.call_id, output: 'value' }],
  }, { toolNames });
  const name = req.tools[0].name;
  assert.equal(name, 'mcp__probe__get_marker');
  assert.equal(req.messages[0].content[0].name, name);
  const response = canonicalToOpenaiResponsesResponse({ content: req.messages[0].content }, 'test', toolNames);
  const events = [];
  const { emit } = createOpenaiResponsesStreamEmitter(chunk => events.push(chunk), { toolNames });
  emit({ type: 'tool_use_start', name, id: call.call_id });
  emit({ type: 'tool_use_end', id: call.call_id });
  const items = events.filter(s => s.startsWith('event: response.output_item.'))
    .map(s => JSON.parse(s.split('data: ')[1]).item);
  assert.equal(items.length, 2);
  for (const item of [...items, response.output[0]]) {
    assert.equal(item.namespace, call.namespace);
    assert.equal(item.name, call.name);
  }
});

test('Responses JSON keeps reasoning summaries between the surrounding text blocks', () => {
  const content = [
    { type: 'text', text: 'First' },
    { type: 'text', text: ' part' },
    { type: 'thinking', text: 'Summary' },
    { type: 'text', text: 'Last' },
  ];
  const response = canonicalToOpenaiResponsesResponse({ content });
  assert.deepEqual(response.output.map(item => item.type), ['message', 'reasoning', 'message']);
  assert.deepEqual(openaiResponsesResponseToCanonical(response).content, content);
});

const splitUsage = { input_tokens: 2, cache_read_input_tokens: 16000, cache_creation_input_tokens: 800, output_tokens: 5 };

test('Responses streams keep provider truncation and filtering reasons', async () => {
  for (const [parse, frame, reason] of [
    [parseOpenaiChatStreamToCanonical, { choices: [{ delta: {}, finish_reason: 'length' }] }, 'max_output_tokens'],
    [parseGeminiStreamToCanonical, { candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'max_output_tokens'],
    [parseGeminiStreamToCanonical, { candidates: [{ finishReason: 'SAFETY' }] }, 'content_filter'],
  ]) {
    const events = [];
    const { emit } = createOpenaiResponsesStreamEmitter(chunk => events.push(JSON.parse(chunk.split('data: ')[1])));
    await parse(new Response('data: ' + JSON.stringify(frame) + '\n\n').body, emit);
    const last = events.at(-1);
    assert.equal(last.type, 'response.incomplete');
    assert.equal(last.response.status, 'incomplete');
    assert.equal(last.response.incomplete_details.reason, reason);
  }
});

test('translated responses count cache reads and writes in the full prompt', () => {
  const resp = anthropicResponseToCanonical({ content: [], usage: splitUsage });
  assert.deepEqual(canonicalToAnthropicResponse(resp).usage, splitUsage);
  assert.equal(canonicalToOpenaiChatResponse(resp).usage.prompt_tokens, 16802);
  assert.equal(canonicalToOpenaiResponsesResponse(resp).usage.total_tokens, 16807);
  assert.equal(canonicalToGeminiResponse(resp).usageMetadata.promptTokenCount, 16802);
});

test('inclusive prompt counts are not inflated on round trips', () => {
  for (const resp of [
    openaiChatResponseToCanonical({ choices: [], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } } }),
    openaiResponsesResponseToCanonical({ output: [], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 } } }),
    geminiResponseToCanonical({ candidates: [], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80 } }),
  ]) {
    assert.equal(canonicalToOpenaiChatResponse(resp).usage.prompt_tokens, 100);
    assert.equal(canonicalToAnthropicResponse(resp).usage.input_tokens, 20);
  }
});

function usageStream(createEmitter, early = false) {
  const chunks = [];
  const { emit } = createEmitter(chunk => chunks.push(chunk));
  emit({ type: 'start', usage: early ? splitUsage : undefined });
  emit({ type: 'text_delta', text: 'pong' });
  emit({ type: 'done', stopReason: 'end_turn', usage: splitUsage });
  return chunks.join('').split('\n')
    .filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)));
}

test('streamed prompt totals include cache tokens even when usage arrives at done', () => {
  assert.equal(usageStream(createOpenaiChatStreamEmitter).at(-1).usage.total_tokens, 16807);
  assert.equal(usageStream(createOpenaiResponsesStreamEmitter).at(-1).response.usage.input_tokens, 16802);
  assert.equal(usageStream(createGeminiStreamEmitter).at(-1).usageMetadata.totalTokenCount, 16807);
});

test('Gemini retains prompt usage across partial streaming updates', async () => {
  const frames = [
    { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80 } },
    { usageMetadata: { candidatesTokenCount: 5, thoughtsTokenCount: 2 } },
    { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 8, thoughtsTokenCount: 0 } },
  ];
  const data = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('');
  const events = [];
  await parseGeminiStreamToCanonical(new Response(data).body, event => events.push(event));

  const updates = events.filter(event => event.type === 'usage');
  assert.equal(updates[0].usage.outputTokens, 0);
  assert.equal(updates[1].usage.inputTokens, 20);
  assert.equal(updates[1].usage.reasoningTokens, 2);
  assert.deepEqual(events.at(-1).usage, geminiResponseToCanonical({
    candidates: [],
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80, candidatesTokenCount: 8 },
  }).usage);
});

test('OpenAI Chat retains prompt usage across partial streaming updates', async () => {
  const frames = [
    { choices: [{ delta: { content: 'hi' } }], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } } },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 5 } },
    { choices: [], usage: { completion_tokens: 0 } },
  ];
  const data = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
  const events = [];
  await parseOpenaiChatStreamToCanonical(new Response(data).body, event => events.push(event));

  const prompt = { inputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, reasoningTokens: 0 };
  assert.deepEqual(events.filter(event => event.type === 'usage').map(event => event.usage), [
    { ...prompt, outputTokens: 0 },
    { ...prompt, outputTokens: 5 },
    { ...prompt, outputTokens: 0 },
  ]);
  assert.deepEqual(events.at(-1).usage, { ...prompt, outputTokens: 0 });
});

test('Gemini streams preserve cached and reasoning token counts like JSON responses', () => {
  const usage = { inputTokens: 20, cacheReadTokens: 80, outputTokens: 12, reasoningTokens: 5 };
  const chunks = [];
  const { emit } = createGeminiStreamEmitter(chunk => chunks.push(chunk));
  emit({ type: 'usage', usage });
  emit({ type: 'done', stopReason: 'end_turn' });

  const final = JSON.parse(chunks.at(-1).slice('data: '.length));
  assert.deepEqual(final.usageMetadata, canonicalToGeminiResponse({ usage }).usageMetadata);
  assert.equal(final.usageMetadata.cachedContentTokenCount, 80);
  assert.equal(final.usageMetadata.thoughtsTokenCount, 5);
});

test('Messages streams keep separate input and cache counts at start or at completion', () => {
  const early = usageStream(createAnthropicStreamEmitter, true);
  assert.equal(early[0].message.usage.cache_read_input_tokens, 16000);
  const late = usageStream(createAnthropicStreamEmitter);
  assert.deepEqual(late.find(event => event.type === 'message_delta').usage, splitUsage);
});

test('response round-trips preserve text, tool_use, and usage', () => {
  const anth = anthropicResponseToCanonical({
    id: 'msg_1',
    model: 'claude',
    stop_reason: 'tool_use',
    content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'tu_1', name: 'fn', input: { a: 1 } }],
    usage: { input_tokens: 12, output_tokens: 8 },
  });
  assert.equal(canonicalToAnthropicResponse(anth).stop_reason, 'tool_use');
  assert.equal(canonicalToOpenaiChatResponse(anth).choices[0].finish_reason, 'tool_calls');
  assert.equal(canonicalToOpenaiResponsesResponse(anth).output.some((i) => i.type === 'function_call'), true);
  assert.equal(canonicalToGeminiResponse(anth).candidates[0].content.parts.some((p) => p.functionCall), true);

  assert.equal(openaiChatResponseToCanonical(canonicalToOpenaiChatResponse(anth)).usage.inputTokens, 12);
  assert.equal(openaiResponsesResponseToCanonical(canonicalToOpenaiResponsesResponse(anth)).usage.outputTokens, 8);
});

test('Responses state store stitches previous_response_id and enforces LRU limit', () => {
  const store = createResponsesStateStore({ maxEntries: 2, ttlMs: 60000 });
  store.set('resp_1', [{ role: 'user', content: [{ type: 'text', text: 'first' }] }]);
  const req = openaiResponsesToCanonical(
    { model: 'm', previous_response_id: 'resp_1', input: 'second' },
    { stateStore: store },
  );
  assert.equal(req.messages.length, 2);
  assert.equal(req.messages[0].content[0].text, 'first');
  assert.equal(req.messages[1].content[0].text, 'second');

  store.set('resp_2', [{ role: 'user', content: [{ type: 'text', text: 'two' }] }]);
  store.set('resp_3', [{ role: 'user', content: [{ type: 'text', text: 'three' }] }]);
  assert.equal(store.size, 2);
  assert.equal(store.get('resp_1'), null);
  assert.ok(store.get('resp_2'));
  assert.ok(store.get('resp_3'));
});

test('Gemini streams keep thought signatures on the corresponding parts', async () => {
  const parts = [
    { text: 'summary', thought: true, thoughtSignature: 'sig1' },
    { functionCall: { name: 'lookup', args: { id: 1 } }, thoughtSignature: 'sig2' },
    { functionCall: { name: 'other', args: {} } },
  ];
  const frame = { candidates: [{ content: { parts } }] };
  const output = [];
  const { emit } = createGeminiStreamEmitter(chunk => {
    output.push(...JSON.parse(chunk.split('data: ')[1]).candidates[0].content.parts);
  });
  await parseGeminiStreamToCanonical(new Response('data: ' + JSON.stringify(frame) + '\n\n').body, emit);
  assert.deepEqual(output, parts);
});

test('Gemini keeps the signature when done flushes a pending call', () => {
  const chunks = [];
  const { emit } = createGeminiStreamEmitter(chunk => chunks.push(JSON.parse(chunk.split('data: ')[1])));
  emit({ type: 'tool_use_start', index: 0, name: 'lookup', thoughtSignature: 'sig' });
  emit({ type: 'done' });
  assert.equal(chunks[0].candidates[0].content.parts[0].thoughtSignature, 'sig');
});

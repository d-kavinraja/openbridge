// test/universal-protocols.test.js — Canonical IR, Variation Shield, and
// protocol adapter round-trip tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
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

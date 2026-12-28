// Billing failures from an inner CLI are terminal, not transient upstream errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { invokeClaudeCliBackend } from '../src/backends/claude-cli.js';
import { classifyCliFailure } from '../src/backends/subprocess.js';
import { createCanonicalRequest } from '../src/protocols/ir.js';

const ask = () => createCanonicalRequest({
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
});

function fakeCli(script) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => child.emit('close', null, 'SIGTERM');
    child.stdin.on('data', () => {});
    child.stdin.on('end', () => script(child));
    return child;
  };
}

const finish = async (child, lines, code = 0) => {
  child.stdout.end(lines.map(line => JSON.stringify(line) + '\n').join(''));
  child.stderr.end();
  await delay(5);
  child.emit('close', code, null);
};

test('billing errors are non-retryable 402 and do not echo raw CLI output', async () => {
  for (const message of ['Credit balance is too low', 'Billing error: payment required']) {
    const err = classifyCliFailure('claude', message);
    assert.equal(err.statusCode, 402, message);
    assert.equal(err.retryable, false, message);
    assert.match(err.message, /credit|billing/i);
    assert.ok(!err.message.includes(message));
  }

  const spawnImpl = fakeCli(child => finish(child, [
    { type: 'result', is_error: true, result: 'Credit balance is too low' },
  ], 1));
  await assert.rejects(invokeClaudeCliBackend({ request: ask(), spawnImpl }), err => {
    assert.equal(err.statusCode, 402);
    assert.equal(err.retryable, false);
    assert.match(err.message, /credit|billing/i);
    assert.ok(!err.message.includes('Credit balance is too low'));
    return true;
  });
});

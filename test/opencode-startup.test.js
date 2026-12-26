import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { runOpencodeModels, startOpencodeServer } from '../src/opencode.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

test('models rejects oversized stdout rather than treating a partial catalog as authoritative', async () => {
  const child = fakeChild();
  const pending = runOpencodeModels({ binary: process.execPath, spawnImpl: () => child });
  child.stdout.emit('data', Buffer.from('example/first\n'));
  child.stdout.emit('data', Buffer.alloc(1024 * 1024, 32));
  child.stdout.emit('data', Buffer.from('\nexample/last\n'));
  child.emit('close', 0);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /output exceeded/);
  assert.deepEqual(result.models, []);
  assert.equal(result.raw, '');
});

test('models keeps the end of a long stderr diagnostic', async () => {
  const child = fakeChild();
  const pending = runOpencodeModels({ binary: process.execPath, spawnImpl: () => child });
  child.stderr.emit('data', Buffer.alloc(65536, 120));
  child.stderr.emit('data', Buffer.from('final diagnostic'));
  child.emit('close', 1);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.ok(result.error.length <= 4096);
  assert.match(result.error, /final diagnostic$/);
});

test('serve recognizes split markers despite noise on both streams and after readiness', async () => {
  const child = fakeChild();
  const pending = startOpencodeServer({ binary: process.execPath, spawnImpl: () => child });
  const noise = 'x'.repeat(65536);
  child.stdout.emit('data', Buffer.from(noise + '\nserver listen'));
  child.stderr.emit('data', Buffer.from(noise + '\n'));
  child.stdout.emit('data', Buffer.from('ing on http://127.0.0.1:1234/\n' + noise));
  child.stdout.emit('data', Buffer.from(noise));
  child.stderr.emit('data', Buffer.from('server pass'));
  child.stderr.emit('data', Buffer.from('word sample\n' + noise));
  child.emit('exit', 0);
  child.emit('close', 0);
  const server = await pending;
  assert.equal(server.url, 'http://127.0.0.1:1234');
  assert.equal(server.password, 'sample');
  assert.equal(server.stderrTail.length, 4096);
});

test('models still retries without --refresh when a long usage message follows the flag error', async () => {
  const attempts = [];
  const result = await runOpencodeModels({
    binary: process.execPath,
    refresh: true,
    spawnImpl: (_file, args) => {
      attempts.push(args);
      const child = fakeChild();
      queueMicrotask(() => {
        if (args.includes('--refresh')) {
          child.stderr.emit('data', Buffer.from('unknown fl'));
          child.stderr.emit('data', Buffer.from('ag: --refresh\n' + 'x'.repeat(65536)));
          child.emit('close', 1);
        } else {
          child.stdout.emit('data', Buffer.from('example/cached\n'));
          child.emit('close', 0);
        }
      });
      return child;
    },
  });
  assert.deepEqual(attempts, [['models', '--refresh'], ['models']]);
  assert.equal(result.models[0].id, 'example/cached');
});

test('serve does not keep a partial password when the rest exceeds the token limit', async () => {
  const child = fakeChild();
  const pending = startOpencodeServer({ binary: process.execPath, spawnImpl: () => child });
  child.stdout.emit('data', Buffer.from('server password ab'));
  child.stdout.emit('data', Buffer.from('c'.repeat(3000) + '\nserver listening on http://127.0.0.1:1234\n'));
  child.emit('exit', 1);
  child.emit('close', 1);
  await assert.rejects(pending, { code: 'SERVER_EXITED' });
});

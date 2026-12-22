import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

test('stats --reset sends plain failure to stderr and keeps JSON on stdout', () => {
  const cache = mkdtempSync(join(tmpdir(), 'openbridge-stats-cli-'));
  try {
    // A file at the state-directory path makes the reset fail on every platform.
    writeFileSync(join(cache, 'openbridge'), 'blocked');
    const env = { ...process.env, XDG_CACHE_HOME: cache };
    const run = (...args) =>
      spawnSync(process.execPath, [CLI, 'stats', '--reset', ...args], { env, encoding: 'utf8', timeout: 15000 });

    const plain = run();
    assert.equal(plain.status, 1);
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, 'Failed to reset local OpenBridge stats.\n');

    const json = run('--json');
    assert.equal(json.status, 1);
    assert.deepEqual(JSON.parse(json.stdout), { reset: false });
    assert.equal(json.stderr, '');
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test('stats labels version 1 request counters as upstream attempts', (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'openbridge-stats-cli-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  mkdirSync(join(cache, 'openbridge'));
  const bucket = { requests: 2, ok: 1, errors: 1, failovers: 1 };
  const stats = { version: 1, buckets: { '2026-01-01': bucket } };
  writeFileSync(join(cache, 'openbridge', 'state.json'), JSON.stringify({ stats }));
  const result = spawnSync(process.execPath, [CLI, 'stats'], {
    env: { ...process.env, XDG_CACHE_HOME: cache }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^Attempts: 2 \(1 ok, 1 err\)/m);
  assert.doesNotMatch(result.stdout, /^Requests:/m);
});

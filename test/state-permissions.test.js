import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openbridgeStatePath, updateOpenbridgeStateAsync, writeOpenbridgeState } from '../src/opencode.js';

const posixOnly = { skip: process.platform === 'win32' };

async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'openbridge-state-perm-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertOwnerOnly(file, dir) {
  const fileMode = statSync(file).mode & 0o777;
  const dirMode = statSync(dir).mode & 0o777;
  assert.equal(fileMode & 0o077, 0, `state.json mode ${fileMode.toString(8)} is group/other accessible`);
  assert.equal(dirMode & 0o077, 0, `state directory mode ${dirMode.toString(8)} is group/other accessible`);
}

test('state.json and its directory are written owner-only on POSIX', posixOnly, async () => {
  await withRoot((root) => {
    const env = { XDG_CACHE_HOME: join(root, 'cache') };
    assert.equal(writeOpenbridgeState({ sessions: {} }, { homedir: root, env }), true);
    assertOwnerOnly(openbridgeStatePath({ homedir: root, env }), join(root, 'cache', 'openbridge'));
  });
});

test('an existing loose-mode state directory is tightened to owner-only', posixOnly, async () => {
  await withRoot((root) => {
    const env = { XDG_CACHE_HOME: join(root, 'cache') };
    const dir = join(root, 'cache', 'openbridge');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    assert.equal(writeOpenbridgeState({ sessions: {} }, { homedir: root, env }), true);
    assertOwnerOnly(openbridgeStatePath({ homedir: root, env }), dir);
  });
});

test('async state writes are owner-only on POSIX', posixOnly, async () => {
  await withRoot(async (root) => {
    const env = { XDG_CACHE_HOME: join(root, 'cache') };
    const ok = await updateOpenbridgeStateAsync(() => ({ sessions: {} }), { homedir: root, env });
    assert.equal(ok, true);
    assertOwnerOnly(openbridgeStatePath({ homedir: root, env }), join(root, 'cache', 'openbridge'));
  });
});

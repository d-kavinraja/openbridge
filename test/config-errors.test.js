import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { findOpenCode, loadOpenCodeConfigs } from '../src/opencode.js';
import { runDoctor } from '../bin/cli.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'ob-cfgerr-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function baseEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    PATH: '',
    OPENBRIDGE_UPSTREAM_URL: '',
    OPENBRIDGE_ZEN_API_KEY: '',
    OPENCODE_ZEN_API_KEY: '',
    OPENCODE_GO_BASE_URL: '',
    ...extra,
  };
}

function runCli(env, args, opts = {}) {
  return new Promise((res, rej) => {
    const c = spawn(process.execPath, [join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
      env,
      timeout: 12000,
      cwd: opts.cwd || PROJECT_ROOT,
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.once('error', rej);
    c.once('close', (status) => res({ status, stdout, stderr }));
  });
}

test('invalid opencode config files are reported but valid configs still merge', async (t) => {
  const home = await makeHome(t);
  const cfgDir = join(home, '.config', 'opencode');
  const project = join(home, 'project');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(project, { recursive: true });

  const globalBad = join(cfgDir, 'opencode.json');
  const projectGood = join(project, 'opencode.jsonc');
  const projectBad = join(project, 'opencode.json');

  // Global invalid JSONC (malformed JSON)
  await writeFile(globalBad, '{ "model": "openai/gpt-4o", ', 'utf8');
  // Project valid JSONC with comments/trailing commas should still load and merge.
  await writeFile(projectGood, `{
    // project config
    "model": "anthropic/claude-sonnet-4",
    "enabled_providers": ["anthropic",],
  }
`, 'utf8');
  // Project invalid JSON file should be reported too.
  await writeFile(projectBad, '{"small_model": }', 'utf8');

  const env = baseEnv(home);
  const loaded = loadOpenCodeConfigs({ homedir: home, env, platform: 'linux', cwd: project });
  assert.equal(loaded.config.model, 'anthropic/claude-sonnet-4');
  assert.deepEqual(loaded.config.enabled_providers, ['anthropic']);
  assert.deepEqual(loaded.paths, [projectGood]);
  assert.deepEqual(loaded.configErrors.map((e) => e.path).sort(), [globalBad, projectBad].sort());
  assert.ok(loaded.configErrors.every((e) => typeof e.error === 'string' && e.error.length > 0));

  const discovery = findOpenCode({ homedir: home, env, platform: 'linux', cwd: project });
  assert.equal(discovery.config.model, 'anthropic/claude-sonnet-4');
  assert.deepEqual(discovery.configPaths, [projectGood]);
  assert.deepEqual(discovery.configErrors.map((e) => e.path).sort(), [globalBad, projectBad].sort());
  assert.equal(discovery.found, true);
});

test('non-object JSON configs are reported as errors and not loaded', async (t) => {
  const home = await makeHome(t);
  const cfgDir = join(home, '.config', 'opencode');
  await mkdir(cfgDir, { recursive: true });
  const nonObject = join(cfgDir, 'opencode.json');
  await writeFile(nonObject, '[]', 'utf8');

  const env = baseEnv(home);
  const loaded = loadOpenCodeConfigs({ homedir: home, env, platform: 'linux', cwd: home });
  assert.deepEqual(loaded.paths, []);
  assert.deepEqual(loaded.configErrors.map((e) => e.path), [nonObject]);
  assert.equal(loaded.configErrors[0].error, 'config must be a JSON object');
});

test('doctor reports invalid JSONC config files as FAIL (text and --json)', async (t) => {
  const home = await makeHome(t);
  const cfgDir = join(home, '.config', 'opencode');
  await mkdir(cfgDir, { recursive: true });
  const bad = join(cfgDir, 'opencode.jsonc');
  await writeFile(bad, '{ "model": "oops",', 'utf8');

  const env = baseEnv(home);
  const report = await runDoctor({ env });
  assert.equal(report.ok, false);
  const proxyCheck = report.checks.find((c) => c.id === 'proxy');
  assert.equal(proxyCheck.status, 'FAIL');
  assert.match(proxyCheck.detail, /invalid JSONC:/);
  assert.ok(proxyCheck.detail.includes(bad), `detail should name bad config: ${proxyCheck.detail}`);

  const jsonRes = await runCli(env, ['doctor', '--json']);
  assert.equal(jsonRes.status, 1);
  const jsonReport = JSON.parse(jsonRes.stdout);
  const jsonProxy = jsonReport.checks.find((c) => c.id === 'proxy');
  assert.equal(jsonProxy.status, 'FAIL');
  assert.ok(jsonProxy.detail.includes(`invalid JSONC: ${bad}`));

  const textRes = await runCli(env, ['doctor']);
  assert.equal(textRes.status, 1);
  assert.match(textRes.stdout, /\[FAIL\] Local proxy & config:/);
  assert.ok(textRes.stdout.includes(`invalid JSONC: ${bad}`));
});

test('openbridge --list warns about invalid JSONC config files but keeps valid configs working', async (t) => {
  const home = await makeHome(t);
  const cfgDir = join(home, '.config', 'opencode');
  const project = join(home, 'project');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(project, { recursive: true });

  // Valid global config provides a local provider/model (no network needed).
  await writeFile(join(cfgDir, 'opencode.jsonc'), `{
    // valid global config
    "provider": {
      "localp": {
        "options": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "local-secret-999", },
        "models": { "m1": { "name": "Model One" } }
      }
    },
  }`, 'utf8');

  // Invalid project config must be warned about but must not break valid config.
  const bad = join(project, 'opencode.json');
  await writeFile(bad, '{"model": [}', 'utf8');

  const env = baseEnv(home);
  const res = await runCli(env, ['--list'], { cwd: project });
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.equal(res.status, 0, combined);
  assert.match(res.stderr, /invalid JSONC config ignored:/);
  assert.ok(res.stderr.includes(bad), `warning should name bad config: ${combined}`);
  assert.match(res.stdout, /localp\/m1/);
  assert.doesNotMatch(res.stdout, /^\s*config:\s+\(not found\)\s*$/m);
  assert.ok(res.stdout.includes(join(cfgDir, 'opencode.jsonc')), 'valid config path should still be shown');
});

test('valid JSONC comments and trailing commas still parse cleanly', async (t) => {
  const home = await makeHome(t);
  const cfgDir = join(home, '.config', 'opencode');
  const project = join(home, 'project');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(project, { recursive: true });

  await writeFile(join(cfgDir, 'opencode.jsonc'), `{
    // global comment
    "model": "openai/gpt-4o",
    "provider": {
      "openai": {
        "options": { "baseURL": "https://example.test/v1", },
      },
    },
  }`, 'utf8');
  await writeFile(join(project, 'opencode.json'), `{
    /* project comment */
    "small_model": "openai/gpt-4o-mini",
    "disabled_providers": ["google",],
  }`, 'utf8');

  const env = baseEnv(home);
  const loaded = loadOpenCodeConfigs({ homedir: home, env, platform: 'linux', cwd: project });
  assert.deepEqual(loaded.configErrors, []);
  assert.equal(loaded.config.model, 'openai/gpt-4o');
  assert.equal(loaded.config.small_model, 'openai/gpt-4o-mini');
  assert.deepEqual(loaded.config.disabled_providers, ['google']);
  assert.equal(loaded.config.provider.openai.options.baseURL, 'https://example.test/v1');
  assert.equal(loaded.paths.length, 2);

  const discovery = findOpenCode({ homedir: home, env, platform: 'linux', cwd: project });
  assert.deepEqual(discovery.configErrors, []);
  assert.equal(discovery.config.model, 'openai/gpt-4o');
});

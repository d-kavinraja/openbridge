import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'cli.js');
const README = join(ROOT, 'README.md');
const SOURCE_DIRS = ['bin', 'src'];

const DOC_NAME = /\b(?:OPENBRIDGE|OPENCODE)_[A-Z0-9_]+\b|\bCLAUDE_PATH\b/g;
const PROJECT_NAME = /^(?:OPENBRIDGE|OPENCODE)_[A-Z0-9_]+$|^CLAUDE_PATH$/;

const EXTERNAL_ENV = new Map([
  ['APPDATA', 'Windows roaming data directory'],
  ['CI', 'CI detection for the preflight UI'],
  ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'auto-compact limit owned by Claude Code'],
  ['CLAUDE_CONFIG_DIR', 'Claude Code settings directory owned by Claude Code'],
  ['CODEX_HOME', 'Codex CLI configuration directory owned by Codex CLI'],
  ['COLORTERM', 'terminal color capability'],
  ['COMSPEC', 'Windows command interpreter'],
  ['GEMINI_API_KEY', 'Google Gemini API key for universal backend discovery'],
  ['GEMINI_HOME', 'Gemini CLI configuration directory owned by Gemini CLI'],
  ['GOOGLE_API_KEY', 'Google Gemini API key alias for universal backend discovery'],
  ['HOME', 'POSIX home directory'],
  ['LOCALAPPDATA', 'Windows local data directory'],
  ['NODE_TEST_CONTEXT', 'set by node:test runs'],
  ['NO_COLOR', 'no-color.org convention, documented next to OPENBRIDGE_NO_UI'],
  ['OLLAMA_HOST', 'Ollama server URL owned by Ollama'],
  ['PATH', 'executable search path'],
  ['PATHEXT', 'Windows executable extensions'],
  ['TERM', 'terminal type'],
  ['TERM_PROGRAM', 'terminal program name'],
  ['USERPROFILE', 'Windows home directory'],
  ['XDG_CACHE_HOME', 'XDG base directory'],
  ['XDG_CONFIG_HOME', 'XDG base directory'],
  ['XDG_DATA_HOME', 'XDG base directory'],
  ['XDG_STATE_HOME', 'XDG base directory'],
]);

const namesIn = (text) => text.match(DOC_NAME) ?? [];

function helpEnvNames(helpText) {
  const [, after] = helpText.split(/^ENVIRONMENT[ \t]*\r?$/m);
  if (after === undefined) return new Set();
  const [section] = after.split(/\r?\n[ \t]*\r?\n/);
  const names = new Set();
  for (const line of section.split(/\r?\n/)) {
    const [nameColumn = ''] = line.trim().split(/\s{2,}/);
    for (const name of namesIn(nameColumn)) names.add(name);
  }
  return names;
}

function readmeEnvNames(markdown) {
  const [, after] = markdown.split(/^## Environment variables[ \t]*\r?$/m);
  if (after === undefined) return new Set();
  const [section] = after.split(/^## /m);
  const names = new Set();
  for (const line of section.split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const [, variableColumn = ''] = line.split('|');
    for (const name of namesIn(variableColumn)) names.add(name);
  }
  return names;
}

function codeEnvNames(source) {
  const names = new Set();
  for (const [, name] of source.matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)\b/g)) names.add(name);
  for (const [, name] of source.matchAll(/\benv\??\.?\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\]/g)) names.add(name);
  for (const [, args] of source.matchAll(/\b[A-Za-z_$][\w$]*\(\s*(?:process\.)?env\b\??\s*,([^)]*)\)/g)) {
    for (const [, name] of args.matchAll(/['"`]([A-Z][A-Z0-9_]*)['"`]/g)) names.add(name);
  }
  for (const [, name] of source.matchAll(/['"`]((?:OPENBRIDGE|OPENCODE)_[A-Z0-9_]+)['"`]/g)) names.add(name);
  return names;
}

function sourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(?:c|m)?js$/.test(entry.name)) files.push(path);
  }
  return files;
}

function repoCodeEnvNames() {
  const names = new Set();
  for (const dir of SOURCE_DIRS) {
    for (const file of sourceFiles(join(ROOT, dir))) {
      for (const name of codeEnvNames(readFileSync(file, 'utf8'))) names.add(name);
    }
  }
  return names;
}

function documentedEnvNames() {
  const run = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  const fromHelp = helpEnvNames(run.stdout);
  const fromReadme = readmeEnvNames(readFileSync(README, 'utf8'));
  assert.ok(fromHelp.size > 0, 'could not find the ENVIRONMENT section in `openbridge --help`');
  assert.ok(fromReadme.size > 0, 'could not find the "## Environment variables" table in README.md');
  return { fromHelp, fromReadme };
}

const missingFrom = (source, other) => [...source].filter((name) => !other.has(name)).sort();
const listed = (names) => names.join(', ') || '(none)';

test('cli: env-var doc extractors read only the variable column of help and README', () => {
  const help = [
    'ENVIRONMENT',
    '  OPENBRIDGE_A / OPENBRIDGE_B=1   first (else OPENBRIDGE_MENTIONED)',
    '  OPENCODE_HOME                   alternate data root',
    '  CLAUDE_PATH                     explicit claude path',
    '  XDG_DATA_HOME                   not an OpenBridge variable',
    '',
    '  OPENBRIDGE_AFTER_SECTION        x',
  ].join('\n');
  assert.deepEqual([...helpEnvNames(help)].sort(), ['CLAUDE_PATH', 'OPENBRIDGE_A', 'OPENBRIDGE_B', 'OPENCODE_HOME']);

  const markdown = [
    '## Environment variables',
    '',
    '| Variable | Purpose |',
    '| --- | --- |',
    '| `OPENBRIDGE_A=1`, `NO_COLOR` | see `OPENBRIDGE_MENTIONED` |',
    '| `OPENCODE_GO_API_KEY` | see `OPENCODE_API_KEY` |',
    '',
    '## Next section',
    '| `OPENBRIDGE_AFTER_SECTION` | x |',
  ].join('\n');
  assert.deepEqual([...readmeEnvNames(markdown)].sort(), ['OPENBRIDGE_A', 'OPENCODE_GO_API_KEY']);

  const crlf = (text) => text.replace(/\n/g, '\r\n');
  assert.deepEqual([...helpEnvNames(crlf(help))].sort(), ['CLAUDE_PATH', 'OPENBRIDGE_A', 'OPENBRIDGE_B', 'OPENCODE_HOME']);
  assert.deepEqual([...readmeEnvNames(crlf(markdown))].sort(), ['OPENBRIDGE_A', 'OPENCODE_GO_API_KEY']);

  assert.equal(helpEnvNames('no environment section').size, 0);
  assert.equal(readmeEnvNames('no environment section').size, 0);
});

test('cli: code env extractor finds direct reads, env helper name lists and quoted project names', () => {
  const source = [
    'const a = env.OPENBRIDGE_DIRECT;',
    'const b = env?.OPENCODE_OPTIONAL;',
    'const c = process.env.CLAUDE_PATH;',
    "const d = env['OPENBRIDGE_BRACKET'];",
    "const e = firstEnv(env, ['OPENCODE_FIRST', 'HOME']);",
    "const f = firstEnv(env, win ? ['APPDATA'] : ['XDG_DATA_HOME']);",
    "const k = absoluteEnv(env, ['XDG_CONFIG_HOME'], homedir);",
    "const l = resolveTimeout(process.env, 'OPENBRIDGE_HELPER_ARG', 1000);",
    "const names = ['OPENBRIDGE_QUOTED', 'OPENCODE_QUOTED'];",
    'const g = firstEnv(env, names);',
    'const h = env[dynamicName];',
    'const i = someEnv.lowercase;',
    "const j = 'OPENCODE_CONFIG_CONTENT is not valid JSON';",
  ].join('\n');
  assert.deepEqual([...codeEnvNames(source)].sort(), [
    'APPDATA',
    'CLAUDE_PATH',
    'HOME',
    'OPENBRIDGE_BRACKET',
    'OPENBRIDGE_DIRECT',
    'OPENBRIDGE_HELPER_ARG',
    'OPENBRIDGE_QUOTED',
    'OPENCODE_FIRST',
    'OPENCODE_OPTIONAL',
    'OPENCODE_QUOTED',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
  ]);
});

test('cli: --help ENVIRONMENT and README env-var table list the same variables', () => {
  const { fromHelp, fromReadme } = documentedEnvNames();

  for (const name of ['OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS', 'OPENBRIDGE_SERVE_STALL_TIMEOUT_MS', 'OPENCODE_GO_API_KEY', 'CLAUDE_PATH']) {
    assert.ok(fromReadme.has(name), `README should document ${name}`);
    assert.ok(fromHelp.has(name), `--help should document ${name}`);
  }

  const notInHelp = missingFrom(fromReadme, fromHelp);
  const notInReadme = missingFrom(fromHelp, fromReadme);
  assert.deepEqual(
    { notInHelp, notInReadme },
    { notInHelp: [], notInReadme: [] },
    'Environment variable docs drifted: add each variable to both the bin/cli.js HELP ENVIRONMENT ' +
      'section and the README "Environment variables" table, or remove it from both.\n' +
      `  documented in README but missing from --help: ${listed(notInHelp)}\n` +
      `  listed in --help but missing from README:     ${listed(notInReadme)}`,
  );
});

test('cli: every environment variable read in bin/ and src/ is documented or a known external variable', () => {
  const { fromHelp, fromReadme } = documentedEnvNames();
  const fromCode = repoCodeEnvNames();

  for (const name of ['OPENBRIDGE_MODEL', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_ZEN_API_KEY', 'CLAUDE_PATH']) {
    assert.ok(fromCode.has(name), `the source scan should find ${name}; the extractor patterns may be out of date`);
  }

  const projectReads = new Set([...fromCode].filter((name) => PROJECT_NAME.test(name)));
  const externalReads = new Set([...fromCode].filter((name) => !PROJECT_NAME.test(name)));
  const documented = new Set([...fromHelp, ...fromReadme]);

  const drift = {
    readButMissingFromHelp: missingFrom(projectReads, fromHelp),
    readButMissingFromReadme: missingFrom(projectReads, fromReadme),
    documentedButNeverRead: missingFrom(documented, projectReads),
    unknownExternal: missingFrom(externalReads, new Set(EXTERNAL_ENV.keys())),
    staleExternal: missingFrom(new Set(EXTERNAL_ENV.keys()), externalReads),
  };
  assert.deepEqual(
    drift,
    {
      readButMissingFromHelp: [],
      readButMissingFromReadme: [],
      documentedButNeverRead: [],
      unknownExternal: [],
      staleExternal: [],
    },
    'Environment variables in code and docs drifted.\n' +
      `  read in bin/ or src/ but missing from --help:  ${listed(drift.readButMissingFromHelp)}\n` +
      `  read in bin/ or src/ but missing from README:  ${listed(drift.readButMissingFromReadme)}\n` +
      `  documented but never read in bin/ or src/:     ${listed(drift.documentedButNeverRead)}\n` +
      `  read but neither project-owned nor in EXTERNAL_ENV: ${listed(drift.unknownExternal)}\n` +
      `  listed in EXTERNAL_ENV but never read:         ${listed(drift.staleExternal)}`,
  );
});

#!/usr/bin/env node
// OpenBridge Auto-safe PreToolUse permission hook.
//
// Self-contained and fast: reads one Claude Code hook JSON payload from stdin,
// decides whether a tool call is routine development work, and emits a
// fail-closed PreToolUse decision. Risky or uncertain commands return "ask" so
// Claude Code still prompts; malformed input never crashes or hangs.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

const ALLOW_BINARIES = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg',
  'find', 'which', 'where', 'echo', 'printf', 'test', 'true', 'false',
  'stat', 'du', 'df', 'file', 'diff', 'comm', 'sort', 'uniq', 'cut', 'tr',
  'node', 'nodejs', 'npm', 'npx', 'pnpm', 'yarn', 'tsc', 'eslint', 'prettier',
  'vite', 'jest', 'vitest', 'pytest', 'python', 'python3', 'py', 'pip', 'pip3',
  'cargo', 'go', 'make', 'dotnet', 'git', 'curl',
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'grep',
  'blame', 'tag', 'remote', 'stash', 'add', 'commit', 'fetch', 'pull', 'merge',
  'checkout', 'switch', 'restore',
]);

const SAFE_PYTHON_MODULES = new Set([
  'pytest', 'unittest', 'mypy', 'ruff', 'flake8', 'json.tool', 'black', 'pip',
]);

const DANGEROUS_PATTERNS = [
  /(?:^|[;&|]\s*)sudo\b/i,
  /\b(?:reg\s+delete|diskpart|format(?:\.com)?\b)/i,
  /\b(?:chmod|chown)\s+(?:-R\s+)?(?:777|a\+rwx)\b/i,
  /\b(?:irm|invoke-expression|invoke-webrequest)\b/i,
  /\b(?:wget)\b/i,
  /\b(?:sh|bash|zsh|fish|pwsh|powershell|cmd(?:\.exe)?)\b/i,
  /\b(?:eval|base64\s+(?:-d|--decode))\b/i,
  /\$\(/,
  /\|\s*(?:sh|bash|zsh|pwsh|powershell|cmd(?:\.exe)?|iex)\b/i,
  /(?:^|[;&|]\s*)rm\s+-(?:[a-z]*[rf][a-z]*)\s+(?:\/(?:\s|$)|~|\*|[A-Za-z]:[\\/])/i,
  /\bgit\s+(?:push\s+(?:--force|-f\b)|reset\s+--hard|clean\s+-(?:[a-z]*f|f))/i,
];

const SECRET_PATTERNS = [
  /(?:^|[\s"'/\\])\.ssh(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])(?:id_rsa|id_ed25519|id_ecdsa)(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])\.env(?:\.[A-Za-z0-9_-]+)?(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])(?:auth\.json|credentials(?:\.json)?)(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])\.credentials(?:\.json)?(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])(?:settings(?:\.local)?\.json)(?:[\s"'/\\]|$)/i,
  /(?:^|[\s"'/\\])[^\s"'/\\]+\.(?:pem|key)(?:[\s"'/\\]|$)/i,
];

const POWERSHELL_IN_BASH_RE = /(?:^|[;&|]\s*)(?:get|select|write|out|set|new|remove|start|stop|invoke)-[a-z]+(?:\b|-)|\$null\b|`[nrt]/i;
const BACKTICK_RE = /`/;

function ask(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason || 'OpenBridge auto-safe policy requires approval.',
    },
  };
}

function allow(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: reason || 'OpenBridge auto-safe policy approved.',
    },
  };
}

function resolveInWorkspace(cwd, candidate) {
  if (!candidate || typeof candidate !== 'string') return null;
  const raw = candidate.trim().replace(/^["']|["']$/g, '');
  if (!raw || raw.startsWith('~') || raw === '$HOME' || raw === '%USERPROFILE%') return null;
  const base = resolve(cwd || process.cwd());
  const target = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
  const rel = relative(base, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return target;
  return null;
}

function insideWorkspace(cwd, candidate) {
  return Boolean(resolveInWorkspace(cwd, candidate));
}

/** Find the repository root without spawning a subprocess. */
function findWorkspaceRoot(startCwd, env = process.env) {
  const explicit = typeof env?.OPENBRIDGE_WORKSPACE_ROOT === 'string' ? env.OPENBRIDGE_WORKSPACE_ROOT.trim() : '';
  if (explicit) {
    try {
      const root = resolve(explicit);
      if (existsSync(root)) return root;
    } catch { /* fall through */ }
  }
  let current = resolve(startCwd || process.cwd());
  for (;;) {
    try {
      if (existsSync(resolve(current, '.git'))) return current;
    } catch { /* keep walking */ }
    const parent = dirname(current);
    if (!parent || parent === current) return resolve(startCwd || process.cwd());
    current = parent;
  }
}

/** Resolve a path within a fixed workspace root and reject symlink escapes. */
function resolveWithinRoot(root, base, candidate) {
  if (!candidate || typeof candidate !== 'string') return null;
  const raw = candidate.trim().replace(/^["']|["']$/g, '');
  if (!raw || raw.startsWith('~') || raw === '$HOME' || raw === '%USERPROFILE%') return null;
  // A bare drive-relative path such as C:Windows is ambiguous on Windows;
  // fail closed so it cannot silently resolve inside the workspace.
  if (/^[A-Za-z]:(?![\\/])/.test(raw)) return null;
  const rootPath = resolve(root || process.cwd());
  const basePath = resolve(base || rootPath);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(basePath, raw);
  const rel = relative(rootPath, target);
  const lexicallyInside = !rel.startsWith('..') && !isAbsolute(rel);
  try {
    const realRoot = existsSync(rootPath) ? realpathSync(rootPath) : rootPath;
    if (existsSync(target)) {
      const realTarget = realpathSync(target);
      const realRel = relative(realRoot, realTarget);
      const reallyInside = !realRel.startsWith('..') && !isAbsolute(realRel);
      if (!reallyInside) return null;
      return target;
    }
  } catch { /* missing target validates lexically */ }
  return lexicallyInside ? target : null;
}

function isSecretPath(candidate) {
  const raw = String(candidate || '');
  if (SECRET_PATTERNS.some((re) => re.test(raw))) return true;
  try {
    if (existsSync(raw)) {
      const real = realpathSync(raw);
      if (SECRET_PATTERNS.some((re) => re.test(real))) return true;
    }
  } catch { /* fail closed when canonicalization fails */ return true; }
  return false;
}

function claudeSkillsReadRoots(env = process.env) {
  const home = env?.USERPROFILE || env?.HOME || homedir();
  if (!home) return [];
  const candidates = [
    resolve(home, '.claude', 'skills'),
    resolve(home, '.agents', 'skills'),
  ];
  const roots = [];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const real = realpathSync(candidate);
        if (!roots.some((root) => resolve(root).toLowerCase() === resolve(real).toLowerCase())) roots.push(real);
      } else if (!roots.some((root) => resolve(root).toLowerCase() === candidate.toLowerCase())) {
        roots.push(candidate);
      }
    } catch { /* ignore unavailable skills root */ }
  }
  return roots;
}

function readRootsFor(workspaceRoot, env = process.env) {
  const roots = [workspaceRoot];
  for (const skills of claudeSkillsReadRoots(env)) {
    if (!roots.some((root) => resolve(root).toLowerCase() === resolve(skills).toLowerCase())) roots.push(skills);
  }
  return roots;
}

function resolveWithinReadRoots(roots, base, candidate) {
  for (const root of roots) {
    const target = resolveWithinRoot(root, base, candidate);
    if (target && !isSecretPath(target)) return target;
  }
  return null;
}

function isWithinClaudeSkills(base, candidate, env = process.env) {
  for (const root of claudeSkillsReadRoots(env)) {
    if (resolveWithinRoot(root, base, candidate)) return true;
  }
  return false;
}

function isBroadDeleteCommand(command) {
  return /(?:^|[;&|]\s*)rm\s+-(?:[a-z]*[rf][a-z]*)\s+(?:\/(?:\s|$)|~|\*|[A-Za-z]:[\\/])/i.test(command);
}

function sedFlags(args) {
  const allowed = new Set(['-n', '-E', '-r', '--quiet', '--silent', '--regexp-extended']);
  for (const arg of args) {
    if (!arg.startsWith('-') || arg === '-') return null;
    if (!allowed.has(arg)) return null;
  }
  return allowed;
}

function sedScriptIsSafe(script) {
  const value = String(script || '');
  if (!value.trim()) return false;
  // Reject write/read/execute sed commands and substitution flags that can
  // execute or write. Fail closed whenever the grammar is not clear here.
  if (/(?:^|[;\s}])(?:[0-9$,]*|\/[^/]*\/)?\s*(?:e|w|W|r|R)(?:\s|$|[;}])/.test(value)) return false;
  if (/\b(?:e|w|W|r|R)\b/.test(value)) return false;
  const sub = value.match(/s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1([a-zA-Z]*)/);
  if (sub && /[ewrR]/.test(sub[2] || '')) return false;
  return true;
}

function sedDecision(args, cwd, workspaceRoot, readRoots = [workspaceRoot]) {
  if (!args.length) return null;
  if (!sedFlags(args.filter((arg) => arg.startsWith('-')))) {
    return ask('Unsupported or mutating sed options require approval.');
  }
  const flags = args.filter((arg) => arg.startsWith('-'));
  const rest = args.filter((arg) => !arg.startsWith('-'));
  if (args.some((arg) => /^-[^-]*[if]/.test(arg) || /^--in-place|^--file/i.test(arg))) {
    return ask('Mutating or script-file sed options require approval.');
  }
  if (!flags.some((flag) => flag === '-n' || flag === '--quiet' || flag === '--silent')) {
    return ask('Only read-only sed -n print/substitute forms are auto-approved.');
  }
  if (rest.length < 2) return ask('sed requires a script and an in-workspace file for auto-approval.');
  const script = rest[0];
  if (!sedScriptIsSafe(script)) return ask('sed script contains a mutating or unsafe command.');
  const files = rest.slice(1);
  if (!files.length) return ask('sed requires an in-workspace file for auto-approval.');
  for (const file of files) {
    if (!resolveWithinReadRoots(readRoots, cwd, file)) {
      return ask('sed target is outside the workspace requires approval.');
    }
  }
  return allow('Read-only sed inspection.');
}

function findstrDecision(args, cwd, workspaceRoot, readRoots = [workspaceRoot]) {
  if (!args.length) return null;
  const files = [];
  for (const arg of args) {
    if (/^\/[fg]:/i.test(arg)) return ask('findstr file-list options require approval.');
  }
  let sawPattern = false;
  for (const arg of args) {
    if (arg.startsWith('/') && !isAbsolute(arg)) continue;
    if (!sawPattern) { sawPattern = true; continue; }
    files.push(arg);
  }
  for (const file of files) {
    if (!resolveWithinReadRoots(readRoots, cwd, file)) {
      return ask('findstr target is outside the workspace requires approval.');
    }
  }
  return allow('Read-only findstr inspection.');
}

function findDecision(args, cwd, readRoots) {
  if (args.some((arg) => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/i.test(arg))) {
    return ask('find actions that execute or write require approval.');
  }
  const paths = [];
  for (const arg of args) {
    if (arg === '!' || arg === '(' || arg === ')') continue;
    if (arg.startsWith('-')) break;
    paths.push(arg);
  }
  if (!paths.length) paths.push('.');
  for (const candidate of paths) {
    if (!resolveWithinReadRoots(readRoots, cwd, candidate)) {
      return ask('find target is outside allowed read roots.');
    }
  }
  return allow('Read-only find inspection.');
}

function readOnlyPathDecision(binary, args, cwd, readRoots) {
  const pathBinaries = new Set([
    'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'stat',
    'du', 'df', 'file', 'diff', 'comm', 'sort', 'uniq', 'cut', 'tr',
  ]);
  if (!pathBinaries.has(binary)) return null;
  const positional = [];
  let skipNext = false;
  const valueFlags = new Set(['-n', '-c', '-m', '-e', '-f', '-A', '-B', '-C', '-d', '-k', '-o', '--regexp', '--file', '--max-count', '--include', '--exclude', '--ignore']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (skipNext) { skipNext = false; continue; }
    if (arg === '-') continue;
    if (arg.startsWith('-')) {
      if (valueFlags.has(arg)) skipNext = true;
      continue;
    }
    positional.push(arg);
  }
  const isGrepLike = binary === 'grep' || binary === 'rg';
  const paths = isGrepLike ? positional.slice(1) : positional;
  for (const candidate of paths) {
    if (!resolveWithinReadRoots(readRoots, cwd, candidate)) {
      return ask('Read-only command target is outside allowed read roots.');
    }
  }
  return null;
}

function splitSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  let escaped = false;
  const push = () => {
    const text = current.trim();
    if (text) segments.push(text);
    current = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    const n = command[i + 1];
    if (escaped) {
      current += c;
      escaped = false;
      continue;
    }
    if (c === '\\' && quote !== "'") {
      current += c;
      escaped = true;
      continue;
    }
    if (quote) {
      current += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    if ((c === '&' && n === '&') || (c === '|' && n === '|')) {
      push();
      i += 1;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n') {
      push();
      continue;
    }
    current += c;
  }
  push();
  return segments;
}

function tokenize(segment) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  const push = () => {
    if (current) tokens.push(current);
    current = '';
  };
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (escaped) {
      current += c;
      escaped = false;
      continue;
    }
    if (c === '\\' && quote !== "'") {
      // Preserve Windows separators inside double quotes; outside quotes keep
      // the existing shell-style escape behavior.
      if (quote === '"') {
        current += c;
        continue;
      }
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      else current += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    current += c;
  }
  push();
  return tokens;
}

function baseBinary(token) {
  const cleaned = String(token || '').replace(/^["']|["']$/g, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1].toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

function gitDecision(tokens) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
  const sub = String(tokens[i] || '').toLowerCase();
  const args = tokens.slice(i + 1);
  const rest = args.join(' ');
  if (!SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return ask(`OpenBridge auto-safe policy requires approval for git ${sub || 'command'}.`);
  }
  if (sub === 'push') return ask('Pushing to a remote requires approval.');
  if (sub === 'reset' || sub === 'clean' || sub === 'rebase') {
    return ask(`git ${sub} can rewrite or discard local work; approval required.`);
  }
  if (sub === 'branch' && /(?:^|\s)(?:-d\b|-D\b|--delete)/.test(rest)) {
    return ask('Deleting a git branch requires approval.');
  }
  if (/\b(?:--hard|--delete|-D\b)\b/.test(rest)) {
    return ask('Destructive git options require approval.');
  }
  if (sub === 'stash' && !/^(?:list)?\s*$/.test(rest)) {
    return ask('Only git stash list is auto-approved.');
  }
  if (sub === 'remote' && !/(?:^|\s)(?:-v|--verbose|show)\b/.test(rest)) {
    return ask('Only read-only git remote inspection is auto-approved.');
  }
  if (sub === 'tag' && args.length && !/(?:^|\s)(?:-l|--list)\b/.test(rest)) {
    return ask('Creating or deleting git tags requires approval.');
  }
  if (sub === 'restore') {
    if (!args.includes('--staged') || args.includes('--worktree')) {
      return ask('Restoring worktree files requires approval.');
    }
  }
  if (sub === 'checkout' && args.some((a) => a === '--' || a === '.' || a === './')) {
    return ask('Checking out paths or discarding worktree changes requires approval.');
  }
  return allow(`git ${sub} is routine development activity.`);
}

function curlDecision(tokens) {
  const allowedFlags = new Set([
    '-s', '-S', '-L', '-I', '-i', '-f', '--silent', '--show-error', '--location',
    '--head', '--fail', '--fail-with-body', '--max-time',
  ]);
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('http://') || token.startsWith('https://')) continue;
    if (allowedFlags.has(token)) {
      if (token === '--max-time') i += 1;
      continue;
    }
    if (/^-[sSLfIi]+$/.test(token)) continue;
    return ask('Only read-only curl requests are auto-approved.');
  }
  return allow('Read-only curl request.');
}

function isBroadDeleteTarget(cwd, workspaceRoot, target) {
  const raw = String(target || '').trim().toLowerCase();
  if (!raw || raw === '.' || raw === './' || raw === '.\\' || raw === '..' || raw === '../' || raw === '..\\') return true;
  if (raw === '~' || raw === '$home' || raw === '%userprofile%' || raw === '/' || raw === '\\') return true;
  if (/^[a-z]:[\\/]?$/.test(raw)) return true;
  if (raw === '*' || raw === './*' || raw === '.\\*' || raw === '/*') return true;
  const resolved = resolveInWorkspace(cwd, target);
  if (!resolved) return true;
  if (resolved.toLowerCase() === resolve(workspaceRoot).toLowerCase()) return true;
  return false;
}

function deleteDecision(tokens, cwd, workspaceRoot) {
  const binary = baseBinary(tokens[0]);
  const args = tokens.slice(1);
  const flags = args.filter((t) => /^-/.test(t) || /^\/[A-Za-z?]$/.test(t));
  const targets = args.filter((t) => !/^-/.test(t) && !/^\/[A-Za-z?]$/.test(t));
  if (!targets.length) return ask('Delete requires approval.');
  if (binary !== 'rm' && flags.some((f) => /^\/[sq]|^-.*(?:recurse|force)/i.test(f))) {
    return ask('Recursive or forced Windows delete requires approval.');
  }
  if (targets.some((t) => isBroadDeleteTarget(cwd, workspaceRoot, t))) {
    return ask('Deleting the workspace root, home/root paths, or broad wildcards requires approval.');
  }
  if (targets.some((t) => !insideWorkspace(cwd, t))) {
    return ask('Deleting paths outside the workspace requires approval.');
  }
  if (targets.some((t) => isWithinClaudeSkills(cwd, t))) {
    return ask('Deleting Claude skill files requires approval.');
  }
  if (binary !== 'rm') return ask('Windows delete operations require approval.');
  return allow('Delete inside the workspace.');
}

function inlineCodeDecision(binary, args) {
  if (binary === 'node' || binary === 'nodejs') {
    for (const a of args) {
      if (a === '-' || a === '-e' || a === '--eval' || a === '-p' || a === '--print' ||
          a.startsWith('--eval=') || a.startsWith('--print=')) {
        return ask('Inline Node.js code execution requires approval.');
      }
    }
  }
  if (binary === 'python' || binary === 'python3' || binary === 'py') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '-' || a === '-c' || a === '--command' || a.startsWith('--command=')) {
        return ask('Inline Python code execution requires approval.');
      }
      if (a === '-m' || a.startsWith('-m')) {
        const mod = a === '-m' ? String(args[i + 1] || '') : a.slice(2);
        if (!SAFE_PYTHON_MODULES.has(mod)) return ask(`Python module "${mod || 'unknown'}" requires approval.`);
        if (mod === 'black' && !args.includes('--check')) return ask('python -m black without --check requires approval.');
        if (mod === 'pip') {
          const sub = String(args[i + 1] || '').toLowerCase();
          if (!['list', 'show'].includes(sub)) return ask('Mutating pip modules require approval.');
        }
      }
    }
  }
  if (binary === 'pip' || binary === 'pip3') {
    const sub = String(args[0] || '').toLowerCase();
    if (!['list', 'show'].includes(sub)) return ask('Only read-only pip list/show operations are auto-approved.');
  }
  return null;
}

function bashDecision(payload) {
  const command = payload?.tool_input?.command;
  const payloadCwd = payload?.cwd || process.cwd();
  const workspaceRoot = findWorkspaceRoot(payloadCwd, payload?.env);
  const readRoots = readRootsFor(workspaceRoot, payload?.env);
  let currentCwd = resolve(payloadCwd);
  if (typeof command !== 'string' || !command.trim()) return ask('Empty command requires approval.');
  if (SECRET_PATTERNS.some((re) => re.test(command))) {
    return ask('Commands that read credential or secret files require approval.');
  }
  if (DANGEROUS_PATTERNS.some((re) => re.test(command))) {
    return ask('Potentially destructive or remote-execution command requires approval.');
  }
  if (POWERSHELL_IN_BASH_RE.test(command)) {
    return ask('PowerShell syntax is not executable in Git Bash; use Read/Glob/Grep or POSIX shell syntax.');
  }
  if (BACKTICK_RE.test(command)) {
    return ask('Potentially destructive or remote-execution command requires approval.');
  }
  const stripped = command.replace(/(?:^|\s)\d?>&\d+/g, ' ');
  if (/(^|[^0-9])>{1,2}/.test(stripped)) {
    return ask('Shell output redirection requires approval.');
  }
  const segments = splitSegments(command);
  if (!segments.length) return ask('Unparseable command requires approval.');
  for (const segment of segments) {
    const tokens = tokenize(segment);
    if (!tokens.length) return ask('Unparseable command requires approval.');
    let index = 0;
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
    const binary = baseBinary(tokens[index]);
    const args = tokens.slice(index + 1);
    if (!binary) return ask('Unparseable command requires approval.');
    if (binary === 'cd') {
      if (args.length > 1) return ask('Complex cd command requires approval.');
      const target = args.length ? resolveWithinRoot(workspaceRoot, currentCwd, args[0]) : resolveWithinRoot(workspaceRoot, currentCwd, workspaceRoot);
      if (!target) return ask('Changing outside the workspace requires approval.');
      currentCwd = target;
      continue;
    }
    if (['rm', 'rmdir', 'del', 'rd', 'erase', 'remove-item'].includes(binary)) {
      const decision = deleteDecision(tokens.slice(index), currentCwd, workspaceRoot);
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (binary === 'sed') {
      const decision = sedDecision(args, currentCwd, workspaceRoot, readRoots);
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (binary === 'findstr') {
      const decision = findstrDecision(args, currentCwd, workspaceRoot, readRoots);
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (binary === 'find') {
      const decision = findDecision(args, currentCwd, readRoots);
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (!ALLOW_BINARIES.has(binary)) {
      return ask(`Command "${binary}" is not in the OpenBridge auto-safe allowlist.`);
    }
    const inline = inlineCodeDecision(binary, args);
    if (inline) return inline;
    if (binary === 'git') {
      const decision = gitDecision(tokens.slice(index));
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (binary === 'curl') {
      const decision = curlDecision(tokens.slice(index));
      if (decision.hookSpecificOutput.permissionDecision !== 'allow') return decision;
      continue;
    }
    if (['ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'stat', 'du', 'df', 'file', 'diff', 'comm', 'sort', 'uniq', 'cut', 'tr'].includes(binary)) {
      const readOnlyDecision = readOnlyPathDecision(binary, args, currentCwd, readRoots);
      if (readOnlyDecision) return readOnlyDecision;
    }
  }
  return allow('Routine development command.');
}

function fileDecision(payload) {
  const input = payload?.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const cwd = payload?.cwd || process.cwd();
  const workspaceRoot = findWorkspaceRoot(cwd, payload?.env);
  const readRoots = readRootsFor(workspaceRoot, payload?.env);
  const pathValue = input.file_path || input.path || input.notebook_path || input.target_file;
  const tool = String(payload?.tool_name || '');
  const readOnlyTool = tool === 'Read' || tool === 'Glob' || tool === 'Grep';
  if (readOnlyTool) {
    if (!pathValue) return tool === 'Glob' || tool === 'Grep' ? allow('Workspace search is routine.') : ask('Read path is required.');
    if (resolveWithinReadRoots(readRoots, cwd, pathValue)) return allow('Read-only file inspection is routine.');
    return ask('File operations outside allowed read roots require approval.');
  }
  if (pathValue && isWithinClaudeSkills(cwd, pathValue, payload?.env)) {
    return ask('Writing or editing Claude skill files requires approval.');
  }
  if (pathValue && resolveWithinRoot(workspaceRoot, cwd, pathValue) && !isSecretPath(resolveWithinRoot(workspaceRoot, cwd, pathValue))) {
    return allow('Workspace file operation is routine.');
  }
  return ask('File operations outside the workspace require approval.');
}

function decide(payload) {
  const tool = String(payload?.tool_name || '');
  if (tool === 'Bash') return bashDecision(payload);
  if (['Edit', 'Write', 'MultiEdit', 'Read', 'Glob', 'Grep'].includes(tool)) return fileDecision(payload);
  if (tool === 'WebFetch') {
    const url = String(payload?.tool_input?.url || '');
    return /^https?:\/\//i.test(url) ? allow('Read-only web fetch is routine.') : ask('Only http(s) web fetches are auto-approved.');
  }
  if (tool === 'AskUserQuestion') return ask('Clarifying questions remain interactive.');
  return ask(`Tool "${tool || 'unknown'}" requires approval.`);
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(`${JSON.stringify(ask('Malformed hook input requires approval.'))}\n`);
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(decide(payload))}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(ask('Hook policy error requires approval.'))}\n`);
  }
}

if (process.argv[1] && process.argv[1].endsWith('permission-hook.js')) main();

export { baseBinary, bashDecision, decide, insideWorkspace, splitSegments, tokenize };

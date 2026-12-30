# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |
| < 0.3 | No |

OpenBridge is pre-1.0. Security fixes land on the latest release line.

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private vulnerability reporting:

<https://github.com/d-kavinraja/openbridge/security/advisories/new>

Include:

- affected version (`openbridge --version`, `node --version`)
- operating system and shell
- a minimal reproduction, including the exact command
- observed impact (credential exposure, command execution, denial of service,
  screen corruption, etc.)
- any suggested fix or mitigation

Please redact API keys, tokens, `auth.json` contents, email addresses, and full
home-directory paths. We will acknowledge the report, investigate, and coordinate
a fix and disclosure. Do not test against systems you do not own or have
permission to test.

## Threat model

OpenBridge runs locally and bridges two local CLIs. It is not a hosted service.

### What OpenBridge handles

- Reads OpenCode configuration and credentials (`auth.json`, `opencode.json[c]`,
  provider environment variables) to make requests the user already authorized.
- Starts an HTTP server bound to `127.0.0.1` on an OS-assigned port.
- Starts an in-process loopback MCP tool bridge for `opencode serve` models so
  Claude Code's declared tools can be returned as tool calls without executing
  them inside OpenCode.
- Spawns the `claude` executable and, when needed, `opencode serve`.
- Writes session model pins to `~/.cache/openbridge/state.json` (honours
  `XDG_CACHE_HOME`). This file contains session ids and model ids, **not**
  credentials.

### What OpenBridge does not do

- No telemetry, analytics, or phone-home endpoint.
- No credential upload, sync, or remote storage.
- No listening on `0.0.0.0` or a public interface.
- No shell interpolation of model ids, paths, or prompts.
- No modification of your normal `claude` configuration or OpenCode auth files.

### Trust boundaries

- **Provider responses are untrusted.** Text, tool arguments, and streaming
  frames are parsed defensively. Tool-call JSON is repaired before it reaches
  Claude Code; malformed input must produce an error, not code execution.
- **The local loopback proxy enforces a per-launch token plus `Host`/`Origin`/`Content-Type` checks.**
  It binds only to `127.0.0.1` and lives only for the child process. On each
  CLI launch, OpenBridge generates a 256-bit random token, passes it to
  `claude` via `ANTHROPIC_AUTH_TOKEN`, and requires it (constant-time via
  `Authorization: Bearer` or `x-api-key`) before reading request bodies on
  `/v1/messages` and `/v1/messages/count_tokens`. Requests carrying an `Origin`
  header or a non-loopback `Host` header are rejected with `403`, and non-JSON
  `Content-Type` values on those POST endpoints are rejected with `415`.
  `/healthz`, `/v1/models`, and `/openbridge/context` remain unauthenticated on
  loopback (still subject to `Host`/`Origin` checks). Do not expose the port
  through a tunnel or reverse proxy.
- **The MCP tool bridge is loopback-only, authenticated and metadata-scoped.** Its
  in-process HTTP server binds `127.0.0.1` for the life of the proxy, publishes only the
  Claude Code tools declared for the active turn, never executes a tool itself,
  scopes `tools/list`/`tools/call` by OpenCode `ai.opencode/sessionID` metadata,
  binds detach to the active registration, and caps pending calls per session.
  Every request needs the bridge's own 256-bit random token (constant-time
  `Authorization: Bearer` check, `401` otherwise), created per launch and passed
  only to the `opencode serve` child in `OPENCODE_CONFIG_CONTENT`. Any `Origin`
  header or a non-loopback `Host` is refused with `403`, and a non-JSON POST with
  `415`, before the body is read. A process that can read the environment of the
  serve child can still read the token.
- **OpenCode built-in tools ask, and OpenBridge rejects.** Sessions are created
  with rules that deny `execute` and `question`, allow only `openbridge_*` and
  leave the other built-in tools at `ask`; the plain-session fallback gets the
  same rules. OpenBridge rejects each request. If it cannot read the list of
  pending requests (three checks in a row, or one `401`/`403`/`404`), it stops the
  run and deletes the session instead of accepting an answer.
- **The child process is trusted.** `claude` comes from `PATH`, `CLAUDE_PATH`, or
  a standard npm install. A malicious executable earlier on `PATH` is outside the
  model; verify your `PATH` if you are in a shared environment.

### Credential handling

- Credentials are read at startup and held in memory for the life of the
  process.
- `--verbose` logs routing and translation metadata. It must never print
  credential values; report it if you see one.
- Log lines and error responses written by OpenBridge pass through
  `src/redact.js`: URL userinfo, query values and fragments, key-like URL path
  segments, known key formats and `Bearer`/`Basic` or `name: value` secrets
  that are long enough to look like a key become `***`, and upstream error text
  is cut at 1000 characters. Short passwords and keys in an unknown format can
  still slip through, and a native stream is relayed as received, so read a log
  before you share it.
- `--log-requests` is off by default. Its entries are built from a fixed list of
  fields in `src/request-trace.js`: provider and model ids, known endpoint
  paths, status codes, timings, byte counts and token counts. Prompts, tool data,
  headers, query strings and upstream error text are never written. A model id
  is written as the client asked for it, with known key formats masked and
  anything that is not shaped like an id replaced by `***`. The file is created
  owner-only on POSIX and is never rotated or uploaded.
- The isolated Claude Code settings file contains the local proxy token, not
  provider keys.
- Never paste `auth.json` or `opencode.json` into an issue. Redact model ids and
  provider names only if they are sensitive to you.

## Hardening recommendations

- Keep Node.js and both CLIs current.
- Run OpenBridge as your normal user; do not run it as root/Administrator.
- Do not set `HTTP_PROXY`/`HTTPS_PROXY` to a third-party proxy for loopback;
  add `NO_PROXY=127.0.0.1,localhost`.
- Review `opencode auth list` and remove providers you no longer use.
- On shared machines, protect your home directory and the OpenCode config files.

## Scope

In scope:

- credential disclosure or leakage
- command injection through arguments, model ids, paths, or config values
- local proxy authentication/authorization bypass
- denial of service that survives the child process
- dependency or supply-chain issues in released artifacts

Out of scope:

- vulnerabilities in OpenCode, Claude Code, Node.js, or a model provider
- a malicious local user with the same OS account
- prompt-injection content produced by a model
- issues that require exposing the loopback proxy to a network

## Release integrity

Release tarballs are built from tagged commits by the release workflow and
attached to GitHub Releases. npm registry publishing is currently disabled, so
releases are distributed through GitHub Releases and the repository only. The
tarball contains only `bin/`, `src/`, `README.md`, `LICENSE`, and `package.json`;
verify with `npm run pack:check`. Workflow actions are pinned to full commit
SHAs with version comments, so releases are built with supply-chain-hardened
action references.

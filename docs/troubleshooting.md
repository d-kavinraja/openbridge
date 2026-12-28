# Troubleshooting

Start with the three commands that answer most questions:

```bash
openbridge --version
openbridge --list            # connected providers + chat-capable models
openbridge --verbose claude  # routing/translation logs on stderr
```

`--list` never starts Claude Code, so it is safe to run anywhere. `--verbose`
never writes to stdout, so it will not corrupt a `claude -p` pipeline.

## "No connected providers"

OpenBridge reads the providers OpenCode already knows about. Connect one first:

```bash
opencode auth login
openbridge --list
```

A provider environment variable also counts, for example:

```bash
# macOS / Linux (sh / bash / zsh)
OPENROUTER_API_KEY=sk-or-... openbridge --list
```

```powershell
# Windows PowerShell
$env:OPENROUTER_API_KEY = "sk-or-..."
openbridge --list
```

If `opencode` itself is missing, install it with `npm i -g opencode-ai`.

When the local OpenCode service is running, OpenBridge hides providers with no
enabled models (for example an empty `console-*` server or `opencode-go` when
the workspace has no OpenCode Go entitlement).

## Invalid `opencode.json` or `opencode.jsonc`

A malformed global or project config is reported instead of being silently
ignored. Check the file named in the warning, fix its JSON/JSONC syntax, and
rerun diagnostics:

```bash
openbridge doctor
openbridge doctor --json
openbridge --list
```

Valid config files continue to load and merge; the invalid file is excluded
until it can be parsed. JSONC comments and trailing commas are supported.

## Serve tool bridge stays disabled

When `OPENCODE_CONFIG_CONTENT` cannot be parsed as JSON or is not a JSON
object, the native MCP tool bridge is skipped for that run. The bridge logs
`[openbridge] serve tool bridge disabled: <reason>` (visible with `--verbose`),
where the reason is `OPENCODE_CONFIG_CONTENT is not valid JSON` or
`OPENCODE_CONFIG_CONTENT is not a JSON object`. The prompt-tag
`<openbridge_tool_call>` tool fallback still applies, so the model can call
tools through the text prompt instead of the MCP bridge.

## A provider is not connected or is disabled

`openbridge --list --provider <id>` lists only that provider. If the ID is
unknown, disconnected, or disabled in OpenCode, the command exits with status
1 and prints the connected provider IDs to stderr. Run `openbridge --list`
without the filter to see the full catalog.

## Cannot resolve a model override

OpenBridge exits with status 1 if an explicit primary or Haiku model is
unavailable at launch or on resume. Check `--model` (`-m`) and `--haiku-model`
before the `claude` subcommand. Each flag takes priority over its respective
`OPENBRIDGE_MODEL` or `OPENBRIDGE_HAIKU_MODEL` setting. Arguments after
`claude` go directly to Claude Code.

Run `openbridge --list` to see available IDs even with a stale environment
setting. Check the spelling, alias target and `--provider` filter. Reconnect
a missing provider with `opencode auth login`, or remove the override to use
automatic selection.

## 401 or 403 from a provider

The credential is missing, expired, or revoked. OpenBridge prefers active
credentials from the live OpenCode service (`/api/credential`) or OpenCode's
SQLite store over stale `auth.json` entries, so an old inactive key should not
win — but if the provider still rejects the request:

1. Refresh it: `opencode auth login`.
2. Confirm the model is visible: `openbridge --list`.
3. Start on a different provider while you fix it:
   `openbridge --provider <name> claude`.

During a session, a 401/403 is handled silently: the proxy invalidates the
affected credential- or model-scoped route for a short TTL (60 seconds by
default), fails over to a working route, and rewrites the session pin to the
route that actually answered. A successful response clears the invalidation
early; otherwise the route becomes retryable after the TTL expires. Background
failures never print over the Claude Code screen.

If a stale pin still points at the dead provider after a restart, one successful
failover heals it. To clear all pins manually:

```bash
# macOS / Linux
rm ~/.cache/openbridge/state.json

# Windows PowerShell
Remove-Item "$env:USERPROFILE\.cache\openbridge\state.json"
```

`XDG_CACHE_HOME` changes the location when set.

## An API key or Node preload is missing inside Claude Code

OpenBridge does not pass the keys of its built-in providers (for example
`OPENAI_API_KEY` or `OPENROUTER_API_KEY`) to Claude Code, and it removes flags
such as `--require` and `--import` from `NODE_OPTIONS`. If a command or MCP
server that Claude Code runs needs one of them, set it under `env` in Claude
Code's own `~/.claude/settings.json`.

## `/model` list is empty

Claude Code only discovers gateway models when it is launched **through**
OpenBridge:

```bash
openbridge claude
```

If you exported `ANTHROPIC_BASE_URL` by hand, or launched `claude` directly, the
proxy is not there and `/model` cannot list anything. Check that the session was
started by OpenBridge, not by a shell alias that bypasses it.

## A model is missing from `--list`

- Run `openbridge --list --verbose` to see the live service URL/version. The
  live catalog comes from `GET /api/model`, `/api/provider`, and
  `/api/credential`, cached for 5 minutes; `openbridge --refresh --list` forces
  a fresh read.
- Live names and presence are authoritative: disabled models, 0-model providers,
  and unentitled providers (`opencode-go` without a Go workspace) are hidden
  even if an old `~/.cache/opencode/models.json` or `opencode models` output
  still lists them.
- Offline fallback: if the OpenCode service is unreachable (or
  `OPENBRIDGE_LIVE_CATALOG=0` is set), OpenBridge warns and falls back to
  `opencode models` + provider `/models` + cache. `--refresh` also refreshes
  `opencode models` in that mode.
- Some providers only expose chat models through `/models`; OpenBridge filters
  out embedding, image, and audio-only ids, and hides third-party providers
  whose wire protocol (`openai-responses`, `google-interactions`) cannot be
  called directly.
- A model disabled in `opencode.json` will not appear.

## "Auto mode can't check actions in this session"

Claude Code prints this banner when Auto Mode is enabled (`auto mode on`) on a
non-Claude or non-Anthropic lane:

```text
Auto mode can't check actions in this session. Its safety check runs on the server, and your requests go through 127.0.0.1:<port>, which doesn't pass it through. Actions that need the check now ask for your approval. To work without these prompts, use another permission mode (shift+tab to switch). To use auto mode, use a Claude model and ask whoever runs 127.0.0.1:<port> to pass Claude Code's server-side safety check through: https://code.claude.com/docs/en/llm-gateway-protocol#feature-pass-through
```

Cause: Claude Code's Auto Mode attaches a `safeguards` body object and an
`anthropic-beta: dangerous-tool-use-…` / `evaluate-safeguards-…` header to the
`/v1/messages` turn and expects Anthropic's server-side `safeguard_results`
verdict in the response. `opencode serve` models (`opencode`, `opencode-go`,
`console-*`) and third-party OpenAI-compatible lanes cannot run Anthropic's
server-side classifier, so OpenBridge drops those fields instead of failing
with a 400 or fabricating `safeguard_results`. When `--verbose` is active (or
when running non-interactively), OpenBridge logs a once-per-launch warning on the
first Auto Mode request.

OpenBridge's safe launch profile: on non-Claude/native-unavailable lanes,
OpenBridge adds `permissions.defaultMode: "acceptEdits"` and
`permissions.disableAutoMode: "disable"` to its isolated per-launch
`--settings` file, and wires the bundled `PreToolUse` policy hook. Routine
in-workspace edits and development Bash commands (including chained
`cd ... && ...` and read-only `curl`) are auto-approved; risky or uncertain
commands still ask. It does not touch your user settings or hooks and never
silently enables `bypassPermissions`.

Explicit opt-in options:

- `--allow-tool '<rule>'` (repeatable) or `OPENBRIDGE_ALLOWED_TOOLS` (comma/newline/JSON)
  adds Claude Code permission allow rules (for example `Bash(npm test:*)`).
- `--permission-mode <auto-safe|acceptEdits|default|manual|plan|auto|dontAsk|bypassPermissions>`
  (before `claude`) or `OPENBRIDGE_PERMISSION_MODE` overrides the safe default.
  `default` maps to Claude's `manual` mode; `default`/`manual` disables the
  auto-safe hook and keeps standard per-action approvals; `bypassPermissions`
  and Claude's own `--dangerously-skip-permissions` are explicit opt-ins only
  and print a warning. Inline code execution (`node -e`, `python -c`),
  workspace-root or broad deletes, and `git push`/destructive history commands
  still prompt.
- Claude's own flags after `claude` (for example
  `openbridge claude --permission-mode plan`) are still forwarded untouched and
  take precedence over `--settings`.
- Switch to a Claude model on a connected `anthropic` provider with a real
  Anthropic API key — OpenBridge's native relay passes `anthropic-*` headers,
  `safeguards`, and `safeguard_results` through unchanged.

If a mid-session `/model` switch lands on a non-Claude/non-native model, Auto
Mode remains unavailable there; the session keeps the launch permission mode.

## "Claude Code CLI not found"

Install it, or point OpenBridge at the executable:

```bash
npm i -g @anthropic-ai/claude-code
# or (macOS / Linux)
CLAUDE_PATH=/absolute/path/to/claude openbridge claude
```

```powershell
# Windows PowerShell
$env:CLAUDE_PATH = "C:\path\to\claude.exe"
openbridge claude
```

On Windows the executable is usually `claude.exe` or a `claude.cmd` shim on
`PATH`. OpenBridge resolves extensionless shims automatically.

## Node.js version

OpenBridge requires **Node.js 20 or newer**:

```bash
node --version
```

Node 18 is end-of-life and is not supported. Upgrade with your package manager,
`nvm`, `fnm`, or the installer from [nodejs.org](https://nodejs.org).

Reading OpenCode's `opencode.db` SQLite credential store offline requires
`node:sqlite` (**Node.js 22.5+**). On Node 20–22.4, OpenBridge still works with
the live OpenCode service, `auth.json`, or provider environment variables, and
`openbridge doctor` warns if `opencode.db` cannot be read offline.

## Windows: PowerShell, shims, and DEP0190

- Use PowerShell 7 or Windows PowerShell 5.1; both work.
- OpenBridge never spawns with `shell: true` and an args array, so Node's
  `DEP0190` warning should not appear. If a third-party wrapper prints it, it is
  coming from that wrapper, not from `bin/cli.js` or `src/spawn.js`.
- If `openbridge` is not recognized, the global npm bin directory is not on
  `PATH`. Run `npm config get prefix` and add its `bin`/root directory to `PATH`.
- `npm link --force` may require an elevated shell on Windows;
  `npx github:d-kavinraja/openbridge claude` avoids the global install entirely.

## Resume does not restore the model

Use the terminal entry point:

```bash
openbridge claude --resume
openbridge claude -r <session-id>
```

Claude Code's in-session `/resume` uses a background daemon that does not inherit
OpenBridge's gateway environment, so it cannot restore the model. A fresh
session starts on your saved `/model` preference when available, then the
configured default; resuming a bridged session restores that session's own
`/model` pick.

If a pick is not restored:

- Confirm the session was started through OpenBridge.
- Check `~/.cache/openbridge/state.json` exists and is writable.
- Run with `--verbose` and look for `state`/`session` routing lines.
- Remember only the 100 most recent sessions are retained.

## Free models fail, return 429, or give a short answer

OpenCode-managed providers (`opencode` free models, `console-*`, and entitled
`opencode-go`) run through the local `opencode serve` session API. There is no
keyless public lane.

- **Genuine 429 / quota refusal** — the error includes `retry-after` (integer
  seconds), `x-should-retry: false`, and a human-readable reset time. Try another
  live free model or a connected provider via `/model`. OpenBridge no longer
  sends deny-all session permissions (which caused a false 429 on free models).
- **Reasoning settings** — Choose a listed variant in `/model` or append
  `#high` to a model ID that advertises `high`. An unsupported variant returns
  HTTP 400 with the available names. Run with `--verbose` to see a warning
  when OpenBridge cannot apply a requested effort or thinking setting.
- **Tool calls** — `opencode serve` models use the structured MCP tool bridge
  (`mcp.servers.openbridge`, merged into `OPENCODE_CONFIG_CONTENT`) when the
  installed OpenCode supports V2 MCP servers and custom agents; Claude Code's
  tools are published through the bridge and calls come back as native
  `tool_use` blocks. Free `opencode` models and older/injected serve setups use
  the prompt fallback: Claude Code's tool definitions and full conversation
  history are serialized into the serve prompt, and tagged
  `<openbridge_tool_call>` replies become native `tool_use` blocks. If a tag
  is malformed, incomplete or exceeds 262,144 characters, OpenBridge skips
  the call. Retry with a smaller input or a model that supports the native
  tool bridge. The newest user turn and instruction reminders are preserved.
  When the budget is tight,
  tool schemas and older turns are compressed first. If a model tries to call
  an OpenCode built-in tool instead, the permission is auto-rejected and
  reported as `SERVE_PERMISSION_REJECTED`; raise
  `OPENBRIDGE_SERVE_PROMPT_MAX_CHARS` if a long transcript is being truncated.
  See [architecture.md](architecture.md#upstream-selection).
- **Stalled `opencode serve` run** — a run that makes no progress before first
  output (default 5 minutes) or stops progressing mid-stream (default 3
  minutes) fails with `SERVE_STALLED` instead of hanging; the outer
  `OPENBRIDGE_SERVE_TIMEOUT_MS` (default 15 minutes) still bounds the whole run.
  Tune with `OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS` and
  `OPENBRIDGE_SERVE_STALL_TIMEOUT_MS`; a pre-header error is a non-retryable
  504, and after headers a non-retryable SSE error closes cleanly with
  `message_stop`.
- **Truncated foreground stream** — retried once through `opencode serve`; if
  that also fails you get one structured error instead of a half answer.
- **Background/alias requests** — buffered, so a dropped stream cannot inject a
  partial sentence into the TUI.
- **`opencode serve` cannot start** — it needs the OpenCode binary that discovery
  already found. The error includes the underlying reason.
- **Lingering `opencode` process after shutdown or timeout** — OpenBridge kills
  the whole child tree: POSIX sends `SIGTERM` to the process group and escalates
  to `SIGKILL` after a short grace period; Windows uses `taskkill /T /F` (with a
  `child.kill` fallback). Pending serve starts are aborted and awaited for a
  bounded time, so a late server is closed instead of left running.
- **Offline catalog** — set `OPENBRIDGE_LIVE_CATALOG=0` to skip the live service
  catalog and use the offline fallback explicitly; the same fallback runs with a
  warning when the service is unreachable.
- **Series of requests after a model/provider change** — run
  `openbridge --refresh --list` to bypass the 5-minute live catalog cache and
  `opencode models` cache.

## Context window stuck at 32.8k

Symptoms:

- Claude Code shows `Prompt is too long` immediately after `/clear`,
  `/model`, or a large skill prompt, sometimes with `automatic compaction
  failed`; no request reaches OpenBridge.
- `/context` shows a window of `32.8k`, `Autocompact buffer 33k (100.7%)`, and no
  free space, even though the selected model's real context window (for example
  Iceman 262,144 or Savant 4,194,304) is much larger.

Cause: Claude Code fixes the context window when the process starts. A launch
window of 32768 tokens displays as 32.8k; Claude Code's ~33k auto-compaction
reserve then consumes the entire window, so prompts are rejected locally before
OpenBridge receives an HTTP request. `/clear` clears conversation history,
`/model` only changes the request model, and resume does not rewrite the
launch window.

Recovery:

1. Exit the affected Claude Code session completely, then start a new
   `openbridge claude` process. Do not rely on `/clear`, `/model`, or resume to
   change an already-running process's window.
2. Run `/context` in the new session and verify the effective window has free
   space and the autocompact buffer is not at 100%. For example, corrected
   unpinned Iceman launches show 200k with ~156k free space.
3. Unpinned launches use the narrowest usable chat-model window in the launch
   provider's catalog, skipping windows at or below Claude Code's ~33k reserve.
   Use `openbridge -m <provider>/<model> claude` (OpenBridge flags before
   `claude`) to lock that model's exact window; verify with `/context`
   afterwards. `OPENBRIDGE_CONTEXT_OWN_WINDOW=1` opts an unpinned launch into the
   model's own live window when you accept the switch tradeoff.
4. Avoid launching models whose actual window is at or below ~33k with Claude
   Code. OpenBridge prints a compatibility warning when the selected window
   cannot leave usable input space; if the launch model itself is small, its
   exact truthful window is kept rather than inflated.
5. Run with `--verbose` to see the startup line
   `[openbridge] context selection: request=... window=... mode=... verify=/context`.
   If an old session still shows 32.8k, it was started before the upgrade or
   inherited an old launch window; start a fresh process.

### Live `statusLine` vs built-in `/context`

- Claude Code reads `CLAUDE_CODE_MAX_CONTEXT_TOKENS` at process launch, so a
  mid-session `/model` switch changes the request model but leaves the built-in
  `/context` denominator on the launch value. The live `statusLine` shows the
  selected model's true catalog window and marks the difference with
  `[≠launch:... → /context stale]`; this statusLine behavior is covered in
  #180.
- After `/clear`, built-in `/context` still shows Claude Code's local system
  prompt, tools, skills, and slash-command baseline (roughly `11.5k–11.6k`).
  That is local accounting, not leaked history; the baseline reporting is
  covered in #181. Before the first
  completed turn the `statusLine` uses Claude Code's stdin `current_usage` /
  `total_input_tokens` and marks it `[pre-turn]` instead of showing a zero
  tracker baseline.
- To refresh the built-in `/context` denominator, start a fresh process with
  the model you want: `openbridge -m <provider>/<model> claude --resume
  <session-id>`.
- An existing custom `statusLine` from user settings or project
  `.claude/settings.json` / `.claude/settings.local.json` is preserved; use
  `OPENBRIDGE_STATUSLINE_OVERRIDE=1` to opt in to OpenBridge's status line or
  `OPENBRIDGE_DISABLE_STATUSLINE=1` to skip installing it.
- The pre-flight context guard blocks known-limit requests above
  `limit - OPENBRIDGE_CONTEXT_RESERVE_TOKENS` and reports that effective budget
  in the 400 error. Set `OPENBRIDGE_CONTEXT_GUARD=0` to disable the guard;
  unknown limits pass through by default. Own-window default evaluation is
  tracked in issue #182.

## Slow startup

When the live OpenCode service is reachable, preflight reads its catalog from the
local service (cached for 5 minutes) and skips `opencode models`. Offline
fallback runs `opencode models`, which may contact provider endpoints.

- Lower the per-provider `/models` timeout:
  ```bash
  # macOS / Linux
  OPENBRIDGE_SYNC_TIMEOUT_MS=1000 openbridge claude
  ```
  ```powershell
  # Windows PowerShell
  $env:OPENBRIDGE_SYNC_TIMEOUT_MS = "1000"
  openbridge claude
  ```
- Use `--refresh` only when you actually need a fresh catalog; it is slower.
- A VPN or corporate proxy can add latency to provider requests.

## Garbled screen, missing colors, or ANSI noise

- Set `NO_COLOR=1` (standard) or `OPENBRIDGE_NO_UI=1` to disable the animated
  preflight.
- Non-TTY streams and `claude -p` print mode automatically use the plain path.
- If output looks wrong only inside an IDE terminal, try a real terminal first;
  some IDE panels do not implement cursor-up/restore sequences.
- Do not pipe `openbridge claude` through `tee` or another wrapper that changes
  TTY detection unless you want the plain, non-animated path.

## Ports, firewalls, and localhost

The proxy binds to `127.0.0.1` on an OS-assigned port (never a fixed port). It is
not reachable from other machines. If Claude Code cannot reach it:

- Check that a local firewall/security tool is not blocking loopback traffic.
- Make sure `HTTP_PROXY`/`HTTPS_PROXY` do not force `127.0.0.1` through a remote
  proxy. Add `NO_PROXY=127.0.0.1,localhost` if needed.
- Re-run with `--verbose` to see the bound address and routing decisions.

## Run diagnostics with `openbridge doctor`

Use `openbridge doctor` for a non-launching check of Node.js, OpenCode, Claude
CLI, connected providers/credentials, state/cache health, and local proxy bind
ability. Add `--json` for scripts or `--probe` to optionally test provider
catalogs. Secrets and environment values are redacted, including URL userinfo,
query values, fragments and key-like path segments; an override that is not a
valid URL is shown as `[invalid URL]`. Failures (not warnings) exit non-zero.

```bash
openbridge doctor
openbridge doctor --json
```

## Collecting a useful bug report

Please include:

```bash
openbridge --version
openbridge doctor --json
node --version
opencode --version
claude --version
openbridge --list
openbridge --verbose claude   # reproduce, then copy the stderr lines
```

Redact API keys, tokens, email addresses, and full home-directory paths. Never
paste the contents of `auth.json`. See [SECURITY.md](../SECURITY.md) for
vulnerability reports.

## Reset everything

OpenBridge stores no secrets, but you can remove its cache and start clean:

```bash
rm -rf ~/.cache/openbridge
```

On Windows:

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\openbridge"
```

Uninstall the CLI with `npm uninstall -g openbridge`. Your OpenCode credentials
and configuration are untouched.

## Universal bridge (`--source`)

| Message | What to do |
| --- | --- |
| `<name> CLI has reached its usage limit` | Wait for the plan's reset, or choose another `--source`. |
| `<name> CLI has no remaining credit` | Add credit or update billing for that CLI, or choose another `--source`. |
| `<name> CLI is not signed in` | Run that CLI once on its own and sign in. |
| `<name> CLI does not support the options that keep its own tools off` | Update that CLI. OpenBridge will not run it without them. |
| `prompt is too long` | Compact or start a new chat. AGY as the client cannot be told the model's limit, so it does not compact by itself. |
| AGY prints `no output produced` in `--print` mode | The model asked to run a command and AGY cannot ask you in that mode. Use it interactively, or allow the command in AGY's settings. |
| `<name> CLI not found on PATH` | Install it, or set the matching path variable: `CLAUDE_PATH`, `CODEX_PATH`, `AGY_PATH`, `GEMINI_PATH`, `AIDER_PATH`, or `OPENCODE_PATH`. |

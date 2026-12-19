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

During a session, a 401/403 is handled silently: the proxy marks that provider
invalid for the rest of the process, fails over to a working route, and rewrites
the session pin to the route that actually answered. Background failures never
print over the Claude Code screen.

If a stale pin still points at the dead provider after a restart, one successful
failover heals it. To clear all pins manually:

```bash
# macOS / Linux
rm ~/.cache/openbridge/state.json

# Windows PowerShell
Remove-Item "$env:USERPROFILE\.cache\openbridge\state.json"
```

`XDG_CACHE_HOME` changes the location when set.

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
OpenBridge's gateway environment, so it cannot restore the model. A fresh session
always starts on the configured default by design; only resuming a bridged
session restores its `/model` pick.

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
- **Tool calls** — Claude Code's tool definitions and full conversation history
  are serialized into the serve prompt, and tagged `<openbridge_tool_call>`
  replies become native `tool_use` blocks. If a model tries to call an OpenCode
  built-in tool instead, the permission is auto-rejected and reported as
  `SERVE_PERMISSION_REJECTED`; raise `OPENBRIDGE_SERVE_PROMPT_MAX_CHARS` if a
  long transcript is being truncated (older turns are dropped first).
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
catalogs. Secrets and environment values are redacted; failures (not warnings)
exit non-zero.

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

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-light.svg">
  <img src="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg" alt="openbridge — Zero-Config Multi-Provider Gateway for Claude Code" width="560">
</picture>

**Every coding client. Your connected models.**

Zero config. Zero runtime dependencies. Zero keys to paste.

[![Release](https://img.shields.io/github/v/release/d-kavinraja/openbridge?color=0066ff&label=release)](https://github.com/d-kavinraja/openbridge/releases)
[![CI](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A520-0f172a?logo=node.js&logoColor=0066ff)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-0066ff.svg)](LICENSE)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-d97757.svg)](#design-constraints)

[Website](https://d-kavinraja.github.io/openbridge/) · [Installation](docs/installation.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

</div>

---

OpenBridge starts a small local proxy, points your client at it, and tears it down
when the client exits. Every provider you already connected in **OpenCode** —
including the free OpenCode Zen tier — shows up in `/model`, and each session
remembers its own pick. Claude Code is the default client; `--source` pairs any
supported client with any signed-in CLI, API key, or local server instead (see
[Use any client with any signed-in CLI](#use-any-client-with-any-signed-in-cli)).

There is no account, no key to paste, no second config file, and no daemon left
behind. It reads the setup you already have.

<br>

<div align="center">
  <img src="assets/demo.gif" alt="OpenBridge white-theme launch demo: installing openbridge globally, discovering connected OpenCode providers with openbridge --list, launching Claude Code, switching models live with /model, and streaming a routed reply through the local zero-config gateway" width="860">
</div>

<p align="center">
  <a href="assets/openbridge-launch-demo.mp4"><b>▶ Watch the narrated 1080p launch demo (MP4, 18s)</b></a>
</p>

<br>

## Contents

[Quick start](#quick-start) ·
[What it gives you](#what-it-gives-you) ·
[Usage](#usage) ·
[CLI](#cli) ·
[How it works](#how-it-works) ·
[Use any client with any signed-in CLI](#use-any-client-with-any-signed-in-cli) ·
[Environment variables](#environment-variables) ·
[Local API](#local-api) ·
[Design constraints](#design-constraints) ·
[Troubleshooting](#troubleshooting) ·
[Development](#development) ·
[Contributors](#contributors) ·
[License](#license)

## Quick start

Requires **Node.js 20+** (22.5+ recommended for offline `opencode.db` SQLite credential discovery), an OpenCode CLI that is signed in, and the client CLI you launch (Claude Code by default).

```bash
# 1. one-time: connect at least one provider
opencode auth login

# 2. run Claude Code through OpenBridge — no installation needed
npx github:d-kavinraja/openbridge claude
```

OpenBridge releases are attached to GitHub Releases. npm registry publishing is
currently disabled, so use the `github:` spec above to run directly from the
repository.

Then type `/model` inside Claude Code to switch providers mid-conversation.

### Install lifecycle: check, update, uninstall

The full guide — including the local-clone workflow — lives in
[docs/installation.md](docs/installation.md). The short version:

**Try without installing (`npx`)**

```bash
npx github:d-kavinraja/openbridge claude      # run the latest GitHub version, nothing installed
npx github:d-kavinraja/openbridge --list      # list providers/models without installing
npx github:d-kavinraja/openbridge --version   # check the version npx would run
```

**Install globally (`npm`, from GitHub)**

```bash
npm install -g github:d-kavinraja/openbridge  # install
openbridge claude                             # start bridged Claude Code from anywhere
openbridge --version                          # check the CLI version you run
npm list -g openbridge                        # check the globally installed package
npm install -g github:d-kavinraja/openbridge  # update (reinstalls the latest GitHub version)
npm uninstall -g openbridge                   # uninstall cleanly
```

**Run from a local clone (source setup)**

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install
npm link --force                  # puts `openbridge` on your PATH
openbridge --version              # verify the source install
openbridge --list
openbridge claude
```

Update the clone with `git pull origin main && npm install && npm link --force`;
remove it with `npm unlink -g openbridge` and deleting the folder.
`npm link --force` may need `sudo` on macOS/Linux and an elevated shell on
Windows. To also clear saved per-session model history, delete
`~/.cache/openbridge` (respects `XDG_CACHE_HOME`; on Windows,
`%USERPROFILE%\.cache\openbridge`).

### Prerequisites

| Requirement | Check | Install |
| --- | --- | --- |
| Node.js 20+ (22.5+ for offline `opencode.db`) | `node --version` | [nodejs.org](https://nodejs.org) or `winget install OpenJS.NodeJS` |
| OpenCode CLI, signed in | `opencode --version` | `npm i -g opencode-ai`, then `opencode auth login` |
| Claude Code CLI | `claude --version` | `npm i -g @anthropic-ai/claude-code` |

At least one provider must be connected in OpenCode (`opencode auth login`), or
through a provider env var such as `OPENROUTER_API_KEY`.

## What it gives you

| Capability | What it means |
| --- | --- |
| **Zero-config start** | Reads your active OpenCode credentials (live service/DB over stale `auth.json`), `opencode.json[c]` and the live OpenCode service catalog. Nothing to paste. |
| **Live `/model` switching** | The live chat-capable catalog — names and presence from `/api/model` — is served to Claude Code. |
| **Per-session memory** | A fresh session starts on your default; resuming a bridged session restores its own last pick. |
| **Silent failover** | A 401/403 invalidates the affected credential- or model-scoped route for a short TTL (60 seconds by default); the proxy reroutes to a working route, and a successful response or TTL expiry clears the invalidation and heals the session pin. |
| **Truncation recovery** | A foreground stream that dies mid-answer retries through a local `opencode serve` session. OpenCode-managed providers (`opencode`, `console-*`, entitled `opencode-go`) always run through that local runtime. |
| **Serve-lane continuity & tools** | OpenCode-managed models receive the full multi-turn transcript, system instructions, and Claude Code tool definitions, and return native tool calls. Long prompts keep the newest user turn and reminders, and stalled runs fail cleanly with a non-retryable error instead of hanging. |
| **Any client × any source** | Claude Code, Codex, Antigravity, OpenCode, Gemini CLI, or `serve` mode paired with OpenCode models, signed-in CLIs, API keys, or local servers via `--source`. See [Use any client with any signed-in CLI](#use-any-client-with-any-signed-in-cli). |
| **Reasoning variants** | Advertised serve-lane variants (for example `#high`) are listed in `/model` and pinned separately from the base model id; effort settings map to a matching variant or warn once per model. See [Reasoning variants](#reasoning-variants-for-opencode-serve-models). |
| **Safe to share** | Logs, error responses, and `openbridge doctor` output redact URL credentials and key-like tokens, and bound upstream error text — pasted diagnostics stay safe to share. |
| **Local by construction** | Binds `127.0.0.1` on an OS-assigned port and lives only as long as the child process. |

## Usage

```bash
openbridge claude                    # start Claude Code on your default model
openbridge claude -p "explain this repo"
openbridge claude --resume           # resume a bridged session and restore its model
openbridge claude -r <session-id>    # resume a specific session
```

Everything after `claude` is forwarded to the real binary untouched, so `-p`,
`--continue`, `--output-format json` and friends behave normally.

Pick a starting model or provider:

```bash
openbridge -m opencode/big-pickle claude        # explicit model
openbridge --provider nvidia claude             # start on another connected provider
openbridge --provider openrouter --list         # inspect that provider's models
openbridge doctor                               # diagnose prerequisites without launching Claude
openbridge doctor --json                        # machine-readable diagnostics
openbridge doctor --probe                       # optional provider catalog probe
```

Put model overrides before `claude`. OpenBridge checks the primary and Haiku
models against the connected catalog, including on resume. If a selection
fails, run `openbridge --list` and check the [model override guide](docs/troubleshooting.md#cannot-resolve-a-model-override).

### Switching models

Inside a running session, type `/model`. OpenBridge serves the whole
chat-capable catalog — not three tier slots — using ids like:

```
claude-code/opencode/big-pickle
claude-code/nvidia/meta/llama-3.3-70b-instruct
claude-code/console-freepi/deepseek-v4.1-flash
```

Models owned by OpenCode (`opencode`, `console-*`, and `opencode-go` only when
the live catalog shows an entitled workspace) run through the local `opencode
serve` runtime; third-party providers use their own credentials and wire
protocol. Requests are routed per model, so you can hop between providers
mid-conversation without restarting.

### Per-session model memory

- A **fresh** session starts on your saved `/model` preference, then the
  configured default (`opencode.json[c]` `"model"`), then a deterministic
  agent-friendly model from the highest-priority connected provider
  (code-completion-only models such as StarCoder are not chosen while a chat
  model is available). Explicit `--model`/`--haiku-model` overrides must resolve
  and take precedence over these defaults.
- Your `/model` choice is saved per Claude Code session in
  `~/.cache/openbridge/state.json` (honours `XDG_CACHE_HOME`), and resuming that
  session restores it — even if other sessions chose different models since.
  The latest explicit foreground choice is also stored as the preferred default
  for new sessions. Only the 100 most recent sessions are kept.
- A raw `<provider>/<model>` request (for example `google/gemini-2.5-pro`) runs on
  that model for that request even when the session has a usable saved pin, and
  does not replace the pin or update the preferred default for new sessions. If
  the saved pin is unusable, a successful explicit/failover route still heals it.
  Generic aliases such as `sonnet` or `haiku` still restore the pin.
- Modern Claude Code launches receive `ANTHROPIC_DEFAULT_MODEL` (never an
  implicit `ANTHROPIC_MODEL`) and an empty isolated `--settings` file, so
  Claude's own `/model` choice remains authoritative; `-m` remains an explicit
  per-launch lock. Launch context metadata is forwarded through
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (and `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for
  sub-1M routes) to avoid false 1M-context assumptions on small models. Unpinned
  launches use a usable provider floor that skips windows at or below Claude
  Code's ~33k auto-compaction reserve, and warn if the selected window is too
  small. `/clear`, `/model`, and resume cannot change a running process's
  window; see [context window stuck at 32.8k](docs/troubleshooting.md#context-window-stuck-at-328k).
- Session identity is resolved in order: explicit `x-openbridge-session-id`,
  `x-claude-session-id`, or `x-session-id` headers; then body
  `metadata.session_id` / `session_id` (or camelCase); then Claude
  `metadata.user_id` / `user_id` extraction patterns; then the
  `--resume <id>` / proxy session-id fallback. A malformed or conflicting explicit
  header is treated as an ephemeral session and never falls through to another
  session's saved pin; missing or ambiguous identity is ephemeral too.
- Temporary launch settings live in a dedicated per-launch directory under
  `~/.cache/openbridge/` (directory mode `0700`, `settings.json` mode `0600`
  where supported). They are removed on normal exit and signals, and stale
  entries older than 24 hours are swept at launch after crashes.
- Resume from your terminal (`openbridge claude --resume`). Claude Code's
  in-session `/resume` uses a background daemon that cannot reach the local
  proxy, so it will not restore the model.

### Find models by capability

```bash
openbridge --list --search flash --min-context 200000 --vision
openbridge --list --favorites --tools --reasoning
```

Search matches the served id, model name or provider without regard to case.
Combine filters to require every condition. The list shows reported token
limits and supported capabilities. Unknown values do not match a capability
filter. These filters only narrow the listing and never change the launch route.

The same search is available at
`GET /v1/models?q=flash&min_context=200000&vision=true`. Use `supports_tools`,
`vision` and `reasoning` with `true` or `false` to require a known value.
`min_context` is a positive integer token count. Filters apply before paging.
Rows can include `context_window`, `max_output_tokens`, `modalities`, `tools`,
`vision`, `reasoning` and provider pricing. Pricing uses the source's units.
A model explicitly excluded from routing stays out of this list.

### Favorite models

Pin frequently used models in `state.json` and manage them from the CLI:

```bash
openbridge favorites add google/gemini-2.5-flash
openbridge favorites list
openbridge --list --favorites
openbridge favorites remove google/gemini-2.5-flash
```

`pin` and `unpin` are aliases for `favorites add` and `favorites remove`.
Favorites are deduplicated case-insensitively and capped at 50 entries;
`pin` validates the target against the connected, routable catalog and reports
unknown models with a non-zero exit. `--list` marks favorites with `[favorite]`
and lists them first; `--favorites` filters `--list` to favorites only and exits
non-zero with a message when no favorite matches the current catalog. Set
`OPENBRIDGE_PREFER_FAVORITES=1` to make auto-selection prefer the first
routable favorite when no explicit model or configured default is present.
`GET /v1/models` exposes `is_favorite` and accepts `favorite=true|false`.
Favorites are written through the locked merge-preserving state helper, so
session pins and other top-level state keys are never erased.

### Local stats

Run `openbridge stats [--json] [--reset] [--since <24h|7d|YYYY-MM-DD|all>]` to inspect local per-provider/model attempt counts, real vs estimated tokens, cache-hit tokens, latency (`avg`, `p50`, `p95`, `min`, `max`), and failover/auth-failure counts. No prompts or responses are recorded; daily buckets (retained for 30 days) are flushed atomically to `state.json`. `--reset` clears the stored stats buckets immediately while preserving sessions and favorites.

Stats count completed upstream routing **attempts**, not client requests. A 401
followed by a successful fallback counts as two attempts (one error, one
success) and one failover. Local validation errors and `count_tokens` calls
do not count. A client disconnect does not count the interrupted attempt;
earlier completed attempts still count.

In `--json`, use `totals.attempts` and `models[].attempts` in place of
`totals.requests` and `models[].requests`. Existing daily buckets need no
migration. `failover.attempts` is the subset made after the initial attempt.

### Custom model aliases

Define short aliases in `opencode.json[c]`:

```json
{
  "aliases": {
    "fast": "google/gemini-2.5-flash",
    "smart": "nvidia/nvidia/nemotron-3-ultra-550b-a55b"
  },
  "background_model": "google/gemini-2.5-flash"
}
```

Alias targets may be `provider/model` strings or `{ "provider": "...", "modelId": "..." }`
objects. They must resolve to a connected, chat-capable model; otherwise
OpenBridge refuses to start with an `INVALID_ALIAS_TARGET` error. Use an alias
wherever a model id is accepted, for example `openbridge -m fast claude`.

`OPENBRIDGE_ALIASES` provides the same mapping for one launch, either as JSON or
as a comma-separated list:

```bash
# macOS / Linux
OPENBRIDGE_ALIASES='fast=google/gemini-2.5-flash,smart=nvidia/nvidia/nemotron-3-ultra-550b-a55b' openbridge -m fast claude
```
```powershell
# Windows PowerShell
$env:OPENBRIDGE_ALIASES = 'fast=google/gemini-2.5-flash,smart=nvidia/nvidia/nemotron-3-ultra-550b-a55b'
openbridge -m fast claude
```

Aliases named `background`, `haiku`, `small-fast`, `auxiliary`, or `subagent`
prefer the lightweight/background route; `background_model` is equivalent. When
a session has an active model pin, background calls prefer that session route
first, then the alias/background route, then the default route. Custom model
names containing words like `opus` or `background` are not treated as built-in
tier aliases unless the whole model id is an exact tier form.

## CLI

Flags go **before** `claude` (or its alias `--claude`); anything after belongs to
Claude Code.

| Flag | Meaning |
| --- | --- |
| `-m, --model <id>` | Model to start with (`opencode/big-pickle`, `claude-code/…`, or a bare id) |
| `-p, --provider <name>` | Provider for the initial default, or the only provider shown with `--list` (for example, `openrouter`, `google`, or `nvidia`) |
| `--haiku-model <id>` | Model for Claude Code's lightweight/background calls |
| `--source <list>` | Use comma-separated sources instead of default discovery: `claude-cli`, `codex`, `agy`, `gemini`, `env`, `opencode` |
| `--effort <level>` | Reasoning effort for the session: `low`, `medium`, `high`, `xhigh`, or `max` |
| `--permission-mode <mode>` | Permission mode for non-Claude/native-unavailable lanes: `auto-safe` (default), `acceptEdits`, `default`/`manual`, `plan`, `auto`, `dontAsk`, or `bypassPermissions` |
| `--allow-tool <rule>` | Add a Claude Code permission allow rule for non-Claude lanes (repeatable) |
| `--port <n>` | Fixed loopback port for `serve` (otherwise an OS-assigned port) |
| `--list` | List chat-capable models, then exit |
| `--favorites` | With `--list`, show only favorite/pinned models (exits non-zero when none match) |
| `--refresh` | Force-refresh the live OpenCode catalog (and `opencode models --refresh` when offline fallback is used) |
| `--verbose` | Log routing and translation to stderr (never stdout) |
| `--log-requests` | Append one JSON line per request to a local file: route, attempts, timings and token counts, never prompts or headers ([format](docs/troubleshooting.md#request-log)) |
| `--log-file <path>` | Write the request log to `<path>` (implies `--log-requests`) |
| `-h, --help` | Help |
| `-v, --version` | Version |

Use `--help` or `-h` with `favorites`, `pin`, `unpin`, `stats`, or `doctor` to
see usage without running the command. Unknown flags and extra arguments
still cause an error, even after `--help`. To pass help through to Claude
Code, use `openbridge claude --help` or `openbridge -- --help`.

### Diagnostics

`openbridge doctor [--json] [--probe]` does not launch child processes or
mutate the repository. It can query an already running OpenCode service and
checks Node.js, OpenBridge, the OpenCode binary and
config, Claude CLI, connected credentials/providers, state/cache health, and
local loopback bindability. Credentials and environment values are redacted in
both text and JSON output. Exit status is non-zero only when a `FAIL` check is
reported; warnings still exit zero.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
    <img src="assets/architecture.svg" alt="OpenBridge architecture — the Claude Code CLI sends Anthropic /v1/messages to the local OpenBridge gateway on 127.0.0.1, which resolves the live OpenCode catalog and active credentials, translates and streams provider responses, and routes OpenCode-managed providers through the local opencode serve runtime" width="100%">
  </picture>
</p>

<p align="center">
  <img src="assets/architecture-flow.gif" alt="Animated OpenBridge request path — a request leaves the client CLI, enters the local proxy, moves through live catalog sync, translation, routing and SSE streaming, and lands on an OpenCode-managed serve session or a connected provider" width="860">
</p>

The traffic is one loop: Claude Code believes it is talking to Anthropic, the
gateway speaks OpenAI to each provider, and every layer in between stays on
your machine.

<details>
<summary>View as Mermaid diagram</summary>

```mermaid
flowchart LR
  CC["Claude Code CLI<br/>Anthropic /v1/messages"] -->|request| GW["OpenBridge gateway<br/>127.0.0.1:ephemeral port"]
  GW -.->|SSE stream| CC
  GW -->|discover| AUTH["Live OpenCode catalog<br/>/api/model · /api/provider · active credentials"]
  GW -->|route| PROV["Connected providers<br/>OpenRouter · Google · NVIDIA"]
  GW -->|serve| SERVE["OpenCode-managed providers<br/>opencode · console-* · opencode serve"]
  AUTH -.->|metadata| GW
  PROV -.->|stream| GW
  SERVE -.->|stream| GW
```

</details>

1. Detects your OpenCode installation, active credentials and connected
   providers. Active live/DB credentials take priority over stale `auth.json`
   entries.
2. Queries the running OpenCode service (`/api/model`, `/api/provider`,
   `/api/credential`) for the live catalog, cached for 5 minutes. Disabled,
   0-model and unentitled providers (for example `opencode-go` without a Go
   workspace) are hidden; live names replace stale cache names. Offline, it
   falls back to `opencode models`, provider `/models` and cache with a warning.
3. Starts a local proxy on `127.0.0.1:<random port>` that translates the
   client's Anthropic traffic to each provider's wire protocol.
4. Launches the client (Claude Code by default) with its base URL pointing at
   that proxy, then cleans everything up on exit.

The foreground request streams live. Background and alias calls are buffered, so
a provider hiccup can never inject a partial sentence into the TUI. All
OpenCode-managed providers route through the local `opencode serve` session API;
third-party providers use their own credentials and wire protocol directly.
Genuine free-tier quota refusals return a clear reset time and retry advice
instead of a misleading 429. Streamed tool arguments are repaired before Claude
Code's tool loop sees them.

### Reasoning variants for `opencode serve` models

Choose an advertised variant in `/model` or pass a quoted model ID such as
`--model 'opencode/example#high'` when the model offers `high`. The base
model stays in session history. The status line shows the active variant.
Without an explicit variant, OpenBridge uses a matching effort name or
chooses `none` for disabled thinking when available. Unsupported settings,
including numeric thinking budgets, trigger a warning once per model.

### Structured tool bridge for `opencode serve` models

`opencode serve` accepts a text prompt per session, but OpenCode exposes MCP
servers to its agent as native tools. OpenBridge therefore runs a small
in-process MCP server and registers it in the serve child's
`OPENCODE_CONFIG_CONTENT` (merged over your existing value, never replacing it)
as `mcp.servers.openbridge`, together with a hidden `openbridge` agent whose
permission rules disable Code Mode (`execute`) so MCP tools are listed directly,
and allow only `openbridge_*` bridge tools. Built-in OpenCode tools stay at the
default `ask` permission (kept in the model request because OpenCode's free Zen
tier refuses tool lists that omit them); every internal permission prompt is
auto-rejected and the run continues, so on bridged routes no OpenCode built-in
tool or other MCP server tool runs here — only Claude Code executes tools. The Claude Code request's own `tools` are published
through that MCP server; when the OpenCode model calls one, OpenBridge ends the
OpenCode run and returns a normal Anthropic `tool_use` block (`stop_reason:
tool_use`). Claude Code keeps permission prompts and tool execution, and the
following request continues with the `tool_result` folded into the new session's
prompt. Nothing is executed inside OpenCode twice, and an undeclared tool is
refused.

OpenCode Zen's free tier refuses requests that carry Claude-style tool
definitions (it answers `FreeUsageLimitError`, `utm_source=gateway`), so free
`opencode` models keep the prompt-tool channel instead of the native bridge;
non-free and key-backed routes use the bridge. When the serve instance or model
does not use the bridge (free tier, older serve builds, injected servers, or a
model that only writes markup), the prompt-based `<openbridge_tool_call>`
channel remains: complete tags are parsed live and emitted as `tool_use`, and
near-miss tool names or slightly malformed JSON are salvaged. On these
prompt-tool/fallback routes the restricted bridge agent is not used; the model
is still instructed not to call OpenCode built-in tools, and OpenBridge denies
the interactive `question` tool at session level and auto-cancels pending
question forms so headless runs cannot deadlock. If a question still remains
active, the turn fails fast with `SERVE_TOOL_BLOCKED` instead of waiting for the
stall timeout. Serve prompts preserve prompt-bearing slash-command arguments
such as `/plan @SKILL.md ...` while stripping local command wrappers and echoes
(such as `/model` output). Live progress for every serve model includes
`message_start` before the first token (so Claude Code shows the model and
elapsed time), real reasoning `thinking_delta` blocks, streamed text, and
periodic `message_delta` usage updates carrying the running `output_tokens`
count; tool-state transitions count as progress without letting a permanently
static waiting tool reset the stall timer, and no synthetic reasoning, tool
activity, or token counts are invented while the provider is silent.

More detail, including the session state machine and truncation recovery:
[docs/architecture.md](docs/architecture.md).

## Use any client with any signed-in CLI

OpenBridge can put a different model behind each coding CLI, using the logins
you already have. OpenCode is not required.

```bash
openbridge --source claude-cli -m claude-cli/sonnet codex   # Claude inside Codex
openbridge --source claude-cli -m claude-cli/sonnet agy     # Claude inside Antigravity
openbridge --source agy -m agy/default claude               # Gemini inside Claude Code
openbridge --source codex -m codex/default opencode         # Codex inside OpenCode
openbridge --source claude-cli,agy serve --port 4141        # gateway for editors
```

Clients: `claude`, `codex`, `agy`, `opencode`, `gemini`, `aider`, or `serve`.
Sources: `claude-cli`, `codex`, `agy`, `gemini`, `env` (standard API-key
providers plus local Ollama/LM Studio), and `opencode` (OpenCode's built-in/free
models, connected BYOK providers, and custom/local endpoints). Arguments after
the client name are passed to it.

How the `claude-cli`, `codex` and `agy` sources behave:

- **The client keeps control of your machine.** The CLI behind OpenBridge acts
  only as a model. Its own file, shell, browser and connector tools are switched
  off, so every action goes through the client's permission prompts.
- `claude-cli` streams text as it arrives. `codex` and `agy` replies arrive all
  at once, because a tool request can only be recognized when it is complete.
- **Effort carries over.** The level you pick in the client reaches the model. If
  the model stops at a lower level, it gets its highest one (`max` becomes
  `high`). If the client's own menu stops too early, set the level for the whole
  session with `openbridge --effort max ...`. AGY model names that end in a level,
  such as `agy/gemini-4-neon-high`, keep that level.
- **Long chats are compacted in time.** Claude Code, Codex and OpenCode are told
  how much the model can hold: about 900K tokens for `claude-cli`, 230K for
  `codex` and 180K for `agy`. A chat that is still too long gets a clear error
  instead of being cut. AGY as the client can't be told, so start a new chat
  there if you see that error.
- Each source runs at most 4 processes at a time; further requests wait.
- Images are not passed on. The model is told that one was left out.
- Codex starts without ChatGPT connectors, which can add hundreds of tools to
  every request. Bring them back with `openbridge ... codex --enable apps`.
- Requests count against each CLI's own plan and are subject to its terms.

Check the routes on your machine with your own accounts (uses a little quota):

```bash
node scripts/live-matrix.mjs --help              # show options without a live run
node scripts/live-matrix.mjs                     # every client and source
node scripts/live-matrix.mjs claude,agy codex    # only these clients and sources
```

Use `--parallel=N` to limit simultaneous routes. N must be a positive integer
and defaults to 3. The script rejects unknown options before launching clients.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENBRIDGE_MODEL` / `OPENBRIDGE_HAIKU_MODEL` | Model overrides (CLI flags win) |
| `OPENBRIDGE_ALIASES` | Custom alias map for this launch: JSON object or comma-separated `name=provider/model` pairs |
| `OPENBRIDGE_PREFER_FAVORITES=1` | Prefer the first routable favorite when auto-selecting a default model |
| `OPENBRIDGE_LIVE_CATALOG=0` | Skip the live OpenCode service catalog and use the offline fallback (`opencode models` + provider `/models` + cache) |
| `OPENBRIDGE_OFFLINE=1` | Skip the live OpenCode service catalog without contacting or spawning the local service; doctor reports offline status |
| `OPENBRIDGE_OLLAMA_URL` | Local Ollama base URL for universal backend discovery |
| `OPENBRIDGE_LMSTUDIO_URL` | Local LM Studio base URL for universal backend discovery |
| `OPENBRIDGE_CLAUDE_BACKEND=1` | Enable the `claude-cli` MCP-intercepted subprocess backend |
| `OPENBRIDGE_REFRESH=1` | Request `opencode models --refresh` during offline/fallback catalog sync (does not bypass the live service cache; use `--refresh` for that) |
| `OPENBRIDGE_SYNC_TIMEOUT_MS` | Timeout in ms for the live `/models` catalog sync on `--list` and launch (default 2000); the doctor `--probe` catalog check uses a fixed 2000 ms probe timeout and does not read this variable |
| `OPENBRIDGE_SERVE_PROMPT_MAX_CHARS` | Character budget for the `opencode serve` prompt containing system instructions, tool definitions, and conversation history (default 64000, min 512, max 240000; pins the active user task, compacts tool schemas, caps each tool result with an explicit truncation notice, and trims older turns first) |
| `OPENBRIDGE_DEBUG_PROMPT` | Set to `1` to log structured serve prompt-budget metrics (character counts, dropped turns, truncated tool results) without prompt text or secrets |
| `OPENBRIDGE_WORKSPACE_ROOT` | Explicit workspace root for the auto-safe `PreToolUse:Bash` hook; otherwise the hook discovers the nearest `.git` root from the tool cwd |
| `OPENBRIDGE_SERVE_TIMEOUT_MS` | Outer timeout for an `opencode serve` run in ms (default 900000 = 15 minutes; clamped 100–3600000); streaming requests emit SSE keepalives while waiting |
| `OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS` | No-progress inactivity cap before the first `opencode serve` output in ms (default 300000 = 5 minutes; clamped 100–3600000 and bounded by the outer timeout) |
| `OPENBRIDGE_SERVE_STALL_TIMEOUT_MS` | Post-progress inactivity cap for an `opencode serve` run in ms (default 180000 = 3 minutes; clamped and bounded by the outer timeout); a stalled run returns `SERVE_STALLED` instead of hanging |
| `OPENBRIDGE_MAX_BODY_BYTES` | Maximum request body size in bytes (default 33554432 = 32 MB); larger requests get an HTTP 413 |
| `OPENBRIDGE_BODY_IDLE_TIMEOUT_MS` | Maximum wait for the first or next request body bytes on messages and token counting (default 30000 ms); a stall returns HTTP 408 and closes the connection |
| `OPENBRIDGE_UPSTREAM_TIMEOUT_MS` | Direct provider deadline through response headers, or through the entire response for non-streaming calls (default 900000 ms) |
| `OPENBRIDGE_STREAM_IDLE_TIMEOUT_MS` | Maximum gap before the first or next direct SSE bytes, including heartbeats (default 900000 ms); active streams have no total duration limit |
| `OPENBRIDGE_MAX_ATTEMPTS` | Total route attempts per request, including failover on retryable direct-route failures (429/529/5xx and network errors; serve-lane failures keep their existing lane semantics) after credential/model-missing failures (default 4) |
| `OPENBRIDGE_RETRY_BASE_MS` | Failover backoff base in ms before the next candidate route, doubling per attempt (default 250) |
| `OPENBRIDGE_RETRY_MAX_MS` | Cap in ms for failover backoff and honored `Retry-After` delays (default 5000) |
| `OPENBRIDGE_RETRY_DEADLINE_MS` | Overall deadline in ms across all route attempts and failover backoff for one request (default: `OPENBRIDGE_UPSTREAM_TIMEOUT_MS` × `OPENBRIDGE_MAX_ATTEMPTS`, so a timed-out attempt still leaves budget to fail over); no new attempt starts after it expires (active SSE streams excepted — see `OPENBRIDGE_STREAM_IDLE_TIMEOUT_MS`) |
| `OPENBRIDGE_FALLBACK_CHAIN` | Ordered, comma-separated `provider/model` failover candidates tried before the session/default route (for example `openai/gpt-5,anthropic/claude-sonnet`); unknown entries are ignored and each route is tried once |
| `OPENBRIDGE_CONTEXT_RESERVE_TOKENS` | Pre-flight context overflow guard reserve in tokens (default relative to the model window: 5% clamped to 512–33000; use `0` to disable the reserve) |
| `OPENBRIDGE_CONTEXT_GUARD=0` | Disable the pre-flight context overflow guard entirely (default enabled; known limits are blocked at the effective budget `limit - reserve`, which is reported in the error) |
| `OPENBRIDGE_CONTEXT_OWN_WINDOW=1` | Use the launch model's own live context window for unpinned launches instead of the provider usable-floor heuristic; per-model switching warnings still apply. When the safe default is narrower than the model's own window, startup prints a tip with `openbridge -m <provider>/<model> claude` and this opt-in |
| `OPENBRIDGE_DISABLE_STATUSLINE=1` | Do not install OpenBridge's live context `statusLine` in the per-launch isolated Claude settings |
| `OPENBRIDGE_STATUSLINE_OVERRIDE=1` | Opt in to replacing an existing custom `statusLine` from user settings or project `.claude/settings.json` / `.claude/settings.local.json` with OpenBridge's live context statusLine (default: preserve the existing statusLine and print a notice naming its scope) |
| `OPENBRIDGE_PERMISSION_MODE` | Launch permission mode for non-Claude/native-unavailable lanes (default: `auto-safe` — `acceptEdits` plus the bundled PreToolUse policy hook); explicit opt-in accepts `auto-safe`, `acceptEdits`, `default`/`manual`, `plan`, `auto`, `dontAsk`, or `bypassPermissions` (`default` maps to Claude's `manual`; `bypassPermissions` skips all Claude Code permission checks and is never enabled silently) |
| `OPENBRIDGE_ALLOWED_TOOLS` | Extra Claude Code permission allow rules for non-Claude lanes (comma/newline-separated or JSON array; merged with repeatable `--allow-tool` flags) |
| `OPENBRIDGE_TRANSLATION=always-openai` | Force OpenAI translation for Claude-family ids |
| `OPENBRIDGE_USER_AGENT` | Override the `User-Agent` header sent to upstream endpoints (default `openbridge/<version>`) |
| `OPENBRIDGE_UPSTREAM_URL` | Override the upstream base URL fallback for providers without a higher-precedence override (does not apply to `opencode-go`, where `OPENCODE_GO_BASE_URL` wins) |
| `OPENBRIDGE_ZEN_API_KEY` / `OPENCODE_ZEN_API_KEY` / `OPENCODE_API_KEY` | Credential override for the Zen gateway, checked in that order (else `OPENCODE_AUTH_CONTENT` / `auth.json`) |
| `OPENCODE_GO_API_KEY` | Credential override for `opencode-go`, checked before `OPENCODE_API_KEY` and `OPENCODE_ZEN_API_KEY` |
| `OPENCODE_GO_BASE_URL` | OpenCode Go gateway override; applies to both discovery and chat routing, and wins over the models cache and `OPENBRIDGE_UPSTREAM_URL` for `opencode-go` |
| `OPENCODE_AUTH_JSON` | Alternate `auth.json` path |
| `OPENCODE_AUTH_CONTENT` | Inline JSON `auth.json` blob (used after explicit API key env vars and before reading `auth.json` from disk) |
| `OPENCODE_HOME` | Alternate OpenCode data root directory (checked after `XDG_DATA_HOME` and before platform defaults) |
| `OPENCODE_MODELS_PATH` | Alternate `models.json` cache path (checked before default cache locations) |
| `OPENCODE_STATE_DIR` | Alternate OpenCode state directory containing `service.json` (checked after `OPENCODE_SERVICE_JSON` and before `XDG_STATE_HOME`) |
| `OPENCODE_SERVICE_JSON` | Explicit path to the running OpenCode service descriptor (`service.json`; highest precedence) |
| `OPENCODE_CONFIG_CONTENT` | Inline OpenCode config JSON passed to `opencode serve`; the serve tool bridge merges its MCP server and agent into it and never replaces your value. A value that is not a JSON object disables the bridge for that run, and the prompt-tag tool fallback applies |
| `OPENCODE_PATH` | Explicit path to the `opencode` executable for the `opencode` client harness |
| `OPENBRIDGE_LOG_REQUESTS` | Set to `1` for the same effect as `--log-requests` |
| `OPENBRIDGE_NO_UI=1`, `NO_COLOR` | Disable the animated preflight / ANSI colors |
| `OPENBRIDGE_COLOR_DEPTH` | Force ANSI color depth: `4` (16-color), `8` (256-color), or `24` (TrueColor); aliases `16`, `256`, `truecolor`; ignored when `NO_COLOR` is set |
| `CLAUDE_PATH` | Explicit path to the `claude` executable |
| `CODEX_PATH` / `AGY_PATH` / `GEMINI_PATH` / `AIDER_PATH` | Explicit executable paths for the corresponding universal client harnesses |

Relative paths in `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and
`XDG_STATE_HOME` resolve against the home directory; the explicit OpenCode path
variables (`OPENCODE_AUTH_JSON`, `OPENCODE_HOME`, `OPENCODE_MODELS_PATH`,
`OPENCODE_STATE_DIR`, `OPENCODE_SERVICE_JSON`) and `CLAUDE_PATH` are used as
provided.

## Local API

- **`GET /v1/models`** returns the Anthropic-shaped model catalog (`data`, `has_more`, `first_id`, `last_id`, `next_cursor`). It accepts `limit` (integer `1`–`1000`, default `1000`), `after_id` and `before_id` cursors (mutually exclusive), `search`/`q`/`query` substring matching, `provider`, `free=true|false`, `favorite=true|false`, `lifecycle=active|deprecated|retired`, and `capability=chat|text|vision|tools|reasoning` (comma-separated alternatives). See [capability filters](#find-models-by-capability) for combined requirements. Each model includes `is_favorite` (boolean). Invalid values return `400 invalid_request_error`; unknown cursors also return `400`. `next_cursor` is the id to pass as `after_id` (or `before_id` when paging backwards) for the next page. Model metadata has no reliable creation timestamp, so `created_at` is omitted unless a provider supplies one; OpenBridge does not fabricate a constant date. When normalized served ids collide, OpenBridge keeps the explicit/default or canonical raw route, drops the shadowed duplicate, and warns.
- **Anthropic-native passthrough** preserves safe upstream response metadata (`request-id`, `x-request-id`, `retry-after`, `anthropic-ratelimit-*`, `x-ratelimit-*`, and equivalents) while stripping hop-by-hop headers. It forwards the client's `anthropic-*` and `x-claude-code-*` request headers (beta capabilities, compaction markers, `safeguards`) and the request body fields unchanged; credential headers stay OpenBridge's own. Transparent OpenAI translation preserves Anthropic-style `msg_` ids without double-prefixing.

## Claude Code gateway protocol: Auto Mode and context windows

- **Auto Mode server-side safety check** — Claude Code's auto mode sends the
  action review to the Anthropic API (`safeguards` body field paired with the
  `dangerous-tool-use-…` beta header; results come back in `safeguard_results`).
  That check lives on the Anthropic API only. It works through OpenBridge when
  the session runs on a **Claude model through an Anthropic-format upstream**
  (the `anthropic` provider with a real key): the native relay forwards the
  `anthropic-*` / `x-claude-code-*` headers and the body unchanged and returns
  the response untouched. `opencode` and third-party OpenAI-compatible backends
  cannot run Anthropic's server-side classifier, and OpenBridge never fakes
  `safeguard_results`; Claude Code reports "Auto mode can't check actions in
  this session" and asks for approval on each action that needs the check. Use
  another permission mode (`shift+tab`, `--permission-mode acceptEdits`, or
  `--allowedTools`) for unattended runs on those models. To prevent those
  approval prompts, OpenBridge seeds its isolated per-launch `--settings` file
  with `permissions.defaultMode: "acceptEdits"` and `disableAutoMode: "disable"`
  on non-Claude/native-unavailable lanes, and wires its bundled `PreToolUse`
  policy hook to auto-approve routine in-workspace edits and development Bash
  commands (`npm`, `node`, `git`, read-only `curl`, chained `cd ... && ...`
  commands) while risky or uncertain commands still ask. Native Claude launches
  keep their normal permission behavior and the user's own
  `~/.claude/settings.json` (including hooks and allow/deny rules) is never
  modified. Explicit opt-in is available with `--permission-mode <mode>`
  (or `OPENBRIDGE_PERMISSION_MODE`), `--allow-tool <rule>` (or
  `OPENBRIDGE_ALLOWED_TOOLS`), or a project-level `openbridge.json` /
  `.openbridge.json` file (in the project directory or nearest parent up to the
  `.git` root):

  ```json
  {
    "permissionMode": "bypassPermissions",
    "allowedTools": ["Bash(npm test:*)"]
  }
  ```

  Precedence is Claude args > OpenBridge flags > environment variables >
  project config > built-in safe default; `allowedTools` rules are merged.
  `bypassPermissions` / Claude's
  `--dangerously-skip-permissions` are honored only when you ask for them and
  never enabled silently. The auto-safe hook also prompts for inline code
  execution (`node -e`, `python -c`), broad/workspace-root deletes, and
  `git push` or other history/worktree-destructive git commands. Explicit
  `--permission-mode default` / `manual` disables the auto-safe hook for
  standard prompting. Mid-session `/model`
  switches to a non-Claude lane
  still cannot use Auto Mode; the launch permission mode stays in effect and
  the proxy logs a once-per-launch warning if an Auto Mode request reaches it.
  On the OpenAI translation lanes a `safeguards` body field and the
  `dangerous-tool-use-…` beta header are ignored cleanly (never a 400),
  OpenBridge logs a once-per-launch warning on the first Auto Mode request, and
  the native relay streams the upstream response's `safeguard_results` and
  `tool_use` ids through byte-for-byte. See
  [Auto mode troubleshooting](docs/troubleshooting.md#auto-mode-cant-check-actions-in-this-session).
- **Context window** — for a model id Claude Code does not recognize,
  `openbridge claude` sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` from the OpenCode
  catalog's context limit (falling back to the same model id under another
  provider, e.g. `console-freepi/<model>` → `opencode/<model>`, and matching
  display-name slugs such as `deepseek-v4.1-flash-1214-free`). When the
  catalog has no context metadata for the launch model, OpenBridge logs
  `no context-window metadata for <model>` and leaves Claude Code's default
  window in place; set `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<tokens>` yourself if you
  know the real window. A mid-session `/model` switch keeps the launch window;
  unpinned launches therefore use the narrowest usable window among the launch
  provider's chat models (skipping windows at or below Claude Code's ~33k
  auto-compaction reserve) as a safe floor and print a warning when in-session
  model switches can hit a different or stale context window (pass `-m` to lock
  the exact model window). If the selected window is at or below the reserve
  (for example a genuinely small model), OpenBridge keeps its exact truthful
  value and prints a compatibility warning: Claude Code can reject prompts
  locally as "Context limit reached" before the request reaches the proxy. Run `/context` to verify the effective window; a
  new process is required to change it, because `/clear`, `/model`, and resume
  never rewrite the launch window. Pass `--verbose` to log
  `[openbridge] context selection: request=... window=... mode=...` at startup.
  See [context window stuck at 32.8k](docs/troubleshooting.md#context-window-stuck-at-328k).
  OpenBridge shows the selected model's live window in its statusLine while
  Claude Code's built-in `/context` stays on the launch denominator after a
  mid-session `/model` switch ([#180](https://github.com/d-kavinraja/openbridge/issues/180)),
  and reports the pre-turn and post-`/clear` baseline accurately instead of a
  zero tracker ([#181](https://github.com/d-kavinraja/openbridge/issues/181)).
  The unpinned own-window default evaluation remains open in
  [#182](https://github.com/d-kavinraja/openbridge/issues/182). When the safe
  launch floor is narrower than the model's own window, startup prints a tip
  with `openbridge -m <provider>/<model> claude` and the
  `OPENBRIDGE_CONTEXT_OWN_WINDOW=1` opt-in.
- **Live context tracking and `statusLine`** — each launch receives a scoped
  `/s/<tabToken>/` base URL and, unless `OPENBRIDGE_DISABLE_STATUSLINE=1` or an
  existing custom `statusLine` in user settings or project
  `.claude/settings.json` / `.claude/settings.local.json` is preserved, an
  isolated `--settings` statusLine helper. The helper queries
  `GET /s/<tabToken>/openbridge/context?model=<id>` (a pure read: projection
  never creates a tab, mutates `activeModel`/usage, or refreshes TTLs) and shows
  the selected model's live catalog window, context occupancy, and percentage.
  Before the first completed conversation turn it displays Claude Code's
  `context_window.current_usage` / `total_input_tokens` from stdin with a
  `[pre-turn]` marker instead of treating a zero tracker baseline as truth.
  `/model` updates the live status line and API without waiting for a turn;
  switching to a differently sized model marks the built-in `/context` popup
  stale (`[≠launch:... → /context stale]`) because Claude Code freezes its
  in-process denominator. Background/auxiliary requests never overwrite
  `activeModel` or `turnCount`, and conversation resets only trigger for a
  same-session drop to a single fresh message after a multi-message
  conversation. Per-tab usage is in memory only (not `state.json`), keyed
  strictly by the scoped tab token (root requests with no session/tab token are
  not tracked as ephemeral tabs), and resets for that tab after `/clear`.
  Native SSE/JSON relay capture merges only non-null usage fields and flushes
  decoder/trailing events. Scoped
  `POST /s/<tabToken>/v1/messages/count_tokens` returns `{input_tokens}`; a
  pre-flight guard blocks requests over the effective budget
  `limit - OPENBRIDGE_CONTEXT_RESERVE_TOKENS` for known limits and reports that
  budget (not the raw limit) in the 400 error; unknown limits pass through, and
  `OPENBRIDGE_CONTEXT_GUARD=0` disables the guard.
  Provider metadata resolution accepts generic context/output aliases, follows
  paginated `/models` pages (up to 5), forwards provider headers, enriches
  live-service entries with direct provider metadata when context is missing,
  honors config-override precedence with accurate upstream conflict warnings,
  and refreshes stale or unknown models with bounded single-flight refresh,
  cooldown, and abort support.
- **Refresh the built-in `/context` denominator** — run
  `openbridge -m <provider>/<model> claude --resume <session-id>` (OpenBridge
  flags before `claude`). The fresh process keeps conversation history but sets
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` from the new model's live catalog window.
- **Mid-conversation system notes** — Claude Code sends some reminders as
  `role: "system"` entries inside `messages[]`. On the OpenAI-compatible and
  `opencode serve` lanes OpenBridge folds those entries into the nearest user
  turn as `<system-reminder>` text so the user's own message stays last; the
  Anthropic-native relay passes them through unchanged.
- **Provider capability matrix** (all providers): live text, live progress,
  running token count, tool-call continuation, DSML/thinking-tag stripping,
  cancellation cleanup. Anthropic-format Claude upstreams also get Auto Mode
  server-side review and native streaming. `opencode serve` models get the
  structured MCP tool bridge when the installed OpenCode supports V2
  `mcp.servers` + custom agents (verified on opencode 2.6.5), otherwise the
  prompt tool fallback. Reasoning (`thinking_delta`) appears where the provider
  streams reasoning.

## Design constraints

OpenBridge is deliberately small:

- **No runtime dependencies.** Node built-ins only.
- **No telemetry.** No analytics, no phone-home, no credential upload.
- **No global mutation.** Your `claude` config and OpenCode auth files are never
  rewritten; the child gets an isolated settings file.
- **No shell interpolation.** Model ids, paths and prompts are passed as argv,
  never through `shell: true` with an args array.
- **Local proxy hardening.** Each launch generates a 256-bit random token and
  passes it to Claude Code via `ANTHROPIC_AUTH_TOKEN`. Scoped and root
  `POST /v1/messages` and `POST /v1/messages/count_tokens` require that token
  (`Authorization: Bearer` or `x-api-key`, constant-time check) and
  `Content-Type: application/json`. All proxy endpoints reject any `Origin`
  header and non-loopback `Host` values; `/healthz`, `/v1/models`, and
  `/openbridge/context` remain unauthenticated on loopback. See
  [SECURITY.md](SECURITY.md).

## Troubleshooting

- **"No connected providers"** — run `opencode auth login`, then
  `openbridge --list` to confirm. A running OpenCode service can also hide
  0-model or unentitled providers (for example `opencode-go` without a Go
  workspace).
- **401 / 403 from a provider** — its key expired. Refresh it with
  `opencode auth login`, or run on another provider:
  `openbridge --provider <name> claude`. OpenBridge prefers active live/DB
  credentials over stale `auth.json` keys; a background failure fails over
  silently instead of corrupting the Claude Code screen.
- **Free model returned 429** — if it is a genuine quota refusal, the message
  includes the reset time and retry guidance. Try another live free model or a
  connected provider with `/model`. For offline catalog issues, run
  `OPENBRIDGE_LIVE_CATALOG=0 openbridge --list` on macOS/Linux or
  `$env:OPENBRIDGE_LIVE_CATALOG=0; openbridge --list` on Windows PowerShell, or
  check the warning from `openbridge --list --verbose`.
- **`/model` list is empty** — the session must be launched *through*
  OpenBridge. If `ANTHROPIC_BASE_URL` was set by hand, the local proxy is not
  there to serve the catalog.
- **"Claude Code CLI not found"** — install it
  (`npm i -g @anthropic-ai/claude-code`) or set `CLAUDE_PATH`.
- **Resume doesn't restore my model** — use `openbridge claude --resume` from
  your terminal, not Claude Code's in-session `/resume`.
    To switch models and update Claude Code's built-in `/context` window in the
    resumed process, put OpenBridge's `-m` before `claude`:
    `openbridge -m <provider>/<model> claude --resume <session-id>`.
- **"Prompt is too long" or `/context` shows 32.8k after `/clear` or `/model`**
  — Claude Code freezes its context window at launch. A 32768-token launch
  window displays as 32.8k, and Claude Code's ~33k auto-compaction reserve then
  consumes 100.7% of it. `/clear` only clears history and `/model` only changes
  the request model; neither changes the running process's window. Exit and
  start a new `openbridge claude` process, then verify with `/context`; use
  `-m` to lock a model's exact window; OpenBridge skips provider windows at or
  below ~33k for unpinned launches. See the
  [full recovery steps](docs/troubleshooting.md#context-window-stuck-at-328k).

The full guide, including Windows shims, free-model behaviour and ANSI issues:
[docs/troubleshooting.md](docs/troubleshooting.md).

## Development

```bash
npm run lint:syntax       # node --check on every shipped file
npm test                  # node:test suite, no network or credentials
npm run pack:check        # exactly what the release tarball contains
```

```
bin/cli.js               CLI surface, preflight, proxy startup, child launch
bin/statusline.js        live per-tab context statusLine helper
src/opencode.js          discovery, catalog, credentials, session state, serve bridge
src/proxy.js             HTTP server, Anthropic ⇄ OpenAI translation, SSE, routing
src/runner.js            claude discovery, env/settings, signal forwarding
src/context.js           context metadata, usage normalization, reserve/guard helpers
src/context-resolver.js  live catalog context lookup with refresh/cooldown
src/context-tracker.js   in-memory per-tab context usage tracker
src/serve-tool-bridge.js MCP tool bridge for opencode serve models
src/spawn.js             safe cross-platform spawning
src/banner.js            startup wordmark/arch banner and ANSI fallbacks
src/redact.js            credential masking for logs, errors and doctor output
src/request-trace.js     opt-in JSON Lines request log (--log-requests)
src/version.js           single package-version read
test/*.test.js           dependency-free node:test suites
docs/                    installation, architecture, troubleshooting, verification
website/                 GitHub Pages site (React + Vite + Tailwind)
```

Only `bin/`, `src/`, `README.md`, `LICENSE`, and `package.json` ship in the
tarball attached to GitHub Releases. The release workflow creates the GitHub
Release with that tarball; npm registry publishing is currently disabled. See
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR, and
Run `npm test` and `npm run pack:check` for the current verification
snapshot (suite counts, pack contents, and functional coverage).

## Contributors

Thanks to everyone who has contributed to **OpenBridge**!

<!-- contributors:start -->
<p align="left">
  <a href="https://github.com/d-kavinraja" title="d-kavinraja (245 contributions)"><img src="assets/contributors/d-kavinraja.svg" width="64" height="64" alt="d-kavinraja"></a>
  <a href="https://github.com/EwertonLealBR" title="EwertonLealBR (30 contributions)"><img src="assets/contributors/EwertonLealBR.svg" width="64" height="64" alt="EwertonLealBR"></a>
  <a href="https://github.com/guobingke" title="guobingke (20 contributions)"><img src="assets/contributors/guobingke.svg" width="64" height="64" alt="guobingke"></a>
  <a href="https://github.com/liluollk" title="liluollk (15 contributions)"><img src="assets/contributors/liluollk.svg" width="64" height="64" alt="liluollk"></a>
  <a href="https://github.com/zt90nqm" title="zt90nqm (14 contributions)"><img src="assets/contributors/zt90nqm.svg" width="64" height="64" alt="zt90nqm"></a>
  <a href="https://github.com/jay23606" title="jay23606 (13 contributions)"><img src="assets/contributors/jay23606.svg" width="64" height="64" alt="jay23606"></a>
  <a href="https://github.com/mikemikimike" title="mikemikimike (9 contributions)"><img src="assets/contributors/mikemikimike.svg" width="64" height="64" alt="mikemikimike"></a>
  <a href="https://github.com/SANTHAN-KUMAR" title="SANTHAN-KUMAR (9 contributions)"><img src="assets/contributors/SANTHAN-KUMAR.svg" width="64" height="64" alt="SANTHAN-KUMAR"></a>
  <a href="https://github.com/Krish260653" title="Krish260653 (8 contributions)"><img src="assets/contributors/Krish260653.svg" width="64" height="64" alt="Krish260653"></a>
  <a href="https://github.com/tamdt131005" title="tamdt131005 (6 contributions)"><img src="assets/contributors/tamdt131005.svg" width="64" height="64" alt="tamdt131005"></a>
  <a href="https://github.com/EvenFuzzball70" title="EvenFuzzball70 (5 contributions)"><img src="assets/contributors/EvenFuzzball70.svg" width="64" height="64" alt="EvenFuzzball70"></a>
  <a href="https://github.com/mnhimnhi" title="mnhimnhi (5 contributions)"><img src="assets/contributors/mnhimnhi.svg" width="64" height="64" alt="mnhimnhi"></a>
  <a href="https://github.com/musaaak" title="musaaak (5 contributions)"><img src="assets/contributors/musaaak.svg" width="64" height="64" alt="musaaak"></a>
  <a href="https://github.com/BalderSKY" title="BalderSKY (4 contributions)"><img src="assets/contributors/BalderSKY.svg" width="64" height="64" alt="BalderSKY"></a>
  <a href="https://github.com/Dani-Google" title="Dani-Google (4 contributions)"><img src="assets/contributors/Dani-Google.svg" width="64" height="64" alt="Dani-Google"></a>
  <a href="https://github.com/Amaann190" title="Amaann190 (3 contributions)"><img src="assets/contributors/Amaann190.svg" width="64" height="64" alt="Amaann190"></a>
  <a href="https://github.com/kanalia7355" title="kanalia7355 (2 contributions)"><img src="assets/contributors/kanalia7355.svg" width="64" height="64" alt="kanalia7355"></a>
  <a href="https://github.com/mlscpqyz" title="mlscpqyz (2 contributions)"><img src="assets/contributors/mlscpqyz.svg" width="64" height="64" alt="mlscpqyz"></a>
  <a href="https://github.com/pawanshrivas7" title="pawanshrivas7 (2 contributions)"><img src="assets/contributors/pawanshrivas7.svg" width="64" height="64" alt="pawanshrivas7"></a>
  <a href="https://github.com/prascli" title="prascli (2 contributions)"><img src="assets/contributors/prascli.svg" width="64" height="64" alt="prascli"></a>
  <a href="https://github.com/z15332866041-glitch" title="z15332866041-glitch (2 contributions)"><img src="assets/contributors/z15332866041-glitch.svg" width="64" height="64" alt="z15332866041-glitch"></a>
  <a href="https://github.com/al-global-tech" title="al-global-tech (1 contribution)"><img src="assets/contributors/al-global-tech.svg" width="64" height="64" alt="al-global-tech"></a>
  <a href="https://github.com/aliang5204" title="aliang5204 (1 contribution)"><img src="assets/contributors/aliang5204.svg" width="64" height="64" alt="aliang5204"></a>
  <a href="https://github.com/ankitroycodes" title="ankitroycodes (1 contribution)"><img src="assets/contributors/ankitroycodes.svg" width="64" height="64" alt="ankitroycodes"></a>
  <a href="https://github.com/Anshieee" title="Anshieee (1 contribution)"><img src="assets/contributors/Anshieee.svg" width="64" height="64" alt="Anshieee"></a>
  <a href="https://github.com/cyber-suraj" title="cyber-suraj (1 contribution)"><img src="assets/contributors/cyber-suraj.svg" width="64" height="64" alt="cyber-suraj"></a>
  <a href="https://github.com/deepa-wagent" title="deepa-wagent (1 contribution)"><img src="assets/contributors/deepa-wagent.svg" width="64" height="64" alt="deepa-wagent"></a>
  <a href="https://github.com/Divyanshgupta2580" title="Divyanshgupta2580 (1 contribution)"><img src="assets/contributors/Divyanshgupta2580.svg" width="64" height="64" alt="Divyanshgupta2580"></a>
  <a href="https://github.com/kavinraja" title="kavinraja (1 contribution)"><img src="assets/contributors/kavinraja.svg" width="64" height="64" alt="kavinraja"></a>
  <a href="https://github.com/kr1shhna" title="kr1shhna (1 contribution)"><img src="assets/contributors/kr1shhna.svg" width="64" height="64" alt="kr1shhna"></a>
  <a href="https://github.com/ladyvengean" title="ladyvengean (1 contribution)"><img src="assets/contributors/ladyvengean.svg" width="64" height="64" alt="ladyvengean"></a>
  <a href="https://github.com/monlex13" title="monlex13 (1 contribution)"><img src="assets/contributors/monlex13.svg" width="64" height="64" alt="monlex13"></a>
  <a href="https://github.com/Phantom6Paradise7" title="Phantom6Paradise7 (1 contribution)"><img src="assets/contributors/Phantom6Paradise7.svg" width="64" height="64" alt="Phantom6Paradise7"></a>
  <a href="https://github.com/pranaykhodade1922-dot" title="pranaykhodade1922-dot (1 contribution)"><img src="assets/contributors/pranaykhodade1922-dot.svg" width="64" height="64" alt="pranaykhodade1922-dot"></a>
  <a href="https://github.com/rajvveer" title="rajvveer (1 contribution)"><img src="assets/contributors/rajvveer.svg" width="64" height="64" alt="rajvveer"></a>
  <a href="https://github.com/techkayacodes" title="techkayacodes (1 contribution)"><img src="assets/contributors/techkayacodes.svg" width="64" height="64" alt="techkayacodes"></a>
  <a href="https://github.com/webdevsamran" title="webdevsamran (1 contribution)"><img src="assets/contributors/webdevsamran.svg" width="64" height="64" alt="webdevsamran"></a>
  <a href="https://github.com/WhiteSailLabs" title="WhiteSailLabs (1 contribution)"><img src="assets/contributors/WhiteSailLabs.svg" width="64" height="64" alt="WhiteSailLabs"></a>
  <a href="https://github.com/xbsheng" title="xbsheng (1 contribution)"><img src="assets/contributors/xbsheng.svg" width="64" height="64" alt="xbsheng"></a>
  <a href="https://github.com/y-67-l" title="y-67-l (1 contribution)"><img src="assets/contributors/y-67-l.svg" width="64" height="64" alt="y-67-l"></a>
</p>
<!-- contributors:end -->

[View the full contributor graph](https://github.com/d-kavinraja/openbridge/graphs/contributors).

## License

MIT — see [LICENSE](LICENSE).

<div align="center">
<sub>Independent open-source project. Not affiliated with Anthropic or OpenCode.</sub>
</div>

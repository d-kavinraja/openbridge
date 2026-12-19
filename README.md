<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-light.svg">
  <img src="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg" alt="openbridge — Zero-Config Multi-Provider Gateway for Claude Code" width="560">
</picture>

**Your OpenCode models. Inside Claude Code.**

Zero config. Zero runtime dependencies. Zero keys to paste.

[![Release](https://img.shields.io/github/v/release/d-kavinraja/openbridge?color=0066ff&label=release)](https://github.com/d-kavinraja/openbridge/releases)
[![CI](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A520-0f172a?logo=node.js&logoColor=0066ff)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-0066ff.svg)](LICENSE)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-d97757.svg)](#design-constraints)

[Website](https://d-kavinraja.github.io/openbridge/) · [Installation](docs/installation.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

---

OpenBridge starts a small local proxy, points Claude Code at it, and tears it down
when Claude Code exits. Every provider you already connected in **OpenCode** —
including the free OpenCode Zen tier — shows up in `/model`, and each session
remembers its own pick.

There is no account, no key to paste, no second config file, and no daemon left
behind. It reads the setup you already have.

<br>

<div align="center">
  <img src="assets\demo.gif" alt="OpenBridge white-theme launch demo: installing openbridge globally, discovering connected OpenCode providers with openbridge --list, launching Claude Code, switching models live with /model, and streaming a routed reply through the local zero-config gateway" width="860">
</div>

<p align="center">
  <a href="assets/openbridge-launch-demo.mp4"><b>▶ Watch the narrated 1080p launch demo (MP4, 18s)</b></a>
</p>

<br>

## Quick start

Requires **Node.js 20+** (22.5+ recommended for offline `opencode.db` SQLite credential discovery), an OpenCode CLI that is signed in, and the Claude Code CLI.

```bash
# 1. one-time: connect at least one provider
opencode auth login

# 2. run Claude Code through OpenBridge — no installation needed
npx github:d-kavinraja/openbridge claude
```

OpenBridge is distributed via GitHub only — it is not published to the npm
registry, so always use the `github:` spec above instead of a bare
`openbridge` package name.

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
| **Silent failover** | A 401/403 marks that provider invalid for the process, reroutes, and heals the session pin. |
| **Truncation recovery** | A foreground stream that dies mid-answer retries through a local `opencode serve` session. OpenCode-managed providers (`opencode`, `console-*`, entitled `opencode-go`) always run through that local runtime. |
| **Serve-lane continuity & tools** | OpenCode-managed models receive the full multi-turn transcript, system instructions, and Claude Code tool definitions, and return native tool calls. |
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
- Modern Claude Code launches receive `ANTHROPIC_DEFAULT_MODEL` (never an
  implicit `ANTHROPIC_MODEL`) and an empty isolated `--settings` file, so
  Claude's own `/model` choice remains authoritative; `-m` remains an explicit
  per-launch lock. Route context metadata is forwarded through
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (and `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for
  sub-1M routes) to avoid false 1M-context assumptions on small models.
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
and lists them first; `--favorites` filters `--list` to favorites only. Set
`OPENBRIDGE_PREFER_FAVORITES=1` to make auto-selection prefer the first
routable favorite when no explicit model or configured default is present.
`GET /v1/models` exposes `is_favorite` and accepts `favorite=true|false`.
Favorites are written through the locked merge-preserving state helper, so
session pins and other top-level state keys are never erased.

### Local stats

Run `openbridge stats [--json] [--reset] [--since <24h|7d|YYYY-MM-DD|all>]` to inspect local per-provider/model request counts, real vs estimated tokens, cache-hit tokens, latency (`avg`, `p50`, `p95`, `min`, `max`), and failover/auth-failure counts. No prompts or responses are recorded; daily buckets (retained for 30 days) are flushed atomically to `state.json`. `--reset` clears the stored stats buckets immediately while preserving sessions and favorites.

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
OPENBRIDGE_ALIASES='fast=google/gemini-2.5-flash,smart=nvidia/nvidia/nemotron-3-ultra-550b-a55b' openbridge -m fast claude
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
| `--list` | List chat-capable models, then exit |
| `--favorites` | With `--list`, show only favorite/pinned models |
| `--refresh` | Force-refresh the live OpenCode catalog (and `opencode models --refresh` when offline fallback is used) |
| `--verbose` | Log routing and translation to stderr (never stdout) |
| `-h, --help` | Help |
| `-v, --version` | Version |

Use `--help` or `-h` with `favorites`, `pin`, `unpin`, `stats`, or `doctor` to
see usage without running the command. Unknown flags and extra arguments
still cause an error, even after `--help`. To pass help through to Claude
Code, use `openbridge claude --help` or `openbridge -- --help`.

### Diagnostics

`openbridge doctor [--json] [--probe]` runs without launching Claude Code or
mutating the repository. It checks Node.js, OpenBridge, the OpenCode binary and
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
  <img src="assets/architecture-flow.gif" alt="Animated OpenBridge request path — a request leaves the Claude Code CLI, enters the local proxy, moves through live catalog sync, translation, routing and SSE streaming, and lands on an OpenCode-managed serve session or a connected provider" width="860">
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
3. Starts a local proxy on `127.0.0.1:<random port>` that translates Claude
   Code's Anthropic traffic to each provider's wire protocol.
4. Launches `claude` with `ANTHROPIC_BASE_URL` pointing at that proxy, then
   cleans everything up on exit.

The foreground request streams live. Background and alias calls are buffered, so
a provider hiccup can never inject a partial sentence into the TUI. All
OpenCode-managed providers route through the local `opencode serve` session API;
third-party providers use their own credentials and wire protocol directly.
Genuine free-tier quota refusals return a clear reset time and retry advice
instead of a misleading 429. Streamed tool arguments are buffered and repaired
before Claude Code's tool loop sees them.

More detail, including the session state machine and truncation recovery:
[docs/architecture.md](docs/architecture.md).

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENBRIDGE_MODEL` / `OPENBRIDGE_HAIKU_MODEL` | Model overrides (CLI flags win) |
| `OPENBRIDGE_ALIASES` | Custom alias map for this launch: JSON object or comma-separated `name=provider/model` pairs |
| `OPENBRIDGE_PREFER_FAVORITES=1` | Prefer the first routable favorite when auto-selecting a default model |
| `OPENBRIDGE_LIVE_CATALOG=0` | Skip the live OpenCode service catalog and use the offline fallback (`opencode models` + provider `/models` + cache) |
| `OPENBRIDGE_OFFLINE=1` | Skip the live OpenCode service catalog without contacting or spawning the local service; doctor reports offline status |
| `OPENBRIDGE_REFRESH=1` | Force a fresh catalog read (same as `--refresh`) |
| `OPENBRIDGE_SYNC_TIMEOUT_MS` | Per-provider `/models` timeout in ms (default 2000) |
| `OPENBRIDGE_SERVE_PROMPT_MAX_CHARS` | Character budget for the `opencode serve` prompt containing system instructions, tool definitions, and conversation history (default 64000; older turns are dropped first) |
| `OPENBRIDGE_SERVE_TIMEOUT_MS` | Outer timeout for an `opencode serve` run in ms (default 900000 = 15 minutes; clamped 100–3600000); streaming requests emit SSE keepalives while waiting |
| `OPENBRIDGE_MAX_BODY_BYTES` | Maximum request body size in bytes (default 33554432 = 32 MB); larger requests get an HTTP 413 |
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
| `OPENBRIDGE_NO_UI=1`, `NO_COLOR` | Disable the animated preflight / ANSI colors |
| `OPENBRIDGE_COLOR_DEPTH` | Force ANSI color depth: `4` (16-color), `8` (256-color), or `24` (TrueColor); aliases `16`, `256`, `truecolor`; ignored when `NO_COLOR` is set |
| `CLAUDE_PATH` | Explicit path to the `claude` executable |

## Local API

- **`GET /v1/models`** returns the Anthropic-shaped model catalog (`data`, `has_more`, `first_id`, `last_id`, `next_cursor`). It accepts `limit` (integer `1`–`1000`, default `1000`), `after_id` and `before_id` cursors (mutually exclusive), `search`/`q`/`query` substring matching, `provider`, `free=true|false`, `favorite=true|false`, `lifecycle=active|deprecated|retired`, and `capability=chat|text`. Each model includes `is_favorite` (boolean). Invalid values return `400 invalid_request_error`; unknown cursors also return `400`. `next_cursor` is the id to pass as `after_id` (or `before_id` when paging backwards) for the next page. Model metadata has no reliable creation timestamp, so `created_at` is omitted unless a provider supplies one; OpenBridge does not fabricate a constant date. When normalized served ids collide, OpenBridge keeps the explicit/default or canonical raw route, drops the shadowed duplicate, and warns.
- **Anthropic-native passthrough** preserves safe upstream response metadata (`request-id`, `x-request-id`, `retry-after`, `anthropic-ratelimit-*`, `x-ratelimit-*`, and equivalents) while stripping hop-by-hop headers. Transparent OpenAI translation preserves Anthropic-style `msg_` ids without double-prefixing.

## Design constraints

OpenBridge is deliberately small:

- **No runtime dependencies.** Node built-ins only.
- **No telemetry.** No analytics, no phone-home, no credential upload.
- **No global mutation.** Your `claude` config and OpenCode auth files are never
  rewritten; the child gets an isolated settings file.
- **No shell interpolation.** Model ids, paths and prompts are passed as argv,
  never through `shell: true` with an args array.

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
  `OPENBRIDGE_LIVE_CATALOG=0 openbridge --list` or check the warning from
  `openbridge --list --verbose`.
- **`/model` list is empty** — the session must be launched *through*
  OpenBridge. If `ANTHROPIC_BASE_URL` was set by hand, the local proxy is not
  there to serve the catalog.
- **"Claude Code CLI not found"** — install it
  (`npm i -g @anthropic-ai/claude-code`) or set `CLAUDE_PATH`.
- **Resume doesn't restore my model** — use `openbridge claude --resume` from
  your terminal, not Claude Code's in-session `/resume`.

The full guide, including Windows shims, free-model behaviour and ANSI issues:
[docs/troubleshooting.md](docs/troubleshooting.md).

## Development

```bash
npm run lint:syntax       # node --check on every shipped file
npm test                  # node:test suite, no network or credentials
npm run pack:check        # exactly what the release tarball contains
```

```
bin/cli.js          CLI surface, preflight, proxy startup, child launch
src/opencode.js     discovery, catalog, credentials, session state
src/proxy.js        HTTP server, Anthropic ⇄ OpenAI translation, SSE, routing
src/runner.js       claude discovery, env/settings, signal forwarding
src/spawn.js        safe cross-platform spawning
src/ui.js           banner, preflight, color/TTY degradation
test/proxy.test.js  dependency-free node:test suite
docs/               architecture and troubleshooting
website/            GitHub Pages site
```

Only `bin/`, `src/`, `README.md` and `LICENSE` ship in the tarball attached
to GitHub Releases — the package is not published to the npm registry. See
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

## Contributors

Thanks to everyone who has contributed to **OpenBridge**!

<!-- contributors:start -->
<p align="left">
  <a href="https://github.com/d-kavinraja" title="d-kavinraja (92 contributions)"><img src="assets/contributors/d-kavinraja.svg" width="64" height="64" alt="d-kavinraja"></a>
  <a href="https://github.com/Krish260653" title="Krish260653 (8 contributions)"><img src="assets/contributors/Krish260653.svg" width="64" height="64" alt="Krish260653"></a>
  <a href="https://github.com/zt90nqm" title="zt90nqm (7 contributions)"><img src="assets/contributors/zt90nqm.svg" width="64" height="64" alt="zt90nqm"></a>
  <a href="https://github.com/jay23606" title="jay23606 (5 contributions)"><img src="assets/contributors/jay23606.svg" width="64" height="64" alt="jay23606"></a>
  <a href="https://github.com/mnhimnhi" title="mnhimnhi (5 contributions)"><img src="assets/contributors/mnhimnhi.svg" width="64" height="64" alt="mnhimnhi"></a>
  <a href="https://github.com/musaaak" title="musaaak (5 contributions)"><img src="assets/contributors/musaaak.svg" width="64" height="64" alt="musaaak"></a>
  <a href="https://github.com/Dani-Google" title="Dani-Google (4 contributions)"><img src="assets/contributors/Dani-Google.svg" width="64" height="64" alt="Dani-Google"></a>
  <a href="https://github.com/liluollk" title="liluollk (4 contributions)"><img src="assets/contributors/liluollk.svg" width="64" height="64" alt="liluollk"></a>
  <a href="https://github.com/kanalia7355" title="kanalia7355 (2 contributions)"><img src="assets/contributors/kanalia7355.svg" width="64" height="64" alt="kanalia7355"></a>
  <a href="https://github.com/mikemikimike" title="mikemikimike (2 contributions)"><img src="assets/contributors/mikemikimike.svg" width="64" height="64" alt="mikemikimike"></a>
  <a href="https://github.com/mlscpqyz" title="mlscpqyz (2 contributions)"><img src="assets/contributors/mlscpqyz.svg" width="64" height="64" alt="mlscpqyz"></a>
  <a href="https://github.com/SANTHAN-KUMAR" title="SANTHAN-KUMAR (2 contributions)"><img src="assets/contributors/SANTHAN-KUMAR.svg" width="64" height="64" alt="SANTHAN-KUMAR"></a>
  <a href="https://github.com/aliang5204" title="aliang5204 (1 contribution)"><img src="assets/contributors/aliang5204.svg" width="64" height="64" alt="aliang5204"></a>
  <a href="https://github.com/cyber-suraj" title="cyber-suraj (1 contribution)"><img src="assets/contributors/cyber-suraj.svg" width="64" height="64" alt="cyber-suraj"></a>
  <a href="https://github.com/Divyanshgupta2580" title="Divyanshgupta2580 (1 contribution)"><img src="assets/contributors/Divyanshgupta2580.svg" width="64" height="64" alt="Divyanshgupta2580"></a>
  <a href="https://github.com/ladyvengean" title="ladyvengean (1 contribution)"><img src="assets/contributors/ladyvengean.svg" width="64" height="64" alt="ladyvengean"></a>
  <a href="https://github.com/Phantom6Paradise7" title="Phantom6Paradise7 (1 contribution)"><img src="assets/contributors/Phantom6Paradise7.svg" width="64" height="64" alt="Phantom6Paradise7"></a>
  <a href="https://github.com/rajvveer" title="rajvveer (1 contribution)"><img src="assets/contributors/rajvveer.svg" width="64" height="64" alt="rajvveer"></a>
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

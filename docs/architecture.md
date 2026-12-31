# Architecture

OpenBridge is a zero-dependency Node.js CLI that lets **Claude Code** talk to any
model you already configured in **OpenCode**. It does not reimplement a model
provider: it starts a short-lived local translation proxy, launches the real
`claude` binary against that proxy, and shuts everything down when Claude Code
exits.

```
┌──────────────┐   Anthropic /v1/messages   ┌──────────────────┐   OpenAI/Anthropic   ┌────────────────────┐
│ Claude Code  │ ─────────────────────────► │ OpenBridge proxy │ ───────────────────► │ Providers / serve  │
│  (child)     │ ◄───────────────────────── │  127.0.0.1:PORT  │ ◄─────────────────── │ live OpenCode API  │
└──────────────┘        Anthropic SSE       └──────────────────┘   SSE / JSON        └────────────────────┘
        ▲                                             ▲
        │ env: ANTHROPIC_BASE_URL, models, token      │ live service catalog + active credentials,
        └─────────────────────────────────────────────┘ opencode.json, offline `opencode models`
```

## Process model

One `openbridge claude` invocation owns four things:

1. **The CLI process** (`bin/cli.js`) — parses OpenBridge flags, runs preflight,
   resolves the default model, starts the proxy, spawns `claude`, and forwards
   signals.
2. **The local proxy** (in-process HTTP server from `src/proxy.js`) — bound to
   `127.0.0.1` on an OS-assigned port. It only exists while the child runs.
3. **The Claude Code child** — spawned with an isolated environment and settings
   file so your normal `claude` sessions are untouched.
4. **Optional `opencode serve` child** — started lazily for OpenCode-managed
   providers (`opencode`, `console-*`, entitled `opencode-go`) and for stream
   truncation recovery. It is closed when the proxy exits.

Nothing is installed globally by a normal run, no daemon survives the session,
and no API keys are copied or rewritten.

## Components

| File | Responsibility |
| --- | --- |
| `bin/cli.js` | Flag parsing, preflight UI, provider/catalog discovery, proxy startup, child launch, context/statusLine setup, signal forwarding, `--list` and `--version`. |
| `bin/statusline.js` | StatusLine helper: reads Claude Code's stdin JSON, queries the scoped context endpoint, and renders the live window, pre-turn usage, stale marker, and compact-soon hint. |
| `src/opencode.js` | Finds OpenCode, reads active credentials (live service/DB over stale `auth.json`) and `opencode.json[c]`, queries the live service catalog (`/api/model`, `/api/provider`, `/api/credential`, 5-minute cache) with offline fallback to `opencode models`, builds the chat-model catalog, resolves the default + haiku routes, owns `state.json`, and implements the `opencode serve` bridge. |
| `src/proxy.js` | HTTP server, scoped `/s/<tabToken>/` routes, model catalog endpoint, context status/guard endpoints, Anthropic ⇄ OpenAI request/response translation, SSE streaming, tool-call repair, routing, failover and session model pins. |
| `src/runner.js` | Finds the `claude` executable, builds the scoped child environment, writes the isolated settings file (including optional statusLine), forwards signals, guarantees proxy shutdown. |
| `src/context.js` | Context metadata/usage normalization, generic provider aliases, reserve calculation, override-conflict warning, and guard/own-window env helpers. |
| `src/context-resolver.js` | Catalog context lookup with provenance, pagination/header-aware refresh, timeout/abort, cooldown, single-flight dedupe, and config-override precedence. |
| `src/context-tracker.js` | In-memory per-tab/per-model usage tracker with TTL eviction, bounded tab count, pure projection, and `/clear` reset heuristic. |
| `src/serve-tool-bridge.js` | In-process MCP server bridging Claude Code tools to `opencode serve` custom agents over V2 `mcp.servers` + RPC. |
| `src/request-guards.js` | Host, content-type and constant-time token checks shared by the proxy and the tool bridge. |
| `src/spawn.js` | Cross-platform `spawn` helpers. Avoids `shell: true` with an args array (Node DEP0190 / command-injection hazard) and handles Windows `.cmd` shims through an explicit `cmd.exe /d /s /c` invocation. |
| `src/ui.js` | Animated preflight, provider pills, summary panel, color-depth detection, `-p`/non-TTY degradation. |
| `src/banner.js` | Startup wordmark and bridge-arch banner rendering, ANSI color/depth handling, and non-TTY, CI and narrow-terminal fallbacks. |
| `src/redact.js` | Masks URL credentials and key-like tokens in logs, error responses and `openbridge doctor` output, and bounds upstream error text. |
| `src/request-trace.js` | Builds the `--log-requests` entry for one request from a fixed list of fields and appends it to a JSON Lines file. |
| `src/version.js` | Reads the package version once, for the CLI and UI. |

## Startup sequence

1. **Parse flags.** OpenBridge flags must appear before the `claude` subcommand;
   everything after `claude` is forwarded to Claude Code untouched. `--claude`
   is an exact alias.
2. **Discovery.** Locate the OpenCode binary, `auth.json`, `opencode.json[c]`,
   the models cache, and the `claude` executable. Provider env vars (for
   example `OPENROUTER_API_KEY`) count as connected credentials. Active
   credentials from the live service `/api/credential` or OpenCode's SQLite
   store take priority over stale `auth.json` entries. For Zen
   discovery and its `/models` request, `OPENBRIDGE_ZEN_API_KEY`,
   `OPENCODE_ZEN_API_KEY`, `OPENCODE_API_KEY` and then `OPENCODE_AUTH_CONTENT`
   override stored credentials, and another provider's key is never used.
   `opencode serve` still picks its own credential for chat.
3. **Catalog.** Query the running OpenCode service (`/api/model`,
   `/api/provider`, `/api/credential`) for live names, presence, per-model
   protocol/base URL/headers and enabled state; hide disabled, 0-model and
   unentitled providers (including `opencode-go` without a live workspace). The
   result is cached for 5 minutes (`--refresh` bypasses it). If the service is
   unavailable or `OPENBRIDGE_LIVE_CATALOG=0` is set, fall back with a warning
   to `opencode models` + provider `/models` + cache.
   If `opencode models` writes more than 1 MiB to stdout, discovery falls
   back rather than using a partial catalog. Child stderr diagnostics keep
   the last 4096 characters. While waiting for `opencode serve`, each pipe
   retains only a 4096-character window plus the readiness values.
   Catalog discovery normalizes tool, reasoning and image support, modalities,
   pricing and output limits in `src/model-capabilities.js`. Each known live
   field wins over cache and then config, including an explicit false. Context
   overrides retain their existing priority. The CLI supplies membership when
   available, so a partial provider config cannot hide a cached tool veto.
   Missing tool metadata stays routable but does not match an explicit filter.
   The CLI and HTTP list share the same predicate after alias and variant
   resolution and before applying the display limit or cursor.
4. **Resolve launch routes.** `--model` / `-m` and `--haiku-model` each take
   precedence over their respective environment variables. Each explicit
   choice, including an alias, must resolve to a routable chat model in the
   synced catalog. An unresolved choice stops startup before proxy creation,
   including on resume. Only a resolved primary override locks the session.
   Without overrides, OpenBridge uses the configured defaults, optional
   favorites and provider ranking, and restores the session model on resume.
5. **Start the proxy.** Bind `127.0.0.1:0`; expose `/v1/models`,
   `/v1/messages`, scoped `/s/<tabToken>/...` routes, `/openbridge/context`,
   and `/healthz`. Each launch generates a random 256-bit proxy token; the two
   `POST` message endpoints require it (Bearer or `x-api-key`, constant-time
   comparison) and `Content-Type: application/json`, while all endpoints reject
   any `Origin` header and non-loopback `Host` values. `/healthz`, `/v1/models`,
   and `/openbridge/context` stay unauthenticated on loopback so statusLine and
   local diagnostics work without extra headers.
6. **Launch Claude Code.** Pass a scoped `ANTHROPIC_BASE_URL`
   (`http://127.0.0.1:<port>/s/<tabToken>`), a local token,
   `ANTHROPIC_DEFAULT_*_MODEL`, and `--settings <isolated file>` (with the live
   statusLine unless disabled or an existing user/project statusLine is
   preserved). Launch context metadata is forwarded as
   `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (plus `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for
   sub-1M windows); unpinned launches use the narrowest usable provider window
   above Claude Code's ~33k auto-compaction reserve as a floor, warn if the
   chosen window is small or can go stale after `/model`, print a `-m` /
   `OPENBRIDGE_CONTEXT_OWN_WINDOW=1` tip when narrower than the model's own
   window, and log the selection under `--verbose` (the selection line and
   warnings are emitted as startup notes). An explicit primary selection sets
   `ANTHROPIC_MODEL` and supplies `--model` unless Claude's own arguments already
   specify one. An explicit Haiku selection sets the child's background model
   even when restoring a session. The child inherits your environment except for
   the provider credentials in `UPSTREAM_CREDENTIAL_ENV` (`src/runner.js`: the
   Zen/OpenCode keys and inline blobs, and the keys of the built-in providers)
   and the `NODE_OPTIONS` flags that load code (`--require`, `--import`,
   `--loader`, `--snapshot-blob`). Proxy, certificate, AWS, Vertex and tool
   variables such as `GITHUB_TOKEN` are kept.
7. **Cleanup.** When `claude` exits, close the proxy and any `opencode serve`
   child, restore terminal state, and exit with the child's code.

## Request path

Claude Code speaks the Anthropic Messages API. OpenBridge translates each
request to an OpenAI-compatible chat-completions request:

- **Model reference.** Claude Code only keeps gateway ids that look like
  Anthropic ids, so every model is served as
  `claude-code/<provider>/<model-id>`. `nvidia/nemotron-…` collapses the doubled
  provider segment in the served id; routing still forwards the exact raw
  upstream id.
- **Tools.** Anthropic tool definitions become OpenAI function schemas on the
  direct lane. The `opencode serve` lane prefers the structured MCP tool bridge
  (`mcp.servers.openbridge` + hidden `openbridge` agent, merged into
  `OPENCODE_CONFIG_CONTENT`), which publishes Claude Code tools and returns
  native `tool_use` blocks. When the installed OpenCode or route does not use
  the bridge (for example free `opencode` models, older serve builds, injected
  servers, or markup-only models), it serializes the same tool definitions, the
  full multi-turn transcript (including prior `tool_use`/`tool_result` blocks),
  and a bounded system prompt into its prompt, and parses tagged
  `<openbridge_tool_call>` JSON replies back into Anthropic `tool_use` blocks.
  Streamed tool arguments are buffered and repaired (`repairJson`) before being
  emitted to Claude Code. If a serve-lane model tries to invoke an OpenCode
  built-in tool instead, the permission request is auto-rejected and reported
  as `SERVE_PERMISSION_REJECTED`.
- **Thinking text.** `think` tags in model output are stripped, including when a
  tag is split across stream chunks.
- **Translation fidelity.** `tool_choice` object forms map explicitly
  (`{type:"none"}` to `none`, `any` to `required`, `tool` to a function call);
  unknown object types fail with `400` instead of falling back to `auto`.
  `disable_parallel_tool_use: true` becomes `parallel_tool_calls: false`.
  Prior-turn `thinking` blocks are forwarded in `reasoning_content`, while
  `redacted_thinking` degrades to an explicit `[redacted_thinking]` marker;
  upstream `reasoning`/`reasoning_content` returns as a separate Anthropic
  `thinking` block, never visible assistant text. User text and images keep
  their input order, including after a `tool_result`. Text-only turns still
  use a single string with blank lines between blocks. Images inside `tool_result`
  stay `image_url` parts (falling back to `[image]` only when the source cannot
  be encoded), and legacy `function_call` responses synthesize a `tool_use`
  block so `stop_reason: "tool_use"` always has a matching block.
- **Responses.** Non-streaming upstream responses are converted to Anthropic
  JSON; streaming responses are converted to Anthropic SSE. A complete stream
  always ends with `message_stop`, including the final content delta.
  Direct OpenAI responses keep the client alias if the upstream echoes the
  target model or omits it. If the upstream reports a different model,
  `message.model` names that model. Buffered responses use the last reported
  model. Live streams use the last model seen before or on the frame that
  triggers `message_start`; later frames cannot change a sent event.
  On failover the active route label takes precedence.

### Upstream selection

For each request the proxy decides between:

1. **`opencode serve` lane** — every provider owned by OpenCode's `opencode`
   integration (`opencode` free models, `console-*`, entitled `opencode-go`,
   and live providers exposed by the local OpenCode service) runs through the
   local OpenCode service session API. `serveChat` creates a session with the
   hidden `openbridge` bridge agent when the native MCP tool bridge is active,
   or a plain session (`{ title: 'openbridge' }`, no deny-all permission rules)
   for free models/fallback paths. It pins the model, registers the turn's
   declared Claude Code tools with the bridge, sends a `msg_`-idempotent prompt
   containing the bounded full conversation history, system instructions and
   (on the prompt-tag fallback) client tool definitions, auto-rejects unexpected
   OpenCode built-in tool permissions, and polls the terminal `idle` state.
   The proxy pins the base model and sends the selected variant separately.
   Live `/api/model` variant arrays (`[{ id, settings }]`) and legacy
   name-keyed maps are normalized into one internal variant map at catalog
   ingestion, so downstream routing sees a single shape.
   An explicit `#variant` takes priority over a matching effort level.
   The proxy logs a warning once per provider and model for settings it
   cannot apply. Only foreground requests can trigger a terminal warning,
   and quiet mode suppresses it.
   Long prompts keep the newest user turn and capped instruction reminders;
   trailing system entries become separate capped reminders and oversized tool
   descriptions/schemas degrade before the user instruction is clipped.
   Two-phase inactivity caps (first progress and post-progress) fail stalled
   runs with `SERVE_STALLED` rather than hanging, while cleaning up the
   temporary session. The response `model` reports the model actually served by
   OpenCode, and upstream 401/403/404 idle errors propagate so normal
   auth/model failover can run.
2. **Provider-native lane** — third-party providers call their own
   OpenAI-compatible (`/chat/completions`) or Anthropic-compatible (`/messages`)
   endpoint with a real user credential. `openai-responses` and
   `google-interactions` models are never sent to `/chat/completions`; they are
   skipped from direct routing or surface a clear unsupported-protocol error.
   Native Anthropic relays forward safe client `anthropic-*`, `x-claude-code-*`,
   and `x-stainless-*` headers and default `anthropic-version: 2023-06-01` for
   both `x-api-key` and bearer auth when the client omits it; client-supplied
   values win. Stream truncation retries once through `opencode serve`.
   Direct requests use `OPENBRIDGE_UPSTREAM_TIMEOUT_MS` until successful SSE
   headers arrive, then `OPENBRIDGE_STREAM_IDLE_TIMEOUT_MS` between chunks
   (including heartbeats). Non-stream requests keep the absolute deadline.
   Neither timer changes the serve lane. Before routing, messages and token
   counting enforce `OPENBRIDGE_BODY_IDLE_TIMEOUT_MS` between upload chunks;
   the proxy flushes a 408 before closing a stalled connection. These three
   settings accept integer milliseconds from 1 to 2147483647; invalid values
   fall back to the defaults listed in the README.
   Direct (paid/key-backed) routes classify 429, 529, 5xx, timeouts, and
   network failures as retryable before any bytes are committed: the proxy
   backs off exponentially with jitter (honoring `Retry-After`, capped by
   `OPENBRIDGE_RETRY_MAX_MS`) and fails over to the next candidate —
   `OPENBRIDGE_FALLBACK_CHAIN` entries first, then the saved session route,
   then the default route, then remaining connected providers. All attempts
   share one `OPENBRIDGE_RETRY_DEADLINE_MS` budget and `OPENBRIDGE_MAX_ATTEMPTS`
   cap; when every candidate fails, the final error aggregates each attempt.
   The deadline bounds attempts, backoff, and time-to-headers; once SSE
   headers arrive the stream continues under `OPENBRIDGE_STREAM_IDLE_TIMEOUT_MS`
   (active streams have no total duration limit).
   Hard free-tier quota refusals stay terminal (the client is told not to
   retry) and are never failed over. The keyless `opencode serve` lane keeps
   its lane semantics: it already restarts once for plain internal failures,
   quota and timeout/stall outcomes stay terminal because a timed-out serve
   run may still be executing, and only credential (401/403) or model-missing
   (404) serve failures enter the shared failover loop. OpenCode contributes
   a failover model only when its discovered catalog lists one — there is no
   hard-coded last-resort model.

### MCP tool bridge for opencode serve

The bridge supports protocol version `2025-11-25` and returns it during
initialization when the client requests another version. JSON-RPC batches are
rejected before any item is dispatched. Tool arguments must be JSON objects
(or JSON strings encoding objects) on both the MCP and prompt-tag paths;
invalid arguments fail instead of being handed to the client as empty input.

The prompt-tag parser tracks JSON strings across chunks so a closing marker
inside an argument stays part of the argument. It retains at most 256 Ki
UTF-16 code units of tag text between chunks. Oversized calls are discarded
through the closing marker. Malformed and truncated tags produce a notice
instead of exposing their payload. A separate line of narration after a
complete object can survive a missing closing marker.

When the route is not a free `opencode` model, `src/serve-tool-bridge.js` runs
an in-process loopback MCP server. `startOpencodeServer` merges
`mcp.servers.openbridge` and the hidden `openbridge` agent into
`OPENCODE_CONFIG_CONTENT` while preserving user config; the agent denies Code
Mode (`execute`) and allows only `openbridge_*` tools. Built-in OpenCode tools
stay at the default `ask` permission and are auto-rejected
(`SERVE_PERMISSION_REJECTED`) so only Claude Code executes tools. `serveChat`
creates the session with `{ agent: 'openbridge' }` (falling back to a plain
session and prompt-tag tools if the agent is rejected or config cannot be
merged), registers only the turn's declared tools, and forwards calls as
Anthropic `tool_use` blocks. The bridge never executes a tool: `tools/call`
requires a tool declared on the matching session; `tools/list` is scoped by
`ai.opencode/sessionID` metadata (falling back to the single active turn only
when metadata is absent); detach is identity-bound; pending responses are
keyed by held HTTP response so duplicate JSON-RPC IDs settle independently and
are capped at 64 per session with disconnect release. Free `opencode` models,
invalid/non-object `OPENCODE_CONFIG_CONTENT`, older/injected serve builds, and
markup-only models use the prompt-tag `<openbridge_tool_call>` fallback.

Each bridge creates a random token. `startOpencodeServer` writes it to
`mcp.servers.openbridge.headers.Authorization`, so only the serve child gets it.
The bridge answers `401` without it, `403` for any `Origin` or a non-loopback
`Host`, and `415` for a POST that is not JSON.

`serveChat` lists pending tool permissions on every poll. While that list cannot
be read (a transport error, an HTTP error or a reply that is not a list), the
poll is not used: no text is streamed and no answer is accepted. Three failures
in a row, or one `401`/`403`/`404`, end the run (`SERVE_PERMISSION_REJECTED`, or
the transport error) and delete the session. A client tool call that arrives over
the bridge ends the run without this check; Claude Code still approves that tool.

Genuine quota refusals return `429 rate_limit_error` with integer `retry-after`,
`x-should-retry: false`, a human-readable reset time, and honest retry guidance.
`OPENBRIDGE_TRANSLATION=always-openai` forces OpenAI translation even for
Claude-family ids.

## Session model memory

Claude Code sessions are identified with a stable contract, in this order:

1. Explicit headers: `x-openbridge-session-id`, then `x-claude-session-id`, then
   `x-session-id`.
2. Body metadata: `metadata.session_id` / `metadata.sessionId`, then
   `session_id` / `sessionId`.
3. Existing Claude extraction patterns from `metadata.user_id` / `user_id`.
4. The CLI `--resume <id>` / proxy `resumeSessionId` / `sessionId` fallback.

A malformed or conflicting explicit header is authoritative but invalid: it is
rejected as an ephemeral session and never falls through to body metadata or
another session's pin. Missing or ambiguous identity is likewise ephemeral
(`null`), so unrelated requests never share a saved pin. The session lookup on
the request path uses an async state read with a 5-second stat-validated cache
(and immediate post-write updates); other processes' writes invalidate it via
file metadata changes. Sync and async readers cache a snapshot only when the
file identity, size and timestamps match before and after reading. A read
overlapping a replacement can still see the previous pin, but the next lookup
does not reuse it under the replacement's metadata.

A `/model` pick is stored in:

```
~/.cache/openbridge/state.json          # honours XDG_CACHE_HOME
```

The file keeps at most the 100 most recent sessions and the preferred global
`lastModel` from the latest explicit foreground `/model` choice (plus any gateway
model captured from Claude's user settings before cleanup). Fresh sessions use
that saved preference, then configured defaults, then a deterministic
chat-capable fallback (StarCoder-style completion-only models are penalized and
skipped when another provider has a chat model). `openbridge claude --resume`
reconciles that session's pin as the effective launch route/default; bare
`--resume` restores the pin when Claude sends the launch default. Modern launches
set `ANTHROPIC_DEFAULT_MODEL` and keep launch `--settings` empty (no `model` key),
so Claude's own `/model` setting outranks the fallback; `-m` locks only that run.
Route context metadata (including display-name slug aliases) feeds
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, with `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for
sub-1M routes. Unpinned launches use the narrowest usable chat-model window in
the launch provider's catalog (skipping windows at or below Claude Code's ~33k
auto-compaction reserve) as a safe floor and warn when in-session `/model`
switches can hit a different or stale window; `-m` locks the exact launch model
window. A launch window at or below the reserve keeps its exact truthful value
and emits a compatibility warning because Claude Code can reject prompts locally
before OpenBridge sees them. `/clear`, `/model`, and resume never rewrite the
running process's window; `--verbose` logs the selected window and `/context`
is the runtime check.

### Scoped tabs and live context

Each `openbridge claude` launch may use a scoped base URL
`http://127.0.0.1:<port>/s/<tabToken>`; the proxy validates the opaque token,
attaches the tab identity, and rewrites internally to the standard `/v1/*`
paths. The scoped `GET /s/<tabToken>/openbridge/context` endpoint returns
metadata-only context state for that tab, optionally projecting a selected
`?model=` without modifying prompt history — it is a strictly pure projection:
no tab creation, `activeModel`/usage writes, or TTL/`updatedAt` mutation.
`src/context.js` normalises provider context fields (including generic aliases
like `max_context_length`, `inputTokenLimit`, `max_output_length`, and
`top_provider.max_completion_tokens`) and token usage (cached tokens counted
once), and `src/context-resolver.js` preserves provenance (`live-api`,
`provider-models`, `models-dev`, `cache`, `config-override`, `unknown`) with
bounded single-flight refresh for missing/stale models, cooldown, timeout,
abort, richer-metadata merge, and config-override precedence (local config
wins; upstream value is retained for accurate conflict warnings). Provider
`/models` fetch follows pagination (up to 5 pages), forwards provider headers,
and enriches live-service entries with direct provider metadata when context is
missing. `src/context-tracker.js` keeps per-tab/per-model usage in memory only
(TTL eviction; never written to `state.json`), ignores background/auxiliary
requests for model/turn updates, resets only the cleared tab for a same-session
drop to one fresh message after a multi-message conversation, and updates once
per winning completed response across direct, serve, and native lanes. Native
SSE/JSON usage capture merges only non-null fields and flushes decoder/trailing
events. A pre-flight guard rejects known-limit overflows with a 400
`invalid_request_error` at `budget = limit - reserve` before dispatch and
reports that effective budget in the message; unknown limits pass through and
`OPENBRIDGE_CONTEXT_GUARD=0` disables the guard. Per-launch isolated
`--settings` may install `bin/statusline.js` (disabled with
`OPENBRIDGE_DISABLE_STATUSLINE=1`; an existing custom statusLine from user
settings or project `.claude/settings.json` / `.claude/settings.local.json` is
preserved unless `OPENBRIDGE_STATUSLINE_OVERRIDE=1`). Before the first completed
turn the status line shows Claude Code's stdin `current_usage` /
`total_input_tokens` with a `[pre-turn]` marker instead of a zero tracker
baseline. Claude Code's built-in `/context` denominator remains launch-frozen;
use `openbridge -m <provider>/<model> claude --resume <session-id>` (flags
before `claude`) to start a fresh process with the new model's window and
preserved history. The frozen built-in `/context` on `/model` (#180) and the
`/clear` local baseline (#181) are Claude Code upstream behaviors; OpenBridge
reports the live window and baseline accurately in the statusLine.

The same file stores `favorites: [{ provider, modelId, addedAt, note? }]`
(deduplicated case-insensitively, capped at 50). Favorite writes use the shared
locked read-modify-write helper, preserving sessions and unknown top-level keys;
`/v1/models` exposes `is_favorite` and supports the `favorite=true|false` filter.
Auto-selection only consults favorites when `OPENBRIDGE_PREFER_FAVORITES=1`, after
explicit flags, saved session pins, and configured defaults.

Resuming must happen from the terminal. Claude Code's in-session `/resume` goes
through its background daemon, which does not inherit the local gateway
environment, so the model cannot be restored that way.

An explicit raw `<provider>/<model>` request bypasses a usable stored session pin
for that request and does not replace the pin or update the global `lastModel`
preference; generic aliases (`sonnet`, `haiku`), background helpers, and bare
`--resume` defaults still restore the pin. If the saved pin's provider is
unavailable or invalid, a successful explicit/failover route still heals it.

### Pin self-healing

If a stored session pin points at a provider that now returns 401/403 (expired
key, revoked access) or a route that returns `404 model_not_found`, the proxy
fails over to a working route (marking providers invalid only for credential
failures) and rewrites the session entry only after the alternative route
actually served the answer. Session pins are never saved before a request
succeeds, so a failed or missing model cannot poison a future resume.

### Aliases and pin concurrency

`opencode.json[c]` can define `aliases` and `background_model`, and accepts
both `provider` and the legacy `providers` map; OpenBridge merges them into one
effective `provider` map with `provider` winning within a file and later config
files winning across files. `OPENBRIDGE_ALIASES` (JSON or
`name=provider/model` pairs) supplies per-launch aliases. Targets are validated against the connected chat catalog before the
proxy starts: a missing target raises `INVALID_ALIAS_TARGET`, while a malformed
map raises `INVALID_ALIAS_CONFIG`. Aliases resolve before built-in tier names,
so a configured alias wins. Tier detection is anchored to the whole model id
(`haiku`, `sonnet`, `opus`, `small-fast`, `background`, etc.); a provider model
such as `acme/opus-coder-v2` is not misclassified.

Background/alias routing checks the session's usable active route first (the
`preferredRoute`), then the requested/background route, haiku route, and default
route, skipping providers whose credentials failed in this process. If there is
no usable session route, the configured background alias or `background_model`
is used before the default.

State writes are optimistic: `state.json` carries an overall `revision`, and
each session entry carries its own `revision`. Normal and heal writes pass the
revision and expected model they read; `rememberSessionModel` compares both
inside the state lock before writing and returns `false` on a conflict. A stale
writer therefore cannot overwrite a newer user pick, and a heal cannot regress a
pin that changed while the request was in flight.

## Streaming and truncation recovery

Translated chat-completions streams request `stream_options.include_usage`.
If a provider returns HTTP 400 or 422 and names that option in a validation
error, the proxy retries once without the option before writing any events.

Live and buffered SSE readers accept LF, CRLF and bare CR line endings. A CR
ends the line immediately, and a following LF in the next chunk does not
create a blank line. This keeps multi-line data together and lets both paths
recognize terminal markers and provider errors. Native passthrough forwards
the original bytes unchanged.

Foreground text streams immediately. `message_start` uses the counts available
at that point, estimating missing input from the request and starting missing
output at zero. The proxy keeps the latest reported value for each count,
including zeroes and usage-only chunks after `finish_reason`. The final
`message_delta` reports those totals. Buffered streams and JSON completions
converted to SSE start with input and cache counts and zero output tokens.
The final delta carries the full output count. Treat usage as cumulative.

On the serve lane a `message_delta` with a null `stop_reason` is a progress
estimate. Replace the running count and keep reading content. Only a non-null
stop reason signals the final delta. If a translated stream fails mid-block,
the bridge closes the open text or thinking block before `error` and
`message_stop`. Unfinished tool arguments stay buffered and are discarded.

Cache reads (`cached_tokens`) and writes (`cache_write_tokens`) in
`prompt_tokens_details` are deducted from `prompt_tokens` and reported as
`cache_read_input_tokens` and `cache_creation_input_tokens` respectively.
Only missing output counts are estimated from text and tool argument lengths.
After a foreground truncation, the proxy adds an estimate for the recovered
text to the partial answer's output count.

Two failure modes are handled explicitly:

- **Background / alias requests** (`claude-haiku-*` and internal alias traffic)
  are buffered until the upstream stream finishes. Nothing is emitted to the
  client until a complete answer exists, so a dropped stream cannot inject a
  half sentence into Claude Code's screen.
- **Foreground requests** track each OpenAI tool index independently. The
  bridge joins name and ID fragments, ignoring exact repeats of the field
  assembled so far. A live tool emits once it has an ID, a name and complete
  JSON arguments, even if an earlier call is still pending. At normal finish,
  remaining tools flush in first-seen order with argument repair and a
  generated ID if needed. On truncation the bridge drops unfinished
  tools, emits the buffered text and retries through `serveChat` at the next
  consecutive index. It surfaces an error if that recovery also fails.

For translated streams, the HTTP status can already be 200 when an error
arrives. A provider error, a failed body read or an invalid JSON fallback
ends the stream with an error and counts as a failed attempt (502 internally).
It cannot save a session selection. An explicit error at EOF takes precedence
over retrying a buffered answer that lacks a terminal frame.

Native Anthropic SSE is relayed byte for byte. For accounting, the relay
expects a complete `message_start` followed by a complete `message_stop`.
An error event, a failed read or a missing terminal frame counts as a failed
attempt even if HTTP 200 was already sent. The relay keeps usage observed
before failure, skips session pinning and never retries a committed response.

The MCP bridge scopes `tools/list` to `ai.opencode/sessionID` in request
metadata. Clients omitting that key see tools only when one turn is attached.
Reusing a session ID retires the old registration; its detach callback cannot
affect the new turn. Each turn holds at most 64 pending HTTP responses, even
when JSON-RPC IDs repeat. Disconnecting releases a slot without ending the turn.

When the MCP bridge receives a tool call, `serveChat` waits for 120 ms of quiet
after the most recent call, even if a normal message poll wakes up sooner.
Calls received during the final narration read join the same batch. The final
read also streams any new narration before the pending tool calls. This is
a bounded collection window. Calls after session detachment cannot join it.

`serveChat` polls an `opencode serve` session until the latest assistant message
is terminal (its `idle` item, or a stable completed legacy message), rejects on
timeout or inactivity rather than returning a partial message, and never
mistakes a tool-call step for a final answer. The prompt is built from every
conversation turn, retaining the newest user turn and capped trailing
instruction reminders while compressing tool schemas, headers, and older turns
when the `OPENBRIDGE_SERVE_PROMPT_MAX_CHARS` budget is exceeded; tool-call tags
in the final answer become native `tool_use` blocks. A run with no progress
before first output is capped by
`OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS` (default 300000), and one that
stops progressing after output is capped by `OPENBRIDGE_SERVE_STALL_TIMEOUT_MS`
(default 180000); both are bounded by the outer `OPENBRIDGE_SERVE_TIMEOUT_MS`
(default 900000). Before headers, both deadlines return HTTP 504 with
`api_error`. The outer deadline (`SERVE_TIMEOUT`) sets `x-should-retry: true`,
while inactivity (`SERVE_STALLED`) sets `x-should-retry: false`.
Once even a keepalive has committed HTTP 200, neither deadline can send a
retry header. Both close any open block and end the stream with one
non-retryable `invalid_request_error` event followed by `message_stop`.
The temporary OpenCode session is always deleted in `finally`.
When a genuine quota refusal is raised, the error carries the upstream status and
`retryAfterMs` so the proxy can show reset time and retry guidance without
suggesting Go unless the workspace is entitled.

## TTY and output discipline

- Banner animation follows its actual target stream (stdout normally, stderr
  in print mode) and falls back to a plain frame when that stream is not a TTY.
  Interactive preflight steps/summary require both stdout and stderr to support
  ANSI, so a piped stdout or piped stderr never receives escape sequences.
- OpenBridge is not in `claude -p` print mode; `NO_COLOR`/`OPENBRIDGE_NO_UI=1`
  disable all ANSI output.
- Once the interactive TUI owns the terminal, the proxy is put in quiet mode so
  no background log line can corrupt the screen. `setQuiet(true)` silences both
  the `logger` and the `warn` callback of `startProxy`; a one-time warning held
  back this way is given after `setQuiet(false)`. With `--verbose` the CLI does
  not enable quiet mode.
- `--log-requests` writes to a file, never to the terminal, and works with or
  without `--verbose`. Library users pass `onRequestTrace` to `startProxy` and
  get the same entries as objects.
- `--verbose` writes routing and translation logs to stderr, never stdout. Log
  lines are redacted by `src/redact.js` first.
- `-p`/non-TTY mode prints a one-time authentication hint instead of animation.

## Child-process safety

`src/spawn.js` never passes an args array together with `shell: true`. On
Windows, npm shims (`.cmd`/`.bat`) are resolved and invoked as:

```
cmd.exe /d /s /c "<quoted command>"
```

with `shell: false`, `windowsVerbatimArguments: true`, and MSVCRT-style argument
quoting. Every `cmd.exe` metacharacter in a quoted argument (`% ! ^ " & | < > ( )`)
is caret-escaped twice: once for the outer `cmd.exe` pass and once for the shim
line that forwards `%*`, so `%VAR%` and `!VAR!` patterns arrive literally. This
removes the DEP0190 warning, avoids command injection and variable expansion
through prompts, model names, or user paths, and keeps behavior identical on
macOS and Linux.

Temporary Claude `--settings` files are created in a dedicated per-launch
directory (`<cache>/openbridge/launch-settings-<pid>-<timestamp>/settings.json`)
with restricted permissions (`0700` directory, `0600` file where supported).
They are removed on normal exit and signal shutdown; a startup sweep removes
stale launch-settings files/directories older than 24 hours left by crashes
while preserving fresh ones and `state.json`.

The guard for the user's own `settings.json` waits up to two seconds for
its lock. If it cannot acquire the lock, it skips capture and repair for
that attempt. A live selection capture may itself be waiting on the state
lock, so only unowned legacy locks expire after five seconds. Both guards
check the acquisition token before releasing a lock. If stale recovery
moves a replacement lock, it attempts to restore it with an exclusive hard
link. If another writer took the path or the filesystem cannot create the
link, recovery leaves the displaced file at its unique `.stale` path.

Process-tree cleanup is shared by `opencode serve` and `opencode models`:

- **POSIX (Linux/macOS):** children are spawned in their own process group
  (`detached: true`). Cleanup sends `SIGTERM` to the whole group
  (`process.kill(-pid, 'SIGTERM')`) and escalates to `SIGKILL` after a 1.5s
  grace period if the child has not exited; exit/close events cancel the
  escalation timer. If the child was not a group leader, it falls back to
  `child.kill()`.
- **Windows:** cleanup runs `taskkill /pid <pid> /T /F` so `.cmd`/`.bat` shims
  and their real child processes are terminated together. If `taskkill` cannot
  be spawned, errors, or exits non-zero, cleanup falls back to `child.kill`.
- **Pending `opencode serve` startup:** `closeServe` aborts the startup
  `AbortController`, kills the spawning child, awaits pending startup for up to
  500ms, and closes any server that resolves late instead of caching it.
  Startup timeout/abort paths remove data and abort listeners and clear timers;
  `server.close()` and `proxy.close()` are safe to call more than once.

## Testing

`npm test` runs the dependency-free `node:test` suites under `test/*.test.js`:

- model-id serving and normalization
- routing and provider failover
- live service catalog sync, credential priority, console providers and `opencode-go` gating
- `serveChat` full-history/tool prompt serialization, tool-call parsing, permission auto-reject, quota messaging, failover status propagation, and dead-server recovery
- SSE conversion, tool-call repair, think-tag stripping
- per-session model isolation and resume
- truncation recovery and timeout rejection
- context metadata/aliases, resolver refresh/cooldown/single-flight, tracker isolation/reset/tab caps, scoped proxy context routes, overflow guard, native SSE usage capture, statusLine rendering, and statusLine settings preservation
- poisoned-pin healing and compliance checks (no retired keyless public-lane/spoofed identity code)

No network or external service is required: upstream calls are stubbed and local
loopback servers exercise the real proxy. POSIX-only permission tests skip on
Windows.

## Extending

- **New built-in provider:** add an entry keyed by provider ID with `baseUrl`
  and `compat` in `PROVIDER_DIRECTORY` in `src/opencode.js`. For environment
  credentials, `envKeyNamesFor` checks names from the model cache's `env`
  list first, then a name derived from the provider ID (e.g. `my-provider`
  becomes `MY_PROVIDER_API_KEY`). Add the ID to `PROVIDER_PRIORITY` if it
  should be preferred during default route selection.
- **New wire format:** add a translator in `src/proxy.js` and select it in the
  request/response path; keep the Anthropic surface stable.
- **New UI:** keep the `src/ui.js` / `src/banner.js` degradation contract (TTY,
  `NO_COLOR`, `OPENBRIDGE_NO_UI`, print mode) so automation never receives ANSI
  noise.

## Design constraints

- **Zero runtime dependencies.** Only Node built-ins.
- **Local only.** The proxy binds to `127.0.0.1`; credentials never leave the
  machine except in requests to the provider you configured.
- **Small, single-purpose modules.** `src/proxy.js` is intentionally the largest
  file because it is the protocol boundary; new behavior should be added as
  focused helpers with tests.
- **Never regress the Claude Code screen.** Background work is silent; only the
  foreground request may stream.

## Universal bridge (`--source`, other clients, `serve`)

`openbridge <client>` for clients other than Claude Code, any launch with
`--source`, and `openbridge serve` use a second path that does not need OpenCode.

```
client ──► ingress route ──► canonical request ──► backend ──► canonical events ──► client format
```

- **`src/protocols/`** has one adapter per wire format: Anthropic Messages, OpenAI
  Chat, OpenAI Responses and Gemini. Each converts to and from one internal
  request and event shape, so a new format needs one adapter, not one per pair.
  When forwarding a multimodal user message to OpenAI Chat, the adapter keeps
  text and images in input order, including after a tool result.
  The internal usage counts separate uncached input, cache reads and cache
  writes. Messages exposes those separately; OpenAI and Gemini prompt totals
  include all three, even when a CLI reports usage only at the end of a stream.
  Gemini and Chat usage updates replace only the counts present in each frame,
  so a final output count does not erase earlier prompt and cache totals.
  In non-streaming Responses output, adjacent text blocks share a message.
  A reasoning summary or tool call ends that message so items stay in order.
  In streaming Responses output, Chat `length` and Gemini `MAX_TOKENS` produce
  `response.incomplete` with reason `max_output_tokens`. Gemini `SAFETY` maps
  to the same event with reason `content_filter`.
  A top-level error in a Gemini or OpenAI Chat SSE frame ends the translated
  turn as a failure. Responses clients receive one `response.failed` and the
  partial turn is not stored for continuation, even if a finish reason or
  `[DONE]` follows. OpenAI Chat streams that end without either a finish
  reason or `[DONE]` also fail rather than saving a partial reply.
  For Gemini function responses without IDs, the adapter matches unused calls
  from the latest model turn by function name, in call order. Within a response turn, each
  explicit ID takes precedence so parallel calls stay distinct across protocols.
  Gemini streams keep each thought signature on the corresponding thinking
  or function-call part, including calls flushed at the end of a stream.
- **`src/backends/`** finds providers. HTTP backends are called directly. CLI
  backends (`claude-cli`, `codex`, `agy`) run the user's signed-in CLI as a model.
- **`src/clients/`** sets each client's environment and arguments for one launch.
  OpenCode accepts `--print-logs` and `--log-level` before `run`. A client-side
  model override (including `-mVALUE` for OpenCode, Codex and Gemini) takes
  precedence over the model OpenBridge would inject.
  It does not edit the client's own config files.

Rules the CLI backends rely on:

- **The inner CLI never acts.** Its tools are disabled by its own flags and deny
  rules, not by the prompt, and it runs in an empty temporary directory. Claude's
  `Read` deny rule also stops `@path` mentions from attaching local files. If a
  CLI version does not know a flag, the request fails instead of running unprotected.
- **Tool calls go back to the client.** Claude's calls are caught by a loopback MCP
  server that lives for one request. Codex and AGY reply with a JSON line.
- **Nothing is cut silently.** AGY truncates any message over 192 KiB, so longer
  prompts are sent as several messages. A prompt that still does not fit returns
  HTTP 400 `prompt is too long`, which clients answer by compacting.
- **Effort** is one scale from `none` to `ultra`. Each backend gets the highest
  level it supports that is not above the request. Limits learned from a rejection
  are remembered for the session.
- **Responses history** is keyed by provider and model, so a `previous_response_id`
  can never replay one account's conversation on another.
- At most four processes run per CLI. Waiting and running requests stop when the
  client disconnects. Exhausted quota returns a 429 marked as not retryable.

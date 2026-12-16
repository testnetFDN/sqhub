# BUILD PROMPT - SubQ Hub, from zero to 100%

You are building **SubQ Hub** (`sqhub`) from scratch in an empty directory. This
prompt is the complete specification: file tree, formats, behaviour, tests and an
acceptance checklist. Build all of it, then verify against the checklist. If
something is ambiguous, choose the simplest behaviour that satisfies the
checklist and keep going.

SubQ Hub is a **local model gateway** plus a **desktop control panel** for Linux.
One HTTP endpoint on the user's machine serves SubQ models to every coding
harness (OpenCode, Codex, Antigravity, Claude Code, ZCode), speaking both the
OpenAI and the Anthropic protocol. The panel has exactly two menus:
**Harnesses** and **Providers**.

## Non-negotiable rules

1. **Zero npm dependencies.** Node's standard library only (`node:http`,
   `node:https`, `node:fs`, `node:path`, `node:crypto`, ...), ES modules,
   Node >= 22. The desktop window is Python + GTK 3 + WebKit2.
2. **Every path comes from the environment at run time**: `$HOME`,
   `XDG_CONFIG_HOME`, `XDG_DATA_HOME`. Never hardcode `/home/<user>`.
3. **Never store or ship an API key.** Keys live in the user's own config file
   (mode 0600) or in `$SUBQ_API_KEY`; always mask them when printing
   (`...last4`). The repo must contain no key.
4. **Never write to a harness's config unless the user connects it** from the
   app. All harnesses start disconnected.
5. SubQ models are **locked**: they always stay in the model list and cannot be
   removed. Each user brings their own key.
6. No third-party service is required. The gateway is the whole backend.

## File tree

```
sqhub/
  package.json            name sqhub, type module, bin {sqhub: ./bin/sqhub.mjs},
                          engines node >=22, scripts {test, start}
  bin/sqhub.mjs           #!/usr/bin/env node, runs the CLI, prints errors as "sqhub: <msg>"
  src/config.mjs          config paths, defaults, load/save, keys, gateway URL
  src/catalog.mjs         SubQ model list, cached catalog, per-model context limits
  src/harness.mjs         adapters for each harness + detection + wiring
  src/agents.json         static catalog of known agent config paths
  src/gateway.mjs         HTTP server, proxy, Anthropic bridge, dashboard HTML/CSS/JS
  src/anthropic.mjs       Anthropic Messages <-> OpenAI Chat Completions conversion
  src/icons.mjs           generated SVG icons + brand-mark resolution
  src/pack.mjs            one request that carries whole directories
  src/cli.mjs             command line entry
  desktop/sqhub_desktop.py GTK3 + WebKit2 window around the dashboard
  scripts/install-user.sh per-user install / --uninstall
  scripts/build-deb.sh    builds dist/sqhub_<version>_amd64.deb
  assets/app-icon.svg     the app icon (hub motif, SubQ palette)
  assets/brand-icons/     optional brand marks (svg/png) named after products
  test/*.test.mjs         node --test suites
```

## src/config.mjs

- `configDir()`: `$SQHUB_CONFIG_DIR` if set, else
  `$XDG_CONFIG_HOME/sqhub` (default `~/.config/sqhub`).
- `dataDir()`: `$SQHUB_DATA_DIR` if set, else `$XDG_DATA_HOME/sqhub`
  (default `~/.local/share/sqhub`).
- `configPath()`: `<configDir>/config.json`.
- `defaultConfig()`:

```json
{
  "version": 1,
  "gateway": { "host": "127.0.0.1", "port": 18080 },
  "upstream": {
    "subq": {
      "name": "SubQ",
      "baseURL": "https://api.subq.ai/v1",
      "protocol": "openai-chat",
      "apiKey": "",
      "keys": [],
      "fetchModels": true
    }
  },
  "providers": {},
  "models": { "extra": [] },
  "harnesses": {}
}
```

- `loadConfig()` deep-merges the file over the defaults; a missing file returns
  the defaults. `saveConfig()` writes pretty JSON, creating the directory.
- `subqKeys(cfg, env)`: `[env.SUBQ_API_KEY, ...cfg.upstream.subq.keys, apiKey]`,
  trimmed, non-empty, **deduplicated**.
- `gatewayURL(cfg)`: `http://<gateway.host>:<gateway.port>`.

## src/catalog.mjs

- `BUILTIN_SUBQ_MODELS`: `subq-savant-1.4`, `subq-savant-latest`,
  `subq-snap-1.1`, `subq-snap-1.2`, `subq-snap-latest`, `subq-snap-1.3`,
  `subq-snap-preview`.
- `refreshCatalog(cfg, env)`: GET `<baseURL>/models` with the key; keep the ids;
  cache them in `<dataDir>/catalog-subq.json` as
  `{fetchedAt, models: [ids]}`. Also read any limit field the provider returns
  (`context_length`, `context_window`, `max_context_window`,
  `max_context_tokens`, `maxContextLimit`, `contextWindowSize`) and save it.
- `subqModelIds()`: union of builtin and cached ids, sorted.
- `allModels(cfg, env)`: `subq/<id>` entries marked locked, then configured
  extras. Each entry is `{id, provider, upstreamId, locked}`.
- **Per-model context limits** (`<dataDir>/model-limits.json`, `{id: tokens}`):
  - `fallbackContext(id)`: Savant 4194304, Snap 393216.
  - `contextLimit(id, env)`: remembered value, else the fallback.
  - `probeContextLimits(cfg, env)`: for each model, POST a tiny chat request
    with an absurd `max_tokens` (e.g. 99999999). The API rejects it before
    generating and the error says `context window of <N> tokens`; parse `<N>`
    and remember it. No key means no probe. Run this after a catalog refresh.
- `providerFor(cfg, model, env)`: for SubQ returns
  `{baseURL, apiKey (rotate through the keys), protocol}`; for a configured
  provider returns its entry from `cfg.providers`.

## src/harness.mjs

A harness adapter has `title`, `path()`, `wire(cfg, models)` and `unwire()`.
`wire` returns `{path, changed: [strings]}`. Detection uses the **exact**
config file (or its directory) - not parent folders. `harnessStatus()` returns
`{name, title, path, wired, detected, model}`. `harnessList()` shows only
harnesses installed on this machine: the native adapters plus catalog agents
that exist (marked `supported: false`, shown as detected, no adapter yet).
`setHarnessModel(cfg, name, model)` stores the choice in
`cfg.harnesses[name].model`.

`src/agents.json` is a static list of `{title, path}` entries for known agents
(include a few dozen; `~` is expanded at run time). It only supplies paths -
nothing is called or written.

Adapters (all default OFF, only written on connect):

| name | title | config path | what wire writes |
|---|---|---|---|
| `opencode` | OpenCode | `$XDG_CONFIG_HOME/opencode/opencode.json` (default `~/.config`) | `providers.sqhub = {name: "SubQ Hub", npm: "@ai-sdk/openai-compatible", package: "aisdk:@ai-sdk/openai-compatible", settings: {baseURL: "<gw>/v1", apiKey: "sqhub"}, models: {<id>: {name: <id>, limit: {context: contextLimit(id), output: 32768}}}}`; if a model is chosen also `model = "sqhub/<id>"`. Unwire deletes `providers.sqhub` and the `model` if it starts with `sqhub/`. |
| `codex` | Codex CLI | `~/.codex/config.toml` | A marked block (`# >>> sqhub (managed by SubQ Hub)` ... `# <<< sqhub`) with optional `model`, `model_provider = "sqhub"`, `model_context_window`, `model_max_output_tokens`, then `[model_providers.sqhub]` with `name`, `base_url = "<gw>/v1"`, `env_key = "SQHUB_API_KEY"`. Unwire removes exactly that block. |
| `agy` | Antigravity | `~/.antigravity/settings.json` | `models.listSource = "<gw>/v1/models?format=antigravity"`, `gateway = {enabled: true, url, apiKey: "sqhub", wireProtocol: "openai"}`, optional `models.defaultModelId`. Unwire disables the gateway and removes `listSource`. |
| `claude-code` | Claude Code | `~/.claude/settings.json` | `env.ANTHROPIC_BASE_URL = <gw>`, `env.ANTHROPIC_API_KEY = "sqhub"`, optional `ANTHROPIC_MODEL` and `CLAUDE_CODE_MAX_CONTEXT_TOKENS = contextLimit(pick)`. Unwire removes them. |
| `zcode` | ZCode | `~/.zcode/v2/config.json` (or `~/agent/projek/.zcode/v2/config.json` if that exists) | `provider.sqhub = {name, kind: "anthropic", options: {apiKey: "sqhub", baseURL: <gw>}, enabled: true, source: "custom"}`. Unwire deletes it. |

## src/gateway.mjs

`createGateway(cfg, env)` returns an `http.Server`. Everything is served from
memory; no external assets.

Routes, in this order:

1. `GET /` - the dashboard (below).
2. `GET /health` - `{ok: true}`.
3. `GET /icons/...` - `p/app` (the app icon), `p/subq` (SubQ mark), `h/<name>`
   (a harness's brand mark if one matches its title, else a generated icon),
   or any model slug. Brand SVGs using `currentColor` are recoloured for the
   dark page. Unknown icon: 404.
4. `GET /api/state` - `{gatewayUrl, running, keySet, provider: {name, baseURL,
   protocol, fetchModels, keys: [{hint}]}, harnesses: [...], models: [{id,
   locked, icon}]}`. `running` is a 1.5 s health check against itself.
5. `POST /api/*` with a JSON body (1 MB cap): `wire`/`unwire` `{name}`,
   `harness-model` `{name, model}` (save and, if connected, rewrite the harness
   at once), `refresh` (refresh the catalog + limits), `provider` `{name,
   baseURL, protocol, fetchModels}`, `key-add` `{key}`, `key-remove` `{index}`.
   Errors are `{error: {message}}` with a 4xx.
6. If `cfg.gateway.apiKey` is set, every `/v1/*` request must carry it as
   `Authorization: Bearer` or `x-api-key`, else 401.
7. `GET /v1/models` - OpenAI list: `{object: "list", data: [{id, object:
   "model", owned_by, name, locked, context_length, max_output_tokens, icon}]}`.
   With `?format=antigravity`, return `{list: [{modelId, displayName,
   maxTokens, maxOutputTokens, supportsImages, supportsThinking}]}` instead
   (context per model; output 32768).
8. `POST /v1/chat/completions`, `/v1/completions`, `/v1/responses` - proxy.

**Proxying.** Parse the body, resolve the model (by `id` or `upstreamId`),
replace `body.model` with the upstream id, pick an upstream key, and send the
request to `<baseURL><path>`. Forward the response status, content type and
body chunk by chunk (streaming included). Errors use the OpenAI shape
`{error: {message, type, code}}`; a connection failure is a 502
`"<provider>: <reason>"`. Use `node:http`/`node:https` for upstream calls (no
5-minute waiting limit) with our own 30-minute abort, `Content-Length`, and one
retry when the connection drops before the response starts.

**Anthropic bridge.** `POST /v1/messages` accepts an Anthropic Messages body.
If the selected provider speaks Anthropic natively, forward it as-is to
`<baseURL>/messages` with `x-api-key`, `anthropic-version` and Bearer auth.
Otherwise convert to OpenAI (`src/anthropic.mjs`), call
`<baseURL>/chat/completions`, and convert the reply back. `POST
/v1/messages/count_tokens` returns `{input_tokens}` estimated as bytes/4.

`src/anthropic.mjs` must handle: `system` (string or blocks), text/image
blocks, `tool_use` (assistant -> OpenAI tool_calls), `tool_result` (user ->
role `tool` with `tool_call_id`), `stop_reason` mapping, usage, and streaming
SSE events `message_start`, `content_block_start`, `content_block_delta`
(text and tool input), `content_block_stop`, `message_delta`, `message_stop`.

## The dashboard (inside gateway.mjs)

Dark, clean, monospace only for paths/ids. SubQ's own palette: yellow
`#fee235`, blue `#2f499e`, green `#3f7d3c`, orange `#ea5324`, gray `#888888`,
plus a 3px five-colour stripe at the top of the page. Flat dark background
(`#080d16`), no overlapping glows.

- Header: app icon, title `SubQ Hub` (the Q in yellow), tagline, status pills
  for the gateway URL and whether a key is set.
- Two tabs, `Harnesses` and `Providers` (segmented control).
- **Harnesses**: a `Connected` list (each card: icon, title, path, toggle,
  model `<select>`), then `Available` with a count and a filter input. Only
  installed harnesses appear. Toggling calls wire/unwire; changing the select
  calls `harness-model`.
- **Providers**: the SubQ provider card (display name, base URL, protocol
  select, fetch-models toggle), Accounts (each key masked, add/remove), and
  Models as a grid of cards - each with a lock icon when locked - never a
  long vertical list.
- All rendering is done client-side from `/api/state`; POST actions show a
  toast on success or error, then re-render.

## src/icons.mjs

- `initials(id)`: first letters of the first two non-version parts
  (`subq/subq-savant-1.4` -> `SS`).
- `palette(id)`: deterministic HSL colours from a sha256 hash.
- `iconSVG(id)`: 128x128 SVG, gradient background (rounded square, blob or
  hexagon chosen by the hash), centred initials.
- `iconSlug(id)`: `[^A-Za-z0-9._-]+` -> `_`.
- `writeIcon(id, env)`: writes `<dataDir>/icons/<slug>.svg`.
- Brand marks: `brandIcon(title)` looks in `assets/brand-icons` for the
  longest matching file name (`norm`, `dashed`, `-color` variants, aliases
  such as vscodium -> vscode). No match means the generated icon.

## src/pack.mjs

`sqhub pack <path...> --ask "..." [--model id] [--max-bytes N] [--out file]`
sends whole files/directories as **one** request (no chunking, no retrieval).

- Walk recursively, skipping `.git`, `node_modules`, `dist`, `build`, `out`,
  `target`, `.cache`, `.next`, `.venv`, `venv`, `__pycache__`, `.idea`, `.gradle`,
  `vendor`, `coverage`, `.turbo`, `.parcel-cache`. Read text files only (no NUL
  byte in the first 8 KB), skip empty files and files over 2 MB, honour a total
  byte budget (default 3 MB).
- The prompt is structured: a one-line summary (file count, total size,
  nothing retrieved or chunked), `## Question`, `## Project structure` (a
  unicode file tree per input root with each file's size), `## Size by file
  type`, `## Files` (each file as `### <root>/<rel>` in a fenced block with the
  right language), and the question again under `## Task` at the end.
- POST it to `<gw>/v1/chat/completions` (model default
  `subq/subq-savant-1.4`), then print
  `one request: N files, B bytes, P prompt tokens -> C completion tokens`
  and the answer (or write it to `--out`).

## src/cli.mjs

```
sqhub serve [--port N]
sqhub status
sqhub models [ls|add <id>|rm <id>|refresh]
sqhub icons [ls|generate]
sqhub wire <harness>
sqhub unwire <harness>
sqhub harnesses
sqhub pack <path...> --ask "..." [--model id] [--max-bytes N] [--out file]
sqhub key [set]        (reads the key from stdin)
sqhub config [get|set k=v]   (masks every key, including the keys array)
```

## desktop/sqhub_desktop.py

GTK 3 + WebKit2 4.1 window titled `SubQ Hub`, 1000x780. It reads the gateway
host/port from `config.json` (falling back to 127.0.0.1:18080), starts
`sqhub serve` if `/health` is not answering (up to 20 s), then loads the
dashboard. Set the app icon from the installed theme icon or the repo asset.
Call `gi.require_version("Gtk", "3.0")`, `("Gdk", "3.0")` and
`("WebKit2", "4.1")` before importing.

## Packaging

- `scripts/install-user.sh`: symlink the CLI into `~/.local/bin`, write a
  launcher `sqhub-desktop`, install the icon as SVG and PNGs at 16-512 px,
  and a `.desktop` entry. `--uninstall` removes exactly what it installed.
- `scripts/build-deb.sh`: stage the app under `/opt/sqhub`, wrappers in
  `/usr/bin`, the desktop entry and icons, a `DEBIAN/control` (depends on
  `nodejs (>= 18), python3, python3-gi, gir1.2-gtk-3.0,
  gir1.2-webkit2-4.1`), then `dpkg-deb --build --root-owner-group` to
  `dist/sqhub_<version>_amd64.deb`.

## Tests (`node --test test/`)

At least these, all hermetic (temporary HOME/XDG dirs):

- config roundtrip;
- SubQ models are locked and cannot be removed;
- icons are deterministic and differ per model;
- harness wire then unwire for OpenCode leaves nothing behind, and the model
  entries carry per-model limits (Savant 4194304, Snap 393216);
- pack collects text files, skips `node_modules` and binary files, and the
  prompt contains the structure and the question;
- Anthropic request/response conversion;
- the gateway proxies a request to a mock upstream and returns its reply,
  and `/v1/models` lists the locked models.

## Known traps - do not regress

- A harness is detected only when its exact config path exists, not a parent.
- Mask **every** stored key (`apiKey` and every entry of `keys`).
- Changing the model of a connected harness must rewrite that harness now.
- Deduplicate keys before rotating them.
- The desktop window must follow the configured host/port.
- Context limits are per model (Savant 4M, Snap 384K) - never one constant.
- Do not give up on an upstream response after 5 minutes.
- `gi.require_version("Gdk", "3.0")` is needed before importing Gdk.

## Acceptance checklist (0 - 100%)

1. `npm install` is unnecessary (zero deps); `npm test` passes.
2. `node bin/sqhub.mjs serve` starts on 127.0.0.1:18080; `curl /health` is
   `{ok:true}`.
3. `curl /v1/models` lists the 7 SubQ models as locked, with per-model
   `context_length` (4M Savant, 384K Snap).
4. `?format=antigravity` returns the same models with `maxTokens`.
5. The dashboard loads with two tabs; the Harnesses tab lists only installed
   harnesses, all disconnected; the Providers tab shows the SubQ provider,
   accounts and the model grid.
6. Connecting OpenCode writes `providers.sqhub` (with per-model limits);
   disconnecting removes exactly that. No other harness is touched.
7. A provider key can be added and removed in the UI; `/api/state` never
   returns a full key.
8. `sqhub wire codex` writes the marked TOML block; `sqhub unwire codex`
   removes it.
9. A chat request through the gateway reaches SubQ and streams back (needs a
   key); a request with no key returns a clean 401/JSON error.
10. An Anthropic `/v1/messages` request is bridged and returns an Anthropic
    response (streaming too).
11. `sqhub pack README.md --ask "..."` prints one-request usage with
    `prompt_tokens`.
12. `./scripts/install-user.sh` installs the app for the user;
    `./scripts/build-deb.sh` produces `dist/sqhub_<version>_amd64.deb`.
13. The desktop window opens the dashboard and starts the gateway if needed.

Stop when every item is true. Report what you built, the test output, and any
checklist item you could not verify in this environment.

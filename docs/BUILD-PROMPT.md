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
   or `$SUBQ_API_KEY`; always mask them when printing (`...last4`). The repo
   contains no key.
4. **Never write to a harness's config unless the user connects it** from the
   app. All harnesses start disconnected.
5. SubQ models are **locked**: they always stay in the model list and cannot be
   removed. Each user brings their own key.
6. No third-party service is required. The gateway is the whole backend.

## File tree

```
sqhub/
  package.json            name sqhub, type module, bin {sqhub: ./bin/sqhub.mjs},
                          engines node >=22, scripts {test, start}, MIT
  bin/sqhub.mjs           #!/usr/bin/env node, runs the CLI, prints errors as "sqhub: <msg>"
  src/config.mjs          config paths, defaults, load/save, keys, gateway URL
  src/catalog.mjs         SubQ model list, cached catalog, per-model context limits
  src/harness.mjs         adapters for each harness + detection + wiring
  src/agents.json         static catalog of known agent config paths
  src/gateway.mjs         HTTP server, proxy, Anthropic bridge, dashboard HTML/CSS/JS
  src/anthropic.mjs       Anthropic Messages <-> OpenAI Chat Completions conversion
  src/icons.mjs           generated SVG icons + brand-mark resolution
  src/cli.mjs             command line entry
  desktop/sqhub_desktop.py GTK3 + WebKit2 window around the dashboard
  scripts/install-user.sh per-user install / --uninstall
  scripts/build-deb.sh    builds dist/sqhub_<version>_amd64.deb
  assets/app-icon.svg     the app icon (hub motif, SubQ palette)
  assets/brand-icons/     optional brand marks (svg/png) named after products
  test/*.test.mjs         node --test suites
```

## src/config.mjs

- `configDir()`: `$SQHUB_CONFIG_DIR` if set, else `$XDG_CONFIG_HOME/sqhub`
  (default `~/.config/sqhub`). `dataDir()`: `$SQHUB_DATA_DIR` if set, else
  `$XDG_DATA_HOME/sqhub` (default `~/.local/share/sqhub`).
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

- `loadConfig()` deep-merges the file over the defaults: objects merge
  recursively, arrays and scalars replace. A missing file returns the defaults.
  `saveConfig()` writes pretty JSON (2 spaces) plus a newline, creating the dir.
- `subqKeys(cfg, env)`: `[env.SUBQ_API_KEY, ...cfg.upstream.subq.keys,
  apiKey]`, trimmed, non-empty, **deduplicated preserving order**.
  `subqKey()` is the first one.
- `gatewayURL(cfg)`: `http://<gateway.host>:<gateway.port>`.

## State files (all under dataDir)

- `catalog-subq.json`: `{"fetchedAt": "<iso>", "models": ["<id>", ...]}`.
- `model-limits.json`: `{"<model id>": <context tokens>, ...}`.
- `icons/<slug>.svg`: generated model icons.

## src/catalog.mjs

- `BUILTIN_SUBQ_MODELS`: `subq-savant-1.4`, `subq-savant-latest`,
  `subq-snap-1.1`, `subq-snap-1.2`, `subq-snap-latest`, `subq-snap-1.3`,
  `subq-snap-preview`.
- `refreshCatalog(cfg, env)`: GET `<baseURL>/models` with the key (30 s
  timeout). A non-OK reply throws `SubQ model list: HTTP <status>`; an empty
  list throws `SubQ model list came back empty`. Cache the ids, read any limit
  field the provider returns (`context_length`, `context_window`,
  `max_context_window`, `max_context_tokens`, `maxContextLimit`,
  `contextWindowSize`) into the limits file, then probe the limits (failures
  ignored). Returns the ids.
- `subqModelIds()`: union of builtin and cached ids, sorted.
- `allModels(cfg, env)`: `subq/<id>` entries marked locked (sorted by id),
  then configured extras in config order. Each is
  `{id, provider, upstreamId, locked}` (`upstreamId` is the part after the
  first `/`). Deduplicate by id.
- `addExtraModel(cfg, id)` / `removeModel(cfg, id)`: a SubQ model can never be
  removed; return `{added|removed, why}` with a clear message.
- **Per-model context limits**:
  - `fallbackContext(id)`: `4194304` if the id contains `savant`, `393216` if
    it contains `snap`, else `4194304`.
  - `contextLimit(id, env)`: remembered value, else the fallback.
  - `probeContextLimits(cfg, env)`: for every model, POST a tiny chat request
    with `max_tokens: 99999999`. The API rejects it before generating and says
    `context window of <N> tokens`; parse `/context window of (\d+) tokens/i`
    and remember `<N>`. No key means no probe. Save the whole map.
- `providerFor(cfg, model, env)`: for SubQ return
  `{baseURL, apiKey, protocol}` with the API key rotated round-robin over
  `subqKeys()` (a module-level counter). For any other provider return its
  `cfg.providers[model.provider]` entry (`baseURL`, `apiKey`, `protocol`,
  default `openai-chat`), or null.

## src/harness.mjs

Each adapter has `title`, `path()`, `wire(cfg, models)` and `unwire()`. `wire`
returns `{path, changed: [strings]}`. Detection looks at the **exact** config
file, or its directory, never a parent folder. `harnessStatus(name, cfg, env)`
returns `{name, title, path, wired, detected, model}`. `harnessList()` returns
only harnesses installed on this machine: native adapters first, then catalog
agents whose exact path exists (marked `supported: false`, `wired: false`),
skipping paths that belong to a native adapter and anything inside
`~/.config/magpie`. `setHarnessModel(cfg, name, model)` stores the pick in
`cfg.harnesses[name].model`.

`src/agents.json` is a static list of `{title, path}` entries (`~` expanded at
run time). It only supplies paths - nothing is called or written.

Adapters (all default OFF, written only on connect):

| name | title | config path | what wire writes |
|---|---|---|---|
| `opencode` | OpenCode | `$XDG_CONFIG_HOME/opencode/opencode.json` (default `~/.config`) | `providers.sqhub = {name: "SubQ Hub", npm: "@ai-sdk/openai-compatible", package: "aisdk:@ai-sdk/openai-compatible", settings: {baseURL: "<gw>/v1", apiKey: "sqhub"}, models: {<id>: {name: <id>, limit: {context: contextLimit(id), output: 32768}}}}`; if a model is chosen also `model = "sqhub/<id>"`. Unwire deletes `providers.sqhub` and `model` if it starts with `sqhub/`. |
| `codex` | Codex CLI | `~/.codex/config.toml` | A marked block (`# >>> sqhub (managed by SubQ Hub)` ... `# <<< sqhub`) with optional `model`, `model_provider = "sqhub"`, `model_context_window`, `model_max_output_tokens`, then `[model_providers.sqhub]` with `name`, `base_url = "<gw>/v1"`, `env_key = "SQHUB_API_KEY"`. Unwire removes exactly that block. |
| `agy` | Antigravity | `~/.antigravity/settings.json` | `models.listSource = "<gw>/v1/models?format=antigravity"`, `gateway = {enabled: true, url, apiKey: "sqhub", wireProtocol: "openai"}`, optional `models.defaultModelId`. Unwire disables the gateway and removes `listSource`. |
| `claude-code` | Claude Code | `~/.claude/settings.json` | `env.ANTHROPIC_BASE_URL = <gw>`, `env.ANTHROPIC_API_KEY = "sqhub"`, optional `ANTHROPIC_MODEL` and `CLAUDE_CODE_MAX_CONTEXT_TOKENS = contextLimit(pick)`. Unwire removes them. |
| `zcode` | ZCode | `~/.zcode/v2/config.json`, or `~/agent/projek/.zcode/v2/config.json` if that exists | `provider.sqhub = {name: "SubQ Hub", kind: "anthropic", options: {apiKey: "sqhub", baseURL: <gw>}, enabled: true, source: "custom"}`. Unwire deletes it. |

## src/gateway.mjs

`createGateway(cfg, env)` returns an `http.Server`; everything is served from
memory. Helper shapes: JSON replies are sent with `Content-Type:
application/json` and a correct `Content-Length`. OpenAI-style errors are
`{error: {message, type, param: null, code: null}}` (default type `api_error`;
401 uses `authentication_error`, unknown model 404 uses
`invalid_request_error`). Request bodies are capped (64 MB for `/v1/*`, 1 MB for
`/api/*`; over the cap is a 413).

Routes, in this order:

1. `GET /` - the dashboard (below), `text/html; charset=utf-8`.
2. `GET /health` - `{ok: true}`.
3. `GET /icons/...`:
   - `p/app` -> `assets/app-icon.svg`.
   - `p/subq` -> `<dataDir>/icons/provider-subq.svg` if it exists, else
     `assets/brand-icons/subq.svg`, else a generated icon.
   - `h/<harness-name>` -> the brand mark that matches the harness title
     (`currentColor` replaced with `#e6edf8`), cache `no-cache`; otherwise a
     generated `harness/<name>` icon.
   - `<slug>` -> the generated icon of the model with that slug, cache 1 hour.
   - Unknown: 404 `{error: "no such icon"}`.
4. `GET /api/state`:

```json
{
  "gatewayUrl": "http://127.0.0.1:18080",
  "running": true,
  "keySet": false,
  "provider": {"name": "SubQ", "baseURL": "...", "protocol": "openai-chat", "fetchModels": true, "keys": [{"hint": "1234"}]},
  "harnesses": [{"name": "...", "title": "...", "path": "...", "wired": false, "detected": true, "model": "", "supported": true}],
  "models": [{"id": "subq/subq-savant-1.4", "locked": true, "icon": "subq_subq-savant-1.4"}]
}
```

   `running` is a 1.5 s health check against itself. Never return a full key.
5. `POST /api/*` (JSON body; a bad body is `400 {error: {message: "bad JSON"}}`):
   - `wire` / `unwire` `{name}`: look the harness up in `harnessList()`; 404 if
     unknown; on `wire` an unsupported catalog agent is a 400 with a clear
     message. Reply `{ok: true, ...result}`.
   - `harness-model` `{name, model}`: store it, save the config, and if that
     harness is connected, re-wire it immediately.
   - `refresh`: refresh the catalog + limits, reply `{ok: true, models: <n>}`.
   - `provider` `{name, baseURL, protocol, fetchModels}`: only overwrite the
     fields present; protocol must be one of `openai-chat`, `openai-responses`,
     `anthropic`, `gemini`; strip a trailing `/` from the URL; save.
   - `key-add` `{key}`: append to `upstream.subq.keys` (400 on empty).
   - `key-remove` `{index}`: remove that entry (400 if out of range).
   - Anything else: 404 `{error: {message: "no such action"}}`.
6. If `cfg.gateway.apiKey` is set, every `/v1/*` request needs it as
   `Authorization: Bearer` or `x-api-key`, else 401.
7. `GET /v1/models` - `{object: "list", data: [{id, object: "model",
   owned_by, name, locked, context_length, max_output_tokens, icon}]}`.
   `context_length`/`max_output_tokens` only for SubQ models. With
   `?format=antigravity` return `{list: [{modelId, displayName, maxTokens,
   maxOutputTokens, supportsImages: true, supportsThinking: true}]}`
   (`maxTokens` per model, output 32768).
8. `POST /v1/messages/count_tokens` - `{input_tokens}` estimated as request
   bytes / 4, rounded up.
9. `POST /v1/chat/completions`, `/v1/completions`, `/v1/responses` - proxy.

**Proxying.** Parse the body (invalid JSON is a 400). Resolve the model by `id`
or `upstreamId` (404 `no model "<x>"`). Get the upstream (500 if no base URL).
A missing key is a 401 `provider "<p>" has no API key: add one in Providers`.
An Anthropic-protocol provider on an OpenAI path is a 400. Replace `body.model`
with the upstream id, send `Content-Type: application/json`, `Authorization:
Bearer <key>` and the client's `Accept` to `<baseURL><path+query>`. Forward the
status and content type (`application/json` when absent), `Cache-Control:
no-store`, and stream the body chunk by chunk. Use `node:http`/`node:https` for
the upstream call (no 5-minute waiting limit) with our own 30-minute abort,
`Content-Length`, and one retry when the connection drops before the response
starts. A connection failure is a 502 `"<provider>: <reason>"`.

**Anthropic bridge.** `POST /v1/messages` accepts an Anthropic Messages body.
If the selected provider speaks Anthropic natively, forward it as-is to
`<baseURL>/messages` with `Authorization`, `x-api-key`, `anthropic-version`
(client's or `2023-06-01`) and stream the reply. Otherwise convert it to OpenAI,
call `<baseURL>/chat/completions`, and convert back (see below).

## src/anthropic.mjs (exact mapping)

- `system` (string or blocks) becomes a `system` message with the text joined.
- For each message, `role` is `assistant` or `user`. A non-array content is one
  text block.
- User `tool_result` blocks become separate `role: "tool"` messages with
  `tool_call_id` and the text content (or `"(no output)"`). They are emitted
  before that turn's text message, and tests must expect that order.
- Text blocks are concatenated; base64 `image` blocks become
  `{type: "image_url", image_url: {url: "data:<media>;base64,<data>"}}`.
- Assistant `tool_use` blocks become `tool_calls: [{id, type: "function",
  function: {name, arguments: JSON.stringify(input)}}]`.
- A message with only tool calls has no `content`; with images, content is an
  array `[text?, image...]`.
- Payload keeps `model`, `messages`, `max_tokens`, `temperature`, `top_p`,
  `stop`, `stream`; drops undefined keys. Anthropic `tools` become
  `[{type: "function", function: {name, description, parameters: input_schema}}]`.
  `tool_choice` maps auto -> `"auto"`, any -> `"required"`, tool -> the named
  function, none -> `"none"`.
- Response: `{id: "msg_<openai id>", type: "message", role: "assistant", model,
  content, stop_reason, stop_sequence: null, usage: {input_tokens,
  output_tokens}}`. Content is the text block (if any) then one `tool_use`
  per tool call (arguments parsed, `{_raw}` when invalid). Always at least one
  text block. Stop reasons: stop -> `end_turn`, length -> `max_tokens`,
  tool_calls -> `tool_use`, content_filter -> `end_turn`.
- Streaming (`StreamTranslator`): start with `message_start` (empty content,
  usage 0). Text opens a `content_block_start` once, then `content_block_delta`
  `text_delta` per chunk. Tool calls open a `tool_use` block per OpenAI tool
  index and emit `input_json_delta` with the argument fragments; a text block
  is closed before a tool block opens. Usage from chunks is remembered. End
  closes open blocks, then `message_delta` (stop_reason + output usage) and
  `message_stop`. Each event is `event: <name>\ndata: <json>\n\n`.

## The dashboard (inside gateway.mjs)

Dark, clean; monospace only for paths/ids. SubQ palette: yellow `#fee235`, blue
`#2f499e`, green `#3f7d3c`, orange `#ea5324`, gray `#888888`, plus a 3px
five-colour stripe along the top. Flat background `#080d16` (no overlapping
glows).

- Header: app icon, `SubQ Hub` (the Q in yellow), tagline
  `local model gateway · one endpoint for every harness`, status pills for the
  gateway URL and whether a key is set.
- Two tabs in a segmented control: `Harnesses`, `Providers`.
- Harnesses: `Connected` cards (icon, title, path, on/off toggle, model
  `<select>`), then `Available` with a count badge and a filter input. Only
  installed harnesses. Toggle calls wire/unwire; select calls `harness-model`.
- Providers: the SubQ card (display name, base URL, protocol select, fetch
  models toggle), Accounts (each key as `...hint` with a remove button, plus an
  add field), and Models as a **grid** of cards - a lock icon for locked models -
  never a long vertical list.
- Everything renders client-side from `/api/state`; POSTs show a toast on
  success or error and re-render. The page has no external assets.

## src/icons.mjs

- `hashToInt(text)`: first 4 bytes of sha256 as an unsigned int.
- `initials(id)`: strip a leading `harness/`, split on `[/\-_.:\s]+`, drop empty
  and version-like parts (`/^\d+(\.\d+)*$|^v\d/i`), take the first letter of the
  first two parts uppercased, `"?"` if none.
- `palette(id)`: hue = hash % 360, hue2 = (hue + 42) % 360; HSL (saturation 72%
  light 58% for the start, 68%/34% for the end) converted to RGB.
- `iconSVG(id)`: 128x128 SVG with a linear gradient and one of three shapes
  chosen by `hashToInt(id + ":shape") % 3` (rounded square rx 28, blob, hexagon),
  then the initials centred in white (font size 50 for two letters, 60 for one,
  baseline at 64 + size/3).
- `iconSlug(id)`: every run of `[^A-Za-z0-9._-]` becomes `_`.
- `writeIcon(id, env)`: writes `<dataDir>/icons/<slug>.svg`; `listIcons()` lists
  them sorted.
- Brand marks: `brandIcon(title)` looks in `assets/brand-icons` for the longest
  matching name, trying `norm`, `norm-color`, `dashed`, `dashed-color` variants,
  then single words, with aliases (`vscodium -> vscode`, `cursorcli -> cursor`).
  No match means the generated icon. `iconType(file)` is `image/png` for `.png`,
  else `image/svg+xml`.

## src/cli.mjs

```
sqhub serve [--port N]
sqhub status
sqhub models [ls|add <id>|rm <id>|refresh]
sqhub icons [ls|generate]
sqhub wire <harness>
sqhub unwire <harness>
sqhub harnesses
sqhub key [set]             (reads the key from stdin, saves it, prints only ...last4)
sqhub config [get|set k=v]  (prints the config with EVERY key masked)
```

`serve` prints `SubQ Hub gateway on <url> (<n> models, Ctrl+C to stop)`.
`status` prints running/not, the key state, and the models. `wire`/`unwire`
print the path and each change. `harnesses` prints each adapter's name, title
and path. Unknown commands print the help and return 1.

## desktop/sqhub_desktop.py

GTK 3 + WebKit2 4.1 window titled `SubQ Hub`, 1000x780. Read the gateway
host/port from `config.json` (fall back to 127.0.0.1:18080). If `/health` does
not answer, start `sqhub serve` (or `node bin/sqhub.mjs serve`) detached and
wait up to 20 s. Load the dashboard. Icon: installed
`/usr/share/icons/hicolor/scalable/apps/sqhub.svg`, else the repo
`assets/app-icon.svg`. Call `gi.require_version("Gtk", "3.0")`,
`("Gdk", "3.0")` and `("WebKit2", "4.1")` before importing. Set the program name
and class to `sqhub`, the default icon name to `sqhub`, and quit GTK on destroy.

## Packaging

- `scripts/install-user.sh`: symlink the CLI into `~/.local/bin`, write a
  `sqhub-desktop` launcher, install the icon as SVG plus PNGs at
  16,24,32,48,64,72,96,128,256,512 px (GdkPixbuf), and a desktop entry
  (`Name=SubQ Hub`, `Exec/TryExec=<launcher>`, `Icon=sqhub`, `Terminal=false`,
  `Type=Application`, `Categories=Development;Utility;`, `StartupWMClass=sqhub`).
  Refresh the icon cache and desktop database. `--uninstall` removes exactly
  those files (and the CLI symlink only if it points into this project).
- `scripts/build-deb.sh`: stage the app under `/opt/sqhub`, wrappers
  `/usr/bin/sqhub` and `/usr/bin/sqhub-desktop`, the desktop entry, SVG + PNG
  icons, and `DEBIAN/control` (`Package: sqhub`, version from package.json,
  `Architecture: amd64`, `Depends: nodejs (>= 18), python3, python3-gi,
  gir1.2-gtk-3.0, gir1.2-webkit2-4.1`, `Installed-Size`, maintainer and a
  description). Build with `dpkg-deb --build --root-owner-group` to
  `dist/sqhub_<version>_amd64.deb`.

## Tests (`node --test test/`)

All hermetic (temporary HOME/XDG dirs). At least:

- config roundtrip (save then load);
- SubQ models are locked and cannot be removed;
- icons are deterministic, differ per model, and `writeIcon` writes a file;
- OpenCode wire then unwire leaves nothing behind, and each model entry has
  `limit.context` (Savant 4194304, Snap 393216);
- Anthropic request and response conversion (system, tool_use/tool_result,
  stop reasons);
- the gateway, started on an ephemeral port with a mock upstream HTTP server:
  a proxied chat request returns the upstream reply, and `/v1/models` lists the
  locked SubQ models with their context lengths.

## Known traps - do not regress

- A harness is detected only when its exact config path exists, not a parent.
- Mask **every** stored key (`apiKey` and every entry of `keys`).
- Changing the model of a connected harness must rewrite that harness now.
- Deduplicate keys before rotating them.
- The desktop window must follow the configured host/port.
- Context limits are per model (Savant 4M, Snap 384K) - never one constant.
- Do not give up on an upstream response after 5 minutes; retry a dropped
  connection once.
- `gi.require_version("Gdk", "3.0")` is needed before importing Gdk.
- Locked models stay even when the API is unreachable (builtin fallback).

## What "100%" means

Same user-visible behaviour as the finished app: 7 locked SubQ models; both
protocols (OpenAI paths and the Anthropic bridge, streaming included); 5
working harness adapters that only write when connected; 2 dashboard menus;
automatic icons; per-model limits; a per-user installer and a `.deb`; and a
passing test suite. Nothing is copied from an existing implementation - build
it from this specification.

## Acceptance checklist (0 - 100%)

1. No `npm install` is needed (zero dependencies) and `npm test` passes.
2. `node bin/sqhub.mjs serve` starts on 127.0.0.1:18080; `curl /health`
   returns `{ok:true}`.
3. `curl /v1/models` lists the 7 SubQ models as locked, with per-model
   `context_length` (4M Savant, 384K Snap) and `max_output_tokens`.
4. `?format=antigravity` returns the same models with `maxTokens`.
5. The dashboard loads with two tabs; Harnesses lists only installed
   harnesses, all disconnected; Providers shows the SubQ card, accounts and the
   model grid with lock icons.
6. Connecting OpenCode writes `providers.sqhub` with per-model limits;
   disconnecting removes exactly that. No other harness is touched.
7. A provider key can be added and removed in the UI; `/api/state` never
   returns a full key.
8. `sqhub wire codex` writes the marked TOML block;
   `sqhub unwire codex` removes it.
9. A chat request through the gateway reaches SubQ and streams back (needs a
   key); with no key it returns a clean JSON error.
10. An Anthropic `/v1/messages` request is bridged and returns an Anthropic
    response (streaming too).
11. `./scripts/install-user.sh` installs the app for the user;
    `./scripts/build-deb.sh` produces `dist/sqhub_<version>_amd64.deb`.
12. The desktop window opens the dashboard and starts the gateway if needed.

Stop when every item is true. Report what you built, the test output, and any
checklist item you could not verify in this environment.

Two rules for the reply itself:

- Print every file in full. Never write "included above", "unchanged" or a file
  you did not actually print - every file of the tree must appear in the reply,
  even if the reply gets long.
- The test suite must be green. If one of your own tests contradicts this
  specification, fix the test; never weaken the implementation to satisfy a
  wrong test.

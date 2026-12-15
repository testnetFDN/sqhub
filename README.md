# SubQ Hub (`sqhub`)

**One local endpoint for SubQ models in every harness.** SubQ Hub is a small
gateway and control panel for Linux: point any coding agent, editor or CLI at
`127.0.0.1:18080` and it can use SubQ Savant and SubQ Snap - whether the tool
speaks OpenAI or Anthropic.

The SubQ models are **always there** (locked, they can't be removed), every
harness talks to one endpoint, and every model gets an **automatic icon**
derived from its name.

Built with **SubQ Savant** for the Contextmaxxing Competition
(`#BuiltWithSavant`).

![SubQ Hub - the Harnesses page](docs/screenshot.jpg)

## Contents

[Why](#why) · [Install](#install) · [Quick start](#quick-start) ·
[Use SubQ in every harness](#use-subq-in-every-harness) ·
[Providers and keys](#providers-and-keys) · [Models](#models) ·
[How it uses SubQ Savant](#how-it-uses-subq-savant) · [CLI](#cli) ·
[Troubleshooting](#troubleshooting) · [Layout](#layout) ·
[Development](#development) · [License](#license)

## Why

- **Any harness, one URL.** OpenAI-compatible tools use `/v1`; Anthropic-native
  tools use `/v1/messages`, which SubQ Hub translates to SubQ's OpenAI API.
- **The models never disappear.** Savant and the Snap models are locked in the
  catalog even when the SubQ API is offline (cached, with a built-in fallback).
- **Your key stays yours.** Each person brings their own SubQ key; the gateway
  never prints it back. Several keys can be added and are used in turn.
- **Nothing is written behind your back.** A harness's config is only touched
  when you click Connect, and Disconnect removes exactly what SubQ Hub wrote.
- **Long context, honest limits.** Savant's 4,194,304-token context is
  advertised as-is, with a 32,768-token output cap in the Antigravity format so
  a planner can actually start.

## Install

The `.deb` is on the [Releases](https://github.com/testnetFDN/sqhub/releases)
page. Both ways install the same app - pick one.

Needs `nodejs` (>= 18), `python3`, `python3-gi`, `gir1.2-gtk-3.0` and
`gir1.2-webkit2-4.1`.

### Debian package (system-wide)

```sh
sudo apt install ./sqhub_0.2.2_amd64.deb
```

### Per user, no root

```sh
git clone https://github.com/testnetFDN/sqhub.git
cd sqhub
./scripts/install-user.sh
```

That puts the app in your menu, the window in `~/.local/bin/sqhub-desktop`,
the CLI in `~/.local/bin/sqhub` and the icons in `~/.local/share/icons`.
Remove it again with `./scripts/install-user.sh --uninstall`.

Either way, launch **SubQ Hub** from the menu, or run `sqhub serve` for the
gateway alone.

## Quick start

1. **Add your SubQ API key** - in the app under **Providers → Accounts**, or
   from a terminal: `sqhub key` (reads the key from stdin, never echoes it).
2. **Start the gateway** - `sqhub serve` (the desktop app starts it too). It
   listens on `http://127.0.0.1:18080`.
3. **Connect a harness** - open the **Harnesses** page and flip on the ones you
   use, or wire one from the CLI: `sqhub wire opencode`.
4. **Done** - your harness now uses SubQ models through the gateway.

## Use SubQ in every harness

Any tool that lets you set a base URL can use SubQ Hub.

**OpenAI-compatible** (most agents, editors and SDKs):

```sh
export OPENAI_BASE_URL="http://127.0.0.1:18080/v1"
export OPENAI_API_KEY="sqhub"
```

**Anthropic-compatible** (Claude-style clients):

```sh
export ANTHROPIC_BASE_URL="http://127.0.0.1:18080"
export ANTHROPIC_API_KEY="sqhub"
```

The gateway accepts `sqhub` as the local key (or whatever you set in
`gateway.apiKey`). It forwards to SubQ with your own SubQ key from Providers.

### The Harnesses page

SubQ Hub knows a catalog of agents and shows only the ones **installed on this
machine**. Its own adapters - OpenCode, Codex, Antigravity, Claude Code and
ZCode - get an automatic icon and a **Connect** switch. Any other installed
agent is detected from its config path and shown as **DETECTED** until an
adapter for it exists.

Every harness is **off by default**. Connect is the only thing that writes to
its config; Disconnect removes exactly what SubQ Hub wrote. Paths are computed
from `$HOME` at run time, never hard-coded to the machine they were built on.

## Providers and keys

SubQ is the built-in provider (name, base URL, protocol, model-list fetching).
The **Providers** page also holds:

- **Accounts** - add or remove several SubQ API keys; they are shown masked
  (`…abcd`) and requests rotate through them.
- **Models** - the locked SubQ models with their automatic icons.
- **Protocol** - kept automatically per provider (`openai-chat`,
  `openai-responses`, `anthropic`, `gemini`).

## Models

The SubQ catalog is locked: `sqhub models rm subq/subq-savant-1.4` refuses and
the model stays. Extra models from other providers (`sqhub models add
openrouter/...`) can be added and removed.

## How it uses SubQ Savant

SubQ Savant 1.4 is the default engine behind the gateway. `sqhub serve` exposes
an OpenAI-compatible API on `127.0.0.1:18080` and forwards each request to
`api.subq.ai/v1`, rewriting only the model id. The locked SubQ catalog is the
same one the SubQ API lists, so Savant (and the Snap models) stay available even
when the API is offline: the list is cached, and a built-in fallback list keeps
the gateway answering. The Antigravity-format model list (`?format=antigravity`)
advertises Savant's real 4,194,304-token context with a 32,768-token output cap,
so long-context harnesses can actually start a planner on it.

## CLI

```sh
sqhub key                # pipe the SubQ API key in (never printed)
sqhub serve              # gateway on http://127.0.0.1:18080
sqhub status             # what runs and what it serves
sqhub models             # the locked SubQ models + any extras
sqhub icons generate     # write every model's icon
sqhub harnesses          # what can be wired
sqhub wire opencode      # write the gateway into a harness's config
sqhub unwire opencode    # take it back out again
sqhub config             # show the config (keys masked)
```

## Troubleshooting

- **The app icon is missing from the menu.** Run
  `gtk-update-icon-cache -f ~/.local/share/icons/hicolor` and
  `update-desktop-database ~/.local/share/applications`, then log out and back
  in. Menus cache their icons.
- **Nothing happens when I click the app.** Launch it from a terminal with
  `sqhub-desktop`; any GTK/WebKit error shows there. If it opens, the click was
  a stale launcher - remove old `sqhub.desktop` files and reinstall.
- **Port 18080 is already in use.** Something else is on it:
  `ss -tlnp | grep 18080`. Stop it, or change `gateway.port` in the config.
- **My harness is not in the list.** Only harnesses installed on this machine
  are shown. Without an adapter it appears as DETECTED and cannot be connected
  yet.
- **SubQ answers 401.** Add your own SubQ API key under Providers → Accounts
  (or `sqhub key`). SubQ Hub never ships a key.
- **A planner refuses the model for its context.** The Antigravity-format list
  reports the real context with a 32,768-token output cap; if a tool asks for
  more output than that, lower its max output tokens.

## Layout

- `bin/sqhub.mjs` - the CLI
- `src/config.mjs` - config at `~/.config/sqhub/config.json`
- `src/catalog.mjs` - locked SubQ catalog and model lookup
- `src/icons.mjs` - automatic SVG icons and brand-mark resolution
- `src/gateway.mjs` - the HTTP gateway and dashboard
- `src/anthropic.mjs` - Anthropic ↔ OpenAI translation and stream bridge
- `src/harness.mjs` - our own wiring for OpenCode, Codex, Antigravity, Claude Code and ZCode
- `src/agents.json` - the agent catalog: config paths only, checked locally
- `assets/brand-icons/` - bundled brand marks, resolved by harness name
- `desktop/sqhub_desktop.py` - the GTK + WebKit window
- `scripts/install-user.sh` - per-user install and `--uninstall`
- `scripts/build-deb.sh` - builds the `.deb`
- `docs/` - pictures for this README
- `test/` - `npm test`

## Development

```sh
npm test                 # 9 tests: catalog, icons, harness wire/unwire, gateway
./scripts/build-deb.sh   # dist/sqhub_<version>_amd64.deb
```

## License

MIT - see [LICENSE](LICENSE).

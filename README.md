# SubQ Hub (`sqhub`)

A local model gateway for Linux built around SubQ: the SubQ models are
**always there** (locked, they can't be removed), every harness can point at
one endpoint, and every model gets an **automatic icon** derived from its name.

## How it uses SubQ Savant

SubQ Savant 1.4 is the default engine behind the gateway. `sqhub serve` exposes
an OpenAI-compatible API on `127.0.0.1:18080` and forwards each request to
`api.subq.ai/v1`, rewriting only the model id. The locked SubQ catalog is the
same one the SubQ API lists, so Savant (and the Snap models) stay available even
when the API is offline: the list is cached, and a built-in fallback list keeps
the gateway answering. The Antigravity-format model list (`?format=antigravity`)
advertises Savant's real 4,194,304-token context with a 32,768-token output cap,
so long-context harnesses can actually start a planner on it.

## Harnesses

The Harnesses page knows the whole agent catalog but shows only what is
installed on this machine. Its own adapters - OpenCode, Codex, Antigravity,
Claude Code and ZCode - get an automatic icon and a Connect switch; any other
installed agent is detected from its config path and shown as DETECTED until an
adapter for it exists. Every harness is **off by default**; connecting is the
only thing that writes to its config, and Disconnect removes exactly what SubQ
Hub wrote. Nothing is shared with any other tool: the adapters are SubQ Hub's
own.

Paths are always computed from `$HOME` at run time, never hard-coded to the
machine they were built on.

## Use

```sh
sqhub key            # pipe the SubQ API key in (never printed)
sqhub serve          # gateway on http://127.0.0.1:18080
sqhub status         # what runs and what it serves
sqhub models         # the locked SubQ models + any extras
sqhub icons generate # write every model's icon
sqhub harnesses      # what can be wired
sqhub wire opencode  # write the gateway into a harness's config
```

Point any OpenAI-compatible tool at `http://127.0.0.1:18080/v1` with the API key
`sqhub` (or whatever you set in `gateway.apiKey`).

## Locked models

Anything under `subq/` is locked: `sqhub models rm subq/subq-savant-1.4` refuses
and the model stays in the list. Extra models (`sqhub models add
openrouter/...`) can be removed.

## Layout

- `bin/sqhub.mjs` - the CLI
- `src/config.mjs` - config at `~/.config/sqhub/config.json`
- `src/catalog.mjs` - locked SubQ catalog and model lookup
- `src/icons.mjs` - automatic SVG icons
- `src/gateway.mjs` - the HTTP gateway and dashboard
- `src/harness.mjs` - our own wiring for OpenCode, Codex, Antigravity, Claude Code and ZCode
- `assets/brand-icons/` - bundled brand marks, resolved by harness name
- `test/` - `npm test`

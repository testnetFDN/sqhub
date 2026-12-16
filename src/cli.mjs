import fs from "node:fs";
import { createGateway } from "./gateway.mjs";
import { loadConfig, saveConfig, gatewayURL, subqKey, APP_NAME } from "./config.mjs";
import { allModels, addExtraModel, removeModel, refreshCatalog, isLocked } from "./catalog.mjs";
import { harnessNames, wireHarness, unwireHarness, HARNESSES } from "./harness.mjs";
import { listIcons, writeIcon } from "./icons.mjs";
import { packRequest } from "./pack.mjs";

const HELP = `${APP_NAME} (sqhub) - local model gateway

  sqhub serve [--port N]          start the gateway
  sqhub status                   is it running, and what it serves
  sqhub models [ls|add <id>|rm <id>|refresh]
                                 list, add, remove (SubQ models are locked), or re-fetch
  sqhub icons [ls|generate]       model icons (generated from the model name)
  sqhub wire <harness>           write the gateway into a harness's config
  sqhub unwire <harness>         take it out again
  sqhub harnesses                what can be wired: ${harnessNames().join(", ")}
  sqhub pack <path...> --ask "..." [--model id] [--max-bytes N] [--out file]
                                 send whole files/directories as ONE request (no chunking)
  sqhub key [set]                set the SubQ API key (read from stdin, never printed)
  sqhub config [get|set k=v]      show or change the config
`;

function out(s) {
  process.stdout.write(s + "\n");
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function run(argv, env = process.env) {
  const [cmd = "status", ...rest] = argv;
  const cfg = loadConfig(env);

  switch (cmd) {
    case "serve": {
      const portIdx = rest.indexOf("--port");
      if (portIdx >= 0 && rest[portIdx + 1]) cfg.gateway.port = Number(rest[portIdx + 1]);
      const server = createGateway(cfg, env);
      await new Promise((resolve) => server.listen(cfg.gateway.port, cfg.gateway.host, resolve));
      out(`${APP_NAME} gateway on ${gatewayURL(cfg)} (${allModels(cfg, env).length} models, Ctrl+C to stop)`);
      await new Promise(() => {});
      return 0;
    }
    case "status": {
      const gw = gatewayURL(cfg);
      let running = false;
      try {
        const r = await fetch(`${gw}/health`, { signal: AbortSignal.timeout(2000) });
        running = r.ok;
      } catch {}
      const models = allModels(cfg, env);
      out(`${APP_NAME} ${running ? "running" : "not running"} - ${gw}`);
      out(`key: ${subqKey(cfg, env) ? "set" : "NOT SET (sqhub key)"}`);
      out(`${models.length} models (${models.filter((m) => m.locked).length} locked SubQ):`);
      for (const m of models) out(`  ${m.id}${m.locked ? "  [locked]" : ""}`);
      return 0;
    }
    case "models": {
      const [sub = "ls", arg] = rest;
      if (sub === "ls") {
        for (const m of allModels(cfg, env)) out(`${m.id}${m.locked ? "  [locked]" : ""}`);
        return 0;
      }
      if (sub === "add") {
        const r = addExtraModel(cfg, arg);
        if (r.added) saveConfig(cfg, env);
        out(r.added ? `added ${arg}` : r.why);
        return r.added ? 0 : 1;
      }
      if (sub === "rm") {
        const r = removeModel(cfg, arg);
        if (r.removed) saveConfig(cfg, env);
        out(r.removed ? `removed ${arg}` : r.why);
        return r.removed ? 0 : 1;
      }
      if (sub === "refresh") {
        const models = await refreshCatalog(cfg, env);
        out(`SubQ list refreshed: ${models.length} models`);
        return 0;
      }
      out(HELP);
      return 1;
    }
    case "icons": {
      const [sub = "ls"] = rest;
      if (sub === "generate") {
        for (const m of allModels(cfg, env)) out(writeIcon(m.id, env));
        return 0;
      }
      const icons = listIcons(env);
      if (!icons.length) out("no icons written yet: sqhub icons generate");
      for (const i of icons) out(i);
      return 0;
    }
    case "wire": {
      const name = rest[0];
      if (!name) {
        out(`wire which? ${harnessNames().join(", ")}`);
        return 1;
      }
      const r = wireHarness(name, cfg, env);
      out(`${name}: ${r.path}`);
      for (const c of r.changed) out(`  ${c}`);
      return 0;
    }
    case "unwire": {
      const name = rest[0];
      if (!name) {
        out(`unwire which? ${harnessNames().join(", ")}`);
        return 1;
      }
      const r = unwireHarness(name);
      out(`${name}: ${r.path}`);
      for (const c of r.changed) out(`  ${c}`);
      return 0;
    }
    case "harnesses": {
      for (const [name, h] of Object.entries(HARNESSES)) out(`${name.padEnd(10)} ${h.title}  -> ${h.path()}`);
      return 0;
    }
    case "pack": {
      const paths = [];
      let ask = "";
      let model = "subq/subq-savant-1.4";
      let maxBytes;
      let outFile;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--ask") ask = rest[++i] || "";
        else if (a === "--model") model = rest[++i] || model;
        else if (a === "--max-bytes") maxBytes = Number(rest[++i]) || undefined;
        else if (a === "--out") outFile = rest[++i];
        else paths.push(a);
      }
      if (!paths.length) {
        out('pack what? sqhub pack <path...> --ask "..."');
        return 1;
      }
      if (!ask) ask = "Map this project completely: what it does, how it is structured, and anything that looks wrong, inconsistent or unfinished.";
      const r = await packRequest({ paths, ask, model, env, maxBytes });
      out(`one request: ${r.files} files, ${r.bytes} bytes, ${r.prompt_tokens ?? "?"} prompt tokens -> ${r.completion_tokens ?? "?"} completion tokens`);
      if (outFile) {
        fs.writeFileSync(outFile, r.answer + "\n");
        out(`answer written to ${outFile}`);
      } else {
        out("");
        out(r.answer);
      }
      return 0;
    }
    case "key": {
      const key = await readStdin();
      if (!key) {
        out("pipe the key in: printf '%s' \"$SUBQ_API_KEY\" | sqhub key");
        return 1;
      }
      cfg.upstream.subq.apiKey = key;
      saveConfig(cfg, env);
      out(`SubQ API key saved (…${key.slice(-4)})`);
      return 0;
    }
    case "config": {
      const [sub, ...pairs] = rest;
      if (sub === "set") {
        for (const pair of pairs) {
          const [k, ...v] = pair.split("=");
          const value = v.join("=");
          const parts = k.split(".");
          let node = cfg;
          for (const p of parts.slice(0, -1)) node = node[p] = node[p] || {};
          node[parts.at(-1)] = /^\d+$/.test(value) ? Number(value) : value;
        }
        saveConfig(cfg, env);
        out("saved");
        return 0;
      }
      const shown = JSON.parse(JSON.stringify(cfg));
      const mask = (v) => (typeof v === "string" && v.length > 8 ? `…${v.slice(-4)}` : v);
      if (shown.upstream?.subq?.apiKey) shown.upstream.subq.apiKey = mask(shown.upstream.subq.apiKey);
      if (Array.isArray(shown.upstream?.subq?.keys)) shown.upstream.subq.keys = shown.upstream.subq.keys.map(mask);
      for (const p of Object.values(shown.providers || {})) if (p.apiKey) p.apiKey = mask(p.apiKey);
      out(JSON.stringify(shown, null, 2));
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      out(HELP);
      return 0;
    default:
      out(`unknown command "${cmd}"\n`);
      out(HELP);
      return 1;
  }
}

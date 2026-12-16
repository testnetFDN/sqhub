import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allModels, contextLimit, SUBQ_ADVERTISED_OUTPUT } from "./catalog.mjs";
import { gatewayURL } from "./config.mjs";

// Our own catalog of where each agent keeps its settings. It is only a list of
// paths: at run time we look at this machine, and whatever is installed shows
// up. Nothing is called or written until the user connects a harness.
const AGENT_CATALOG = (() => {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents.json");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
})();

const chosen = (cfg, name) => cfg.harnesses?.[name]?.model || "";

const home = () => os.homedir();

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

const MARK_START = "# >>> sqhub (managed by SubQ Hub)";
const MARK_END = "# <<< sqhub";

// Antigravity takes its model gateway from the environment it is started
// with, so wiring it means also preparing its launcher. This is our edit to
// make, and our edit to take back.
const antigravityEnv = (gw) => `env AGY_LLM_GATEWAY_URL=${gw} AGY_LLM_GATEWAY_WIRE_PROTOCOL=openai AGY_LLM_GATEWAY_API_KEY=sqhub`;

// Where Antigravity's launcher lives differs per install; look for it instead
// of assuming one name. An override must keep the same file name to win.
function antigravityLauncher() {
  const userDir = path.join(home(), ".local", "share", "applications");
  for (const dir of [userDir, "/usr/share/applications"]) {
    try {
      const name = fs.readdirSync(dir).find((n) => /^antigravity.*\.desktop$/i.test(n));
      if (name) return { source: path.join(dir, name), target: path.join(userDir, name) };
    } catch {}
  }
  return null;
}

function addGatewayToExec(text, gw) {
  const m = text.match(/^Exec=(.*)$/m);
  if (!m || m[1].includes("AGY_LLM_GATEWAY_URL=")) return text;
  return text.replace(m[0], `Exec=${antigravityEnv(gw)} ${m[1]}`);
}

function removeGatewayFromExec(text) {
  return text.replace(/^Exec=env (?:AGY_LLM_GATEWAY_[A-Z_]+=\S+ )+/m, "Exec=");
}

function replaceBlock(text, block) {
  const re = new RegExp(`${MARK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${MARK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n?`, "m");
  const next = text.replace(re, "");
  return next.trimEnd() + (next.trim() ? "\n\n" : "") + block;
}

function removeBlock(text) {
  const re = new RegExp(`${MARK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${MARK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n?`, "m");
  return text.replace(re, "").trimEnd() + "\n";
}

function opencodeEntry(cfg, models) {
  const gw = gatewayURL(cfg);
  const modelMap = {};
  // Describe each model with its own context window, so the harness does not
  // have to guess a default.
  for (const m of models) modelMap[m.id] = { name: m.id, limit: { context: contextLimit(m.id), output: SUBQ_ADVERTISED_OUTPUT } };
  return {
    name: "SubQ Hub",
    npm: "@ai-sdk/openai-compatible",
    package: "aisdk:@ai-sdk/openai-compatible",
    settings: { baseURL: `${gw}/v1`, apiKey: "sqhub" },
    models: modelMap,
  };
}

export const HARNESSES = {
  opencode: {
    title: "OpenCode",
    path: () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "opencode", "opencode.json"),
    wire(cfg, models) {
      const file = this.path();
      const cur = readJSON(file) || { $schema: "https://opencode.ai/config.json" };
      cur.providers = cur.providers || {};
      cur.providers.sqhub = opencodeEntry(cfg, models);
      const pick = chosen(cfg, "opencode");
      if (pick) cur.model = "sqhub/" + pick;
      writeJSON(file, cur);
      return { path: file, changed: [`providers.sqhub = SubQ Hub (${models.length} models)`, ...(pick ? [`model = sqhub/${pick}`] : [])] };
    },
    unwire() {
      const file = this.path();
      const cur = readJSON(file);
      if (!cur?.providers?.sqhub) return { path: file, changed: [] };
      delete cur.providers.sqhub;
      if (String(cur.model || "").startsWith("sqhub/")) delete cur.model;
      writeJSON(file, cur);
      return { path: file, changed: ["removed providers.sqhub"] };
    },
  },

  codex: {
    title: "Codex CLI",
    path: () => path.join(home(), ".codex", "config.toml"),
    wire(cfg) {
      const file = this.path();
      const gw = gatewayURL(cfg);
      const pick = chosen(cfg, "codex");
      const block = `${MARK_START}
${pick ? `model = "${pick}"
model_provider = "sqhub"
model_context_window = ${contextLimit(pick)}
model_max_output_tokens = ${SUBQ_ADVERTISED_OUTPUT}
` : ""}[model_providers.sqhub]
name = "SubQ Hub"
base_url = "${gw}/v1"
env_key = "SQHUB_API_KEY"
${MARK_END}`;
      const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, replaceBlock(cur, block));
      return { path: file, changed: ["[model_providers.sqhub] (env SQHUB_API_KEY=sqhub)"] };
    },
    unwire() {
      const file = this.path();
      if (!fs.existsSync(file)) return { path: file, changed: [] };
      fs.writeFileSync(file, removeBlock(fs.readFileSync(file, "utf8")));
      return { path: file, changed: ["removed the sqhub block"] };
    },
  },

  agy: {
    title: "Antigravity",
    path: () => path.join(home(), ".antigravity", "settings.json"),
    wire(cfg, models) {
      const file = this.path();
      const gw = gatewayURL(cfg);
      const cur = readJSON(file) || {};
      cur.models = cur.models || {};
      cur.models.listSource = `${gw}/v1/models?format=antigravity`;
      cur.gateway = { ...(cur.gateway || {}), enabled: true, url: gw, apiKey: "sqhub", wireProtocol: "openai" };
      // the IDE needs a model to select when it applies the gateway list
      const pick = chosen(cfg, "agy") || models[0]?.id || "";
      if (pick) cur.models.defaultModelId = pick;
      writeJSON(file, cur);
      const changed = ["models.listSource -> SubQ Hub", "gateway.url -> SubQ Hub", ...(pick ? [`defaultModelId = ${pick}`] : [])];
      const launcher = antigravityLauncher();
      if (launcher) {
        const text = fs.readFileSync(launcher.source, "utf8");
        const next = addGatewayToExec(text, gw);
        if (next !== text) {
          fs.mkdirSync(path.dirname(launcher.target), { recursive: true });
          fs.writeFileSync(launcher.target, next);
          changed.push("launcher -> SubQ Hub env");
        }
      }
      return { path: file, changed };
    },
    unwire() {
      const file = this.path();
      const cur = readJSON(file);
      const changed = [];
      if (cur) {
        if (cur.gateway) cur.gateway.enabled = false;
        if (cur.models) delete cur.models.listSource;
        writeJSON(file, cur);
        changed.push("gateway disabled, listSource removed");
      }
      const launcher = antigravityLauncher();
      if (launcher && fs.existsSync(launcher.target)) {
        const restored = removeGatewayFromExec(fs.readFileSync(launcher.target, "utf8"));
        const original = fs.readFileSync(launcher.source, "utf8");
        if (launcher.target !== launcher.source && restored === original) fs.rmSync(launcher.target);
        else fs.writeFileSync(launcher.target, restored);
        changed.push("launcher restored");
      }
      return { path: file, changed };
    },
  },

  "claude-code": {
    title: "Claude Code",
    path: () => path.join(home(), ".claude", "settings.json"),
    wire(cfg) {
      const file = this.path();
      const cur = readJSON(file) || {};
      cur.env = { ...(cur.env || {}), ANTHROPIC_BASE_URL: gatewayURL(cfg), ANTHROPIC_API_KEY: "sqhub" };
      const pick = chosen(cfg, "claude-code");
      if (pick) {
        cur.env.ANTHROPIC_MODEL = pick;
        // Without this Claude Code assumes 1M and compacts early.
        cur.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextLimit(pick));
      }
      writeJSON(file, cur);
      return { path: file, changed: ["env.ANTHROPIC_BASE_URL -> SubQ Hub", "env.ANTHROPIC_API_KEY = sqhub"] };
    },
    unwire() {
      const file = this.path();
      const cur = readJSON(file);
      if (!cur?.env) return { path: file, changed: [] };
      if (cur.env.ANTHROPIC_API_KEY === "sqhub") delete cur.env.ANTHROPIC_API_KEY;
      if (String(cur.env.ANTHROPIC_BASE_URL || "").startsWith("http://127.0.0.1")) delete cur.env.ANTHROPIC_BASE_URL;
      delete cur.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      writeJSON(file, cur);
      return { path: file, changed: ["removed the SubQ Hub env entries"] };
    },
  },

  zcode: {
    title: "ZCode",
    path: () => [path.join(home(), ".zcode", "v2", "config.json"), path.join(home(), "agent", "projek", ".zcode", "v2", "config.json")].find((f) => fs.existsSync(f)) || path.join(home(), ".zcode", "v2", "config.json"),
    wire(cfg) {
      const file = this.path();
      const cur = readJSON(file) || {};
      cur.provider = cur.provider || {};
      cur.provider.sqhub = {
        name: "SubQ Hub",
        kind: "anthropic",
        options: { apiKey: "sqhub", baseURL: gatewayURL(cfg) },
        enabled: true,
        source: "custom",
      };
      writeJSON(file, cur);
      return { path: file, changed: ["provider.sqhub = SubQ Hub (anthropic kind)"] };
    },
    unwire() {
      const file = this.path();
      const cur = readJSON(file);
      if (!cur?.provider?.sqhub) return { path: file, changed: [] };
      delete cur.provider.sqhub;
      writeJSON(file, cur);
      return { path: file, changed: ["removed provider.sqhub"] };
    },
  },
};

export function harnessNames() {
  return Object.keys(HARNESSES);
}

/** Is this harness installed on the machine (whether or not it is wired)? */
export function harnessDetected(name) {
  const file = HARNESSES[name].path();
  if (fs.existsSync(file)) return true;
  const dir = path.dirname(file);
  return fs.existsSync(dir);
}

/** Is this harness already pointed at the gateway? */
export function harnessStatus(name, cfg, env = process.env) {
  const h = HARNESSES[name];
  if (!h) return null;
  const file = h.path();
  const gw = gatewayURL(cfg);
  let wired = false;
  if (name === "opencode") {
    wired = Boolean(readJSON(file)?.providers?.sqhub);
  } else if (name === "codex") {
    wired = fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(MARK_START);
  } else if (name === "agy") {
    const j = readJSON(file);
    wired = Boolean(j?.gateway?.enabled && j?.gateway?.url === gw);
  } else if (name === "claude-code") {
    wired = Boolean(readJSON(file)?.env?.ANTHROPIC_API_KEY === "sqhub");
  } else if (name === "zcode") {
    wired = Boolean(readJSON(file)?.provider?.sqhub);
  }
  return {
    name,
    title: h.title,
    path: file,
    wired,
    detected: harnessDetected(name),
    model: cfg.harnesses?.[name]?.model || "",
  };
}

export function setHarnessModel(cfg, name, model) {
  cfg.harnesses = cfg.harnesses || {};
  cfg.harnesses[name] = { ...(cfg.harnesses[name] || {}), model: String(model || "") };
  return cfg.harnesses[name];
}

export function harnessModel(cfg, name) {
  return cfg.harnesses?.[name]?.model || "";
}

export function allHarnessStatus(cfg, env = process.env) {
  return harnessNames().map((n) => harnessStatus(n, cfg, env));
}

const slugName = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

let catalogCache = { at: 0, home: "", list: [] };

/** Agents from the catalog that are installed on this machine. */
function detectedAgents() {
  const h = home();
  if (catalogCache.home === h && Date.now() - catalogCache.at < 10_000) return catalogCache.list;
  const natives = harnessNames();
  const nativePaths = new Set(natives.map((n) => HARNESSES[n].path()));
  const nativeNames = new Set(natives);
  const list = [];
  for (const a of AGENT_CATALOG) {
    const p = a.path.startsWith("~/") ? path.join(h, a.path.slice(2)) : a.path;
    const name = slugName(a.title);
    if (nativePaths.has(p) || nativeNames.has(name)) continue;
    // a path inside another app's own folder is that app's business, not a harness
    if (p.startsWith(path.join(h, ".config", "magpie") + path.sep)) continue;
    let detected = false;
    try {
      // the agent's own path, not its parent folder: ~/.config alone would
      // make every agent that keeps its settings there look installed
      detected = fs.existsSync(p);
    } catch {}
    if (!detected) continue;
    list.push({ name, title: a.title, path: p, detected: true, wired: false, supported: false, model: "" });
  }
  catalogCache = { at: Date.now(), home: h, list };
  return list;
}

/**
 * Every harness the app knows, but only the ones installed on this machine
 * are shown: our own adapters (these can be connected) plus any other agent
 * from the catalog that is installed here (detected, but without an adapter
 * yet). A harness is "wired" only when it points at this gateway.
 */
export function harnessList(cfg, env = process.env) {
  const native = allHarnessStatus(cfg, env)
    .filter((h) => h.detected)
    .map((h) => ({ ...h, supported: true }));
  return [...native, ...detectedAgents()];
}

export function wireEntry(entry, cfg, env = process.env) {
  if (entry.supported === false) {
    throw new Error(`"${entry.title}" terdeteksi, tapi adapter-nya belum ada`);
  }
  return wireHarness(entry.name, cfg, env);
}

export function unwireEntry(entry) {
  return unwireHarness(entry.name);
}

export function wireHarness(name, cfg, env = process.env) {
  const h = HARNESSES[name];
  if (!h) throw new Error(`unknown harness "${name}": one of ${harnessNames().join(", ")}`);
  return h.wire(cfg, allModels(cfg, env));
}

export function unwireHarness(name) {
  const h = HARNESSES[name];
  if (!h) throw new Error(`unknown harness "${name}": one of ${harnessNames().join(", ")}`);
  return h.unwire();
}

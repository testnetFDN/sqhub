import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 18080;
export const APP_NAME = "SubQ Hub";

function xdg(env, kind, fallback) {
  const base = env[kind];
  return base && base.trim() ? base.trim() : fallback;
}

export function configDir(env = process.env) {
  if (env.SQHUB_CONFIG_DIR?.trim()) return path.resolve(env.SQHUB_CONFIG_DIR.trim());
  return path.join(xdg(env, "XDG_CONFIG_HOME", path.join(os.homedir(), ".config")), "sqhub");
}

export function dataDir(env = process.env) {
  if (env.SQHUB_DATA_DIR?.trim()) return path.resolve(env.SQHUB_DATA_DIR.trim());
  return path.join(xdg(env, "XDG_DATA_HOME", path.join(os.homedir(), ".local", "share")), "sqhub");
}

export function configPath(env = process.env) {
  return path.join(configDir(env), "config.json");
}

export function defaultConfig() {
  return {
    version: 1,
    gateway: { host: "127.0.0.1", port: DEFAULT_PORT },
    upstream: {
      subq: {
        name: "SubQ",
        baseURL: "https://api.subq.ai/v1",
        protocol: "openai-chat",
        apiKey: "",
        keys: [],
        fetchModels: true,
      },
    },
    providers: {},
    models: { extra: [] },
    harnesses: {},
  };
}

function merge(base, over) {
  if (Array.isArray(base) || Array.isArray(over)) return over ?? base;
  if (base && over && typeof base === "object" && typeof over === "object") {
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
    return out;
  }
  return over === undefined ? base : over;
}

export function loadConfig(env = process.env) {
  const file = configPath(env);
  if (!fs.existsSync(file)) return defaultConfig();
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return merge(defaultConfig(), raw);
}

export function saveConfig(cfg, env = process.env) {
  const file = configPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  return file;
}

export function subqKeys(cfg, env = process.env) {
  const s = cfg.upstream?.subq || {};
  const all = [env.SUBQ_API_KEY, ...(Array.isArray(s.keys) ? s.keys : []), s.apiKey]
    .map((k) => String(k || "").trim())
    .filter(Boolean);
  return [...new Set(all)];
}

export function subqKey(cfg, env = process.env) {
  return subqKeys(cfg, env)[0] || "";
}

export function gatewayURL(cfg) {
  const { host, port } = cfg.gateway;
  return `http://${host}:${port}`;
}

import fs from "node:fs";
import path from "node:path";
import { dataDir, subqKeys } from "./config.mjs";

// Fallback list, used when the API has not been reached yet. The live list is
// fetched from the SubQ API and cached; both are merged so a model SubQ adds
// later shows up, and a model that disappears from the API still stays here.
export const BUILTIN_SUBQ_MODELS = Object.freeze([
  "subq-savant-1.4",
  "subq-savant-latest",
  "subq-snap-1.1",
  "subq-snap-1.2",
  "subq-snap-latest",
  "subq-snap-1.3",
  "subq-snap-preview",
]);

// Context windows differ per model (Savant is 4M, Snap is 384K), and the
// Models API does not report them. These are the documented values, used
// until the API itself has been asked: when a request cannot fit, SubQ's error
// says the model's context window, and probeContextLimits() reads it from
// there and caches it.
export const SUBQ_CONTEXT = 4_194_304;
export const SUBQ_SNAP_CONTEXT = 393_216;
// What harnesses are told the output may be. Antigravity checks
// MaxTokenLimit <= context - maxOutputTokens, so keep it well under the
// smallest context window.
export const SUBQ_ADVERTISED_OUTPUT = 32_768;

export function fallbackContext(modelId) {
  const id = String(modelId).split("/").pop().toLowerCase();
  if (id.includes("snap")) return SUBQ_SNAP_CONTEXT;
  return SUBQ_CONTEXT;
}

const cachePath = (env) => path.join(dataDir(env), "catalog-subq.json");
const limitsPath = (env) => path.join(dataDir(env), "model-limits.json");

export function loadModelLimits(env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(limitsPath(env), "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) {
      return Object.fromEntries(Object.entries(j).filter(([, v]) => Number.isFinite(v) && v > 0));
    }
  } catch {}
  return {};
}

export function saveModelLimits(limits, env = process.env) {
  const file = limitsPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(limits, null, 2) + "\n");
}

/** Context window of one model: what the API told us, or the documented value. */
export function contextLimit(modelId, env = process.env) {
  const id = String(modelId).split("/").pop();
  return loadModelLimits(env)[id] || fallbackContext(id);
}

/**
 * Ask the API for every model's context window. A request whose max_tokens is
 * larger than the window is rejected before any tokens are generated, and the
 * error names the window, so this is cheap and safe.
 */
export async function probeContextLimits(cfg, env = process.env, fetchImpl = fetch) {
  const key = subqKeys(cfg, env)[0] || "";
  if (!key) return loadModelLimits(env);
  const base = (cfg.upstream?.subq?.baseURL || "https://api.subq.ai/v1").replace(/\/$/, "");
  const limits = { ...loadModelLimits(env) };
  for (const id of subqModelIds(cfg, env)) {
    try {
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: id, messages: [{ role: "user", content: "hi" }], max_tokens: 99_999_999 }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      const m = text.match(/context window of (\d+) tokens/i);
      if (m) limits[id] = Number(m[1]);
    } catch {}
  }
  saveModelLimits(limits, env);
  return limits;
}

export function loadCachedCatalog(env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(env), "utf8"));
    if (Array.isArray(j.models) && j.models.every((m) => typeof m === "string")) return j.models;
  } catch {}
  return [];
}

export function saveCachedCatalog(models, env = process.env) {
  const file = cachePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ fetchedAt: new Date().toISOString(), models }, null, 2) + "\n");
}

// Providers spell the context window differently. Take whichever field is
// there, the same way Magpie normalizes its provider metadata.
const LIMIT_FIELDS = ["context_length", "context_window", "max_context_window", "max_context_tokens", "maxContextLimit", "contextWindowSize"];

export async function refreshCatalog(cfg, env = process.env, fetchImpl = fetch) {
  const key = subqKeys(cfg, env)[0] || "";
  const base = cfg.upstream?.subq?.baseURL || "https://api.subq.ai/v1";
  const res = await fetchImpl(`${base.replace(/\/$/, "")}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`SubQ model list: HTTP ${res.status}`);
  const j = await res.json();
  const models = (j.data || []).map((m) => m.id).filter((id) => typeof id === "string" && id);
  if (!models.length) throw new Error("SubQ model list came back empty");
  saveCachedCatalog(models, env);
  const limits = { ...loadModelLimits(env) };
  for (const m of j.data || []) {
    const found = LIMIT_FIELDS.map((f) => m?.[f]).find((v) => Number.isFinite(v) && v > 0);
    if (m?.id && found) limits[m.id] = found;
  }
  saveModelLimits(limits, env);
  try {
    await probeContextLimits(cfg, env, fetchImpl);
  } catch {}
  return models;
}

/** Every SubQ model that exists right now: builtin + cached + configured extras. */
export function subqModelIds(cfg, env = process.env) {
  return [...new Set([...BUILTIN_SUBQ_MODELS, ...loadCachedCatalog(env)])].sort();
}

export function isLocked(modelId) {
  return String(modelId).split("/")[0] === "subq";
}

export function modelEntry(id, { locked = false } = {}) {
  const [provider, ...rest] = String(id).split("/");
  return { id, provider, upstreamId: rest.join("/") || id, locked };
}

/** All models the gateway serves: the locked SubQ ones first, then extras. */
export function allModels(cfg, env = process.env) {
  const locked = subqModelIds(cfg, env).map((m) => modelEntry(`subq/${m}`, { locked: true }));
  const extra = (cfg.models?.extra || []).map((id) => modelEntry(id, { locked: false }));
  const seen = new Set();
  return [...locked, ...extra].filter((m) => !seen.has(m.id) && seen.add(m.id));
}

export function addExtraModel(cfg, id) {
  if (isLocked(id)) return { added: false, why: `${id} is a SubQ model and is already always there` };
  const list = (cfg.models.extra ||= []);
  if (list.includes(id)) return { added: false, why: `${id} is already in the list` };
  list.push(id);
  return { added: true };
}

export function removeModel(cfg, id) {
  if (isLocked(id)) {
    return { removed: false, why: `${id} is a SubQ model: it can't be removed, the locked default stays` };
  }
  const list = (cfg.models.extra ||= []);
  const i = list.indexOf(id);
  if (i < 0) return { removed: false, why: `${id} is not in the list` };
  list.splice(i, 1);
  return { removed: true };
}

let keyTurn = 0;

export function providerFor(cfg, model, env = process.env) {
  if (model.provider === "subq") {
    const s = cfg.upstream?.subq || {};
    const keys = subqKeys(cfg, env);
    const apiKey = keys.length ? keys[keyTurn++ % keys.length] : "";
    return { baseURL: String(s.baseURL || "https://api.subq.ai/v1").replace(/\/$/, ""), apiKey, protocol: s.protocol || "openai-chat" };
  }
  const p = cfg.providers?.[model.provider];
  if (!p) return null;
  return { baseURL: String(p.baseURL || "").replace(/\/$/, ""), apiKey: p.apiKey || "", protocol: p.protocol || "openai-chat" };
}

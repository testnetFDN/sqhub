// One request, many tokens: pack whole directories into a single prompt and
// send it to a SubQ model through the gateway. This is the long-context path
// the app exists for - no chunking, no retrieval, the model sees everything.
import fs from "node:fs";
import path from "node:path";
import { gatewayURL, loadConfig } from "./config.mjs";

const SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "build", "out", "target",
  ".cache", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".gradle",
  "vendor", "coverage", ".turbo", ".parcel-cache",
]);

const TEXT_EXT = new Set([
  ".md", ".txt", ".json", ".jsonc", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".css", ".html", ".xml", ".svg", ".yml", ".yaml", ".toml", ".ini", ".cfg",
  ".sh", ".bash", ".zsh", ".py", ".go", ".rs", ".java", ".kt", ".c", ".h",
  ".cpp", ".hpp", ".sql", ".graphql", ".gql", ".env", ".conf", ".lock", ".csv",
  ".tsv", ".srt", ".vtt",
]);

function looksText(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

function walk(entry, files, limits) {
  let st;
  try {
    st = fs.statSync(entry, { throwIfNoEntry: false });
  } catch {
    return;
  }
  if (!st) return;
  if (st.isDirectory()) {
    let names;
    try {
      names = fs.readdirSync(entry, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names.sort((a, b) => a.name.localeCompare(b.name))) {
      if (d.isDirectory() && SKIP_DIRS.has(d.name)) continue;
      walk(path.join(entry, d.name), files, limits);
    }
    return;
  }
  if (!st.isFile() || st.size === 0 || st.size > limits.maxFileBytes) return;
  if (limits.bytes >= limits.maxBytes) return;
  const ext = path.extname(entry).toLowerCase();
  if (ext && !TEXT_EXT.has(ext)) return;
  let buf;
  try {
    buf = fs.readFileSync(entry);
  } catch {
    return;
  }
  if (!looksText(buf)) return;
  const take = Math.min(buf.length, limits.maxBytes - limits.bytes);
  files.push({ path: entry, text: buf.subarray(0, take).toString("utf8"), truncated: take < buf.length });
  limits.bytes += take;
}

/** Read the given files and directories as text, up to a total byte budget. */
export function collectFiles(paths, { maxBytes = 3_000_000, maxFileBytes = 2_000_000 } = {}) {
  const files = [];
  const limits = { maxBytes, maxFileBytes, bytes: 0 };
  for (const p of paths) walk(path.resolve(p), files, limits);
  return { files, bytes: limits.bytes };
}

const extOf = (p) => path.extname(p).replace(/^\./, "") || "text";

export function buildPrompt(files, question) {
  const parts = [
    `You are reading ${files.length} files from a project in one request. Read all of it before answering.`,
    "",
    "## Question",
    question,
    "",
    "## Files",
  ];
  for (const f of files) {
    parts.push("", `### ${f.path}${f.truncated ? " (truncated)" : ""}`, "```" + extOf(f.path), f.text.replace(/```/g, "``\u200b`"), "```");
  }
  return parts.join("\n");
}

/**
 * Send one packed request through the local gateway and return the answer
 * together with the token usage SubQ reports for it.
 */
export async function packRequest({ paths, ask, model, env = process.env, maxBytes, fetchImpl = fetch, timeoutMs = 900_000 }) {
  const { files, bytes } = collectFiles(paths, { maxBytes });
  if (!files.length) throw new Error("nothing to pack: no readable text files in those paths");
  const prompt = buildPrompt(files, ask);
  const url = gatewayURL(loadConfig(env));
  const res = await fetchImpl(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sqhub" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`gateway returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  if (!res.ok) throw new Error(`gateway returned HTTP ${res.status}: ${body?.error?.message || text.slice(0, 300)}`);
  return {
    files: files.length,
    bytes,
    prompt_tokens: body.usage?.prompt_tokens,
    completion_tokens: body.usage?.completion_tokens,
    answer: body.choices?.[0]?.message?.content || "",
  };
}

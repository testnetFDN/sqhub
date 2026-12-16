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

function walk(entry, files, limits, root) {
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
      walk(path.join(entry, d.name), files, limits, root);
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
  files.push({
    path: entry,
    root,
    rel: path.relative(root, entry),
    text: buf.subarray(0, take).toString("utf8"),
    truncated: take < buf.length,
  });
  limits.bytes += take;
}

/** Read the given files and directories as text, up to a total byte budget. */
export function collectFiles(paths, { maxBytes = 3_000_000, maxFileBytes = 2_000_000 } = {}) {
  const files = [];
  const limits = { maxBytes, maxFileBytes, bytes: 0 };
  for (const p of paths) {
    const abs = path.resolve(p);
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st) continue;
    walk(abs, files, limits, st.isDirectory() ? abs : path.dirname(abs));
  }
  return { files, bytes: limits.bytes };
}

const extOf = (p) => path.extname(p).replace(/^\./, "") || "text";
const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

// A small file tree per input root, so the model sees the shape of the project
// before it reads a single file.
function treeOf(items) {
  const root = { dirs: new Map(), files: [] };
  for (const f of items) {
    const parts = f.rel.split(path.sep);
    let node = root;
    for (const p of parts.slice(0, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push({ name: parts.at(-1), bytes: Buffer.byteLength(f.text) });
  }
  return root;
}

function renderTree(node, prefix = "") {
  const lines = [];
  const entries = [
    ...[...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, child]) => ({ name: name + "/", child })),
    ...[...node.files].sort((a, b) => a.name.localeCompare(b.name)).map((f) => ({ name: f.name, bytes: f.bytes })),
  ];
  entries.forEach((e, i) => {
    const last = i === entries.length - 1;
    lines.push(prefix + (last ? "└── " : "├── ") + e.name + (e.bytes !== undefined ? ` (${kb(e.bytes)})` : ""));
    if (e.child) lines.push(...renderTree(e.child, prefix + (last ? "    " : "│   ")));
  });
  return lines;
}

function structureSection(files) {
  const roots = new Map();
  for (const f of files) {
    if (!roots.has(f.root)) roots.set(f.root, []);
    roots.get(f.root).push(f);
  }
  const lines = [];
  for (const [root, items] of roots) {
    const bytes = items.reduce((s, f) => s + Buffer.byteLength(f.text), 0);
    lines.push(`### ${path.basename(root) || root}/ (${items.length} files, ${kb(bytes)})`, ...renderTree(treeOf(items)), "");
  }
  return lines;
}

function sizeSection(files) {
  const by = new Map();
  for (const f of files) {
    const e = path.extname(f.rel).toLowerCase() || "(no extension)";
    const cur = by.get(e) || { files: 0, bytes: 0 };
    by.set(e, { files: cur.files + 1, bytes: cur.bytes + Buffer.byteLength(f.text) });
  }
  return [...by.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(([e, v]) => `- ${e}: ${v.files} files, ${kb(v.bytes)}`);
}

export function buildPrompt(files, question) {
  const total = files.reduce((s, f) => s + Buffer.byteLength(f.text), 0);
  const parts = [
    `You are reading an entire project in one request: ${files.length} files, ${kb(total)}. Nothing was retrieved or chunked; all of it is here. Read all of it before answering.`,
    "",
    "## Question",
    question,
    "",
    "## Project structure",
    ...structureSection(files),
    "## Size by file type",
    ...sizeSection(files),
    "",
    "## Files",
  ];
  for (const f of files) {
    parts.push(
      "",
      `### ${path.join(path.basename(f.root), f.rel)}${f.truncated ? " (truncated)" : ""}`,
      "```" + extOf(f.rel),
      f.text.replace(/```/g, "``\u200b`"),
      "```",
    );
  }
  parts.push("", "## Task", question);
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

  // Streamed on purpose: a long prompt can take minutes before the first
  // token, and a silent connection may be dropped. Streamed, the server keeps
  // talking while it works.
  const send = (withUsage) =>
    fetchImpl(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sqhub" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        stream: true,
        ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  let res = await send(true);
  if (!res.ok && res.status === 400) {
    // not every OpenAI-compatible server knows stream_options
    res = await send(false);
  }
  if (!res.ok) {
    const text = await res.text();
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text)?.error?.message || msg;
    } catch {}
    throw new Error(`gateway returned HTTP ${res.status}: ${msg}`);
  }

  const type = res.headers.get("content-type") || "";
  if (!type.includes("event-stream")) {
    const body = await res.json();
    return {
      files: files.length,
      bytes,
      prompt_tokens: body.usage?.prompt_tokens,
      completion_tokens: body.usage?.completion_tokens,
      answer: body.choices?.[0]?.message?.content || "",
    };
  }

  let answer = "";
  let usage = null;
  let buf = "";
  const dec = new TextDecoder();
  const line = (l) => {
    const t = l.trim();
    if (!t.startsWith("data:")) return;
    const data = t.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    const d = j.choices?.[0]?.delta;
    if (d?.content) answer += d.content;
    if (j.usage) usage = j.usage;
  };
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  if (buf) line(buf);
  return {
    files: files.length,
    bytes,
    prompt_tokens: usage?.prompt_tokens ?? Math.ceil(bytes / 4),
    completion_tokens: usage?.completion_tokens,
    answer,
  };
}

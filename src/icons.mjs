import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "./config.mjs";

// Automatic icons: no image files to curate. A model's name decides its
// colours and its letters, so the same model always gets the same icon.

export function hashToInt(text) {
  return crypto.createHash("sha256").update(String(text)).digest().readUInt32BE(0);
}

const VERSIONISH = /^\d+(\.\d+)*$|^v\d/i;

const displayName = (modelId) => String(modelId).replace(/^harness\//, "");

export function initials(modelId) {
  const parts = displayName(modelId)
    .split(/[/\-_.:\s]+/)
    .filter((p) => p && !VERSIONISH.test(p));
  const letters = parts.slice(0, 2).map((p) => p[0].toUpperCase());
  if (!letters.length) return "?";
  return letters.join("");
}

export function palette(modelId) {
  const h = hashToInt(modelId);
  const hue = h % 360;
  const hue2 = (hue + 42) % 360;
  const hsl = (hu, s, l) => {
    const a = (s * Math.min(l, 1 - l)) / 100;
    const f = (n) => {
      const k = (n + hu / 30) % 12;
      return Math.round(255 * (l / 100 - (a / 100) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return `rgb(${f(0)},${f(8)},${f(4)})`;
  };
  return { from: hsl(hue, 72, 58), to: hsl(hue2, 68, 34) };
}

export function iconSVG(modelId) {
  const { from, to } = palette(modelId);
  const text = initials(modelId);
  const h = hashToInt(`${modelId}:shape`);
  const shape = h % 3; // 0 rounded square, 1 squircle-ish blob, 2 hexagon
  let bg;
  if (shape === 0) {
    bg = `<rect x="8" y="8" width="112" height="112" rx="28" fill="url(#g)"/>`;
  } else if (shape === 1) {
    bg = `<path d="M64 6c34 0 58 24 58 58s-24 58-58 58S6 98 6 64 30 6 64 6z" fill="url(#g)"/>`;
  } else {
    bg = `<path d="M64 6 116 36v56l-52 30-52-30V36z" fill="url(#g)"/>`;
  }
  const fontSize = text.length > 1 ? 50 : 60;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${from}"/>
      <stop offset="1" stop-color="${to}"/>
    </linearGradient>
  </defs>
  ${bg}
  <text x="64" y="${64 + fontSize / 3}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="700" font-size="${fontSize}" fill="#fff" opacity="0.95">${text}</text>
</svg>`;
}

export function iconSlug(modelId) {
  return String(modelId).replace(/[^A-Za-z0-9._-]+/g, "_");
}

export function iconPath(modelId, env = process.env) {
  return path.join(dataDir(env), "icons", `${iconSlug(modelId)}.svg`);
}

export function writeIcon(modelId, env = process.env) {
  const file = iconPath(modelId, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, iconSVG(modelId));
  return file;
}

// ---- brand icons ----
// Brand marks are plain files in one folder (assets/brand-icons), named after
// the product ("antigravity-color", "opencode"). A harness's title resolves to
// one of them by name: the longest match wins, "-color" is the vendor mark,
// then the plain name. Anything unmatched falls back to the generated icon.

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function brandDir() {
  return path.join(PKG_DIR, "assets", "brand-icons");
}

export function appIconPath() {
  return path.join(PKG_DIR, "assets", "app-icon.svg");
}

// a few products ship under another product's mark
const ALIASES = { vscodium: "vscode", cursorcli: "cursor" };

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

let brandFiles = null;

function brandSet() {
  if (brandFiles) return brandFiles;
  brandFiles = new Map();
  try {
    for (const f of fs.readdirSync(brandDir())) {
      const ext = path.extname(f).toLowerCase();
      if (ext === ".svg" || ext === ".png") brandFiles.set(f.slice(0, -ext.length), f);
    }
  } catch {}
  return brandFiles;
}

function words(title) {
  return String(title)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export function brandIcon(title) {
  const set = brandSet();
  if (!title || !set.size) return null;
  const w = words(title);
  const spaced = String(title).trim().toLowerCase().split(/\s+/);
  const keys = [];
  for (let n = w.length; n >= 1; n--) {
    const joined = w.slice(0, n).join("");
    const dashed = w.slice(0, n).join("-").toLowerCase();
    keys.push(norm(joined) + "-color", norm(joined), dashed + "-color", dashed);
  }
  // "NextAI Translator" is stored as nextai-translator.svg
  for (let n = spaced.length; n >= 1; n--) keys.push(spaced.slice(0, n).join("-").replace(/[^a-z0-9-]+/g, "-"));
  // "JetBrains Air" has no JetBrains mark but does have Air's
  for (const word of w) keys.push(norm(word) + "-color", norm(word));
  for (const key of keys) {
    const name = ALIASES[key] || key;
    if (set.has(name)) return path.join(brandDir(), set.get(name));
  }
  return null;
}

export function iconType(file) {
  return path.extname(String(file)).toLowerCase() === ".png" ? "image/png" : "image/svg+xml";
}

export function listIcons(env = process.env) {
  const dir = path.join(dataDir(env), "icons");
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".svg")).sort();
  } catch {
    return [];
  }
}

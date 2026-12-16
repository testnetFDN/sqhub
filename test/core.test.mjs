import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultConfig, loadConfig, saveConfig, configPath } from "../src/config.mjs";
import { allModels, addExtraModel, removeModel, isLocked } from "../src/catalog.mjs";
import { iconSVG, initials, iconSlug, writeIcon } from "../src/icons.mjs";
import { wireHarness, unwireHarness } from "../src/harness.mjs";
import { collectFiles, buildPrompt, packRequest } from "../src/pack.mjs";

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqhub-test-"));
  return { dir, env: { ...process.env, XDG_CONFIG_HOME: path.join(dir, "config"), XDG_DATA_HOME: path.join(dir, "data"), HOME: dir } };
}

test("config roundtrip", () => {
  const { env } = tempEnv();
  const cfg = defaultConfig();
  cfg.gateway.port = 19000;
  saveConfig(cfg, env);
  const back = loadConfig(env);
  assert.equal(back.gateway.port, 19000);
  assert.equal(configPath(env).startsWith(env.XDG_CONFIG_HOME), true);
});

test("SubQ models are locked and can't be removed", () => {
  const { env } = tempEnv();
  const cfg = defaultConfig();
  const subq = allModels(cfg, env).filter((m) => m.provider === "subq");
  assert.ok(subq.length >= 7);
  assert.ok(subq.every((m) => m.locked));
  const r = removeModel(cfg, "subq/subq-savant-1.4");
  assert.equal(r.removed, false);
  assert.match(r.why, /can't be removed/);
  assert.ok(allModels(cfg, env).some((m) => m.id === "subq/subq-savant-1.4"));
});

test("extra models can be added and removed", () => {
  const { env } = tempEnv();
  const cfg = defaultConfig();
  assert.equal(addExtraModel(cfg, "openrouter/meta/muse-ember-1.1").added, true);
  assert.ok(allModels(cfg, env).some((m) => m.id === "openrouter/meta/muse-ember-1.1"));
  assert.equal(removeModel(cfg, "openrouter/meta/muse-ember-1.1").removed, true);
  assert.ok(!allModels(cfg, env).some((m) => m.id === "openrouter/meta/muse-ember-1.1"));
});

test("icons are deterministic and derived from the model name", () => {
  assert.equal(iconSVG("subq/subq-savant-1.4"), iconSVG("subq/subq-savant-1.4"));
  assert.notEqual(iconSVG("subq/subq-savant-1.4"), iconSVG("subq/subq-snap-1.1"));
  assert.equal(initials("subq/subq-savant-1.4"), "SS");
  assert.match(iconSVG("subq/subq-savant-1.4"), /^<svg/);
  const { env } = tempEnv();
  const file = writeIcon("subq/subq-savant-1.4", env);
  assert.ok(fs.existsSync(file));
});

test("pack collects text files in one prompt and skips junk", () => {
  const { dir } = tempEnv();
  fs.mkdirSync(path.join(dir, "project", "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(dir, "project", "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "project", "src", "a.mjs"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "project", "README.md"), "# hi\n");
  fs.writeFileSync(path.join(dir, "project", "node_modules", "dep.js"), "should not be read\n");
  fs.writeFileSync(path.join(dir, "project", "blob.bin"), Buffer.from([0, 1, 2, 3]));
  const { files } = collectFiles([path.join(dir, "project")]);
  const paths = files.map((f) => path.basename(f.path)).sort();
  assert.deepEqual(paths, ["README.md", "a.mjs"]);
  const prompt = buildPrompt(files, "what is this?");
  assert.match(prompt, /## Question\nwhat is this\?/);
  assert.match(prompt, /### .*a\.mjs/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pack streams the answer and keeps the usage", async () => {
  const { dir } = tempEnv();
  const file = path.join(dir, "a.md");
  fs.writeFileSync(file, "hello");
  const sse = [
    'data: {"choices":[{"delta":{"content":"hi "}}]}',
    "",
    'data: {"choices":[{"delta":{"content":"there"}}],"usage":{"prompt_tokens":12,"completion_tokens":3}}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fakeFetch = async () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
  const r = await packRequest({ paths: [file], ask: "q", model: "subq/subq-savant-1.4", fetchImpl: fakeFetch });
  assert.equal(r.answer, "hi there");
  assert.equal(r.prompt_tokens, 12);
  assert.equal(r.completion_tokens, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("opencode harness wire and unwire", () => {
  const { dir, env } = tempEnv();
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const cfg = defaultConfig();
    const r = wireHarness("opencode", cfg, env);
    const saved = JSON.parse(fs.readFileSync(r.path, "utf8"));
    assert.ok(saved.providers.sqhub);
    assert.equal(saved.providers.sqhub.settings.baseURL, "http://127.0.0.1:18080/v1");
    assert.ok(Object.keys(saved.providers.sqhub.models).includes("subq/subq-savant-1.4"));
    assert.equal(saved.providers.sqhub.models["subq/subq-savant-1.4"].limit.context, 4_194_304);
    assert.equal(saved.providers.sqhub.models["subq/subq-snap-1.3"].limit.context, 393_216);
    unwireHarness("opencode");
    const after = JSON.parse(fs.readFileSync(r.path, "utf8"));
    assert.equal(after.providers.sqhub, undefined);
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultConfig, loadConfig, saveConfig, configPath } from "../src/config.mjs";
import { allModels, addExtraModel, removeModel, isLocked } from "../src/catalog.mjs";
import { iconSVG, initials, iconSlug, writeIcon } from "../src/icons.mjs";
import { wireHarness, unwireHarness } from "../src/harness.mjs";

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

test("antigravity wire also prepares its launcher, unwire takes it back", () => {
  const { dir } = tempEnv();
  const oldHome = process.env.HOME;
  process.env.HOME = dir;
  try {
    const apps = path.join(dir, ".local", "share", "applications");
    fs.mkdirSync(apps, { recursive: true });
    const launcher = path.join(apps, "antigravity.desktop");
    fs.writeFileSync(launcher, '[Desktop Entry]\nName=Antigravity\nExec="/opt/Antigravity/antigravity" --no-sandbox %U\nType=Application\n');

    const cfg = defaultConfig();
    wireHarness("agy", cfg, { ...process.env, HOME: dir });
    const wired = fs.readFileSync(launcher, "utf8");
    assert.match(wired, /^Exec=env AGY_LLM_GATEWAY_URL=http:\/\/127\.0\.0\.1:18080 /m);
    const settings = JSON.parse(fs.readFileSync(path.join(dir, ".antigravity", "settings.json"), "utf8"));
    assert.equal(settings.models.defaultModelId, "subq/subq-savant-1.4");

    unwireHarness("agy");
    const back = fs.readFileSync(launcher, "utf8");
    assert.doesNotMatch(back, /AGY_LLM_GATEWAY_URL/);
    assert.match(back, /^Exec="\/opt\/Antigravity\/antigravity" --no-sandbox %U$/m);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createGateway } from "../src/gateway.mjs";
import { defaultConfig } from "../src/config.mjs";
import { iconSlug } from "../src/icons.mjs";

function start(env) {
  const cfg = defaultConfig();
  cfg.gateway.port = 0;
  const server = createGateway(cfg, env);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, cfg, url: `http://127.0.0.1:${server.address().port}` })));
}

test("gateway serves models, icons and the dashboard", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqhub-gw-"));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, "c"), XDG_DATA_HOME: path.join(dir, "d") };
  const { server, url } = await start(env);
  try {
    const models = await (await fetch(`${url}/v1/models`)).json();
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes("subq/subq-savant-1.4"));
    assert.ok(models.data.find((m) => m.id === "subq/subq-savant-1.4").locked);

    const agy = await (await fetch(`${url}/v1/models?format=antigravity`)).json();
    const savant = agy.list.find((m) => m.modelId === "subq/subq-savant-1.4");
    assert.equal(savant.maxTokens, 4194304);
    assert.equal(savant.maxOutputTokens, 32768);
    assert.ok(savant.maxTokens - savant.maxOutputTokens > 4154304);

    const icon = await fetch(`${url}/icons/${iconSlug("subq/subq-savant-1.4")}.svg`);
    assert.equal(icon.status, 200);
    assert.match(await icon.text(), /^<svg/);

    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SubQ Hub/);

    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.ok, true);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

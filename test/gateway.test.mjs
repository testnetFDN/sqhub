import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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
    const snap = agy.list.find((m) => m.modelId === "subq/subq-snap-1.3");
    assert.equal(snap.maxTokens, 393216);
    assert.ok(agy.list.some((m) => m.modelId === "subq/subq-savant-1.4:high"));

    const entry = models.data.find((m) => m.id === "subq/subq-savant-1.4");
    assert.equal(entry.context_length, 4194304);
    assert.equal(entry.context_window, 4194304);
    assert.equal(entry.max_context_window, 4194304);
    assert.equal(entry.maxTokens, 4194304);
    assert.equal(entry.maxOutputTokens, 32768);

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

test("a reasoning-level model id becomes reasoning_effort upstream", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqhub-gw-"));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, "c"), XDG_DATA_HOME: path.join(dir, "d") };
  let seen = null;
  const mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const cfg = defaultConfig();
  cfg.upstream.subq.baseURL = `http://127.0.0.1:${mock.address().port}/v1`;
  cfg.upstream.subq.apiKey = "k";
  const server = createGateway(cfg, env);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "subq/subq-savant-1.4:high", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 200);
    assert.equal(seen.model, "subq-savant-1.4");
    assert.equal(seen.reasoning_effort, "high");
  } finally {
    server.close();
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

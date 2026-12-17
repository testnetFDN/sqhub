import http from "node:http";
import https from "node:https";
import { allModels, providerFor, refreshCatalog, contextLimit, SUBQ_ADVERTISED_OUTPUT } from "./catalog.mjs";
import { convertRequest, convertResponse, StreamTranslator } from "./anthropic.mjs";
import nodePath from "node:path";
import fs from "node:fs";
import { dataDir, gatewayURL, loadConfig, saveConfig, subqKey, subqKeys } from "./config.mjs";
import { appIconPath, brandDir, brandIcon, iconSVG, iconSlug, iconType } from "./icons.mjs";
import { harnessList, harnessStatus, wireEntry, wireHarness, unwireEntry } from "./harness.mjs";

function sendJSON(res, status, body) {
  const raw = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": raw.length });
  res.end(raw);
}

function oaiError(res, status, message, type = "api_error") {
  sendJSON(res, status, { error: { message, type, param: null, code: null } });
}

function readBody(req, max = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > max) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// A fetch-shaped request over node:http(s). node's fetch gives up on a
// response that has not started after 5 minutes, which a very large prompt
// easily exceeds; this has no such deadline.
function httpRequest(url, { method = "GET", headers = {}, body, signal, retries = 2 } = {}) {
  const u = new URL(url);
  const mod = u.protocol === "https:" ? https : http;
  const buf = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = { ...headers };
  if (buf) h["Content-Length"] = buf.length;

  const attempt = (left) =>
    new Promise((resolve, reject) => {
      const req = mod.request(u, { method, headers: h }, (res) => {
        let buffered = null;
        const readAll = async () => {
          if (buffered !== null) return buffered;
          const parts = [];
          for await (const c of res) parts.push(c);
          buffered = Buffer.concat(parts);
          return buffered;
        };
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          headers: { get: (n) => res.headers[String(n).toLowerCase()] ?? null },
          body: res,
          text: async () => (await readAll()).toString("utf8"),
          json: async () => JSON.parse((await readAll()).toString("utf8")),
        });
      });
      req.on("error", (err) => {
        // A dropped connection before the response starts is worth one more
        // try; the prompt is large but nothing has been generated yet.
        if (left > 0 && !signal?.aborted) setTimeout(() => attempt(left - 1).then(resolve, reject), 1500);
        else reject(err);
      });
      if (signal) {
        if (signal.aborted) req.destroy(signal.reason);
        else signal.addEventListener("abort", () => req.destroy(signal.reason), { once: true });
      }
      if (buf) req.write(buf);
      req.end();
    });

  return attempt(retries);
}

// A model id may carry a reasoning level: "subq/subq-savant-1.4:high".
const EFFORT_RE = /:(low|medium|high|max)$/;
const effortOf = (id) => EFFORT_RE.exec(String(id || ""))?.[1] || "";
const baseId = (id) => String(id || "").replace(EFFORT_RE, "");

// Savant can be asked for a reasoning effort; the levels are listed as
// separate entries so a harness can offer them as choices.
const effortsOf = (m) => (m.provider === "subq" && /savant/.test(m.id) ? ["", "low", "high", "max"] : [""]);

function findModel(cfg, id, env) {
  const models = allModels(cfg, env);
  const base = baseId(id);
  return models.find((m) => m.id === base) || models.find((m) => m.upstreamId === base) || null;
}

function authorized(req, cfg) {
  const expected = cfg.gateway?.apiKey;
  if (!expected) return true;
  const got = (req.headers.authorization || "").replace(/^Bearer\s+/i, "") || req.headers["x-api-key"] || "";
  return got === expected;
}

function antigravityList(cfg, env) {
  const list = [];
  for (const m of allModels(cfg, env)) {
    const big = m.provider === "subq";
    const context = big ? contextLimit(m.id, env) : 1_000_000;
    const output = big ? SUBQ_ADVERTISED_OUTPUT : 128_000;
    for (const effort of effortsOf(m)) {
      list.push({
        modelId: effort ? `${m.id}:${effort}` : m.id,
        displayName: effort ? `${m.id} · ${effort[0].toUpperCase()}${effort.slice(1)}` : m.id,
        maxTokens: context,
        maxOutputTokens: output,
        supportsImages: true,
        supportsThinking: true,
      });
    }
  }
  return { list };
}

async function proxy(req, res, cfg, env, bodyBuf, pathAndQuery) {
  let body;
  try {
    body = JSON.parse(bodyBuf.toString("utf8") || "{}");
  } catch {
    return oaiError(res, 400, "request body is not valid JSON", "invalid_request_error");
  }
  const model = findModel(cfg, body.model, env);
  if (!model) return oaiError(res, 404, `no model "${body.model}": sqhub models lists them`, "invalid_request_error");
  const upstream = providerFor(cfg, model, env);
  if (!upstream || !upstream.baseURL) return oaiError(res, 500, `provider "${model.provider}" has no base URL`);
  if (!upstream.apiKey) return oaiError(res, 401, `provider "${model.provider}" has no API key: add one in Providers`);
  if (upstream.protocol === "anthropic") {
    return oaiError(res, 400, `provider "${model.provider}" speaks the Anthropic protocol: use /v1/messages`, "invalid_request_error");
  }

  const effort = effortOf(body.model);
  if (effort && !body.reasoning_effort) body.reasoning_effort = effort;
  body.model = model.upstreamId;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${upstream.apiKey}` };
  if (req.headers.accept) headers.Accept = req.headers.accept;

  let up;
  try {
    up = await httpRequest(`${upstream.baseURL}${pathAndQuery}`, {
      method: "POST",
      headers,
      body: Buffer.from(JSON.stringify(body)),
      signal: AbortSignal.timeout(30 * 60_000),
    });
  } catch (err) {
    return oaiError(res, 502, `${model.provider}: ${err.message}`);
  }

  res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": "no-store" });
  if (!up.body) return res.end();
  try {
    for await (const chunk of up.body) res.write(chunk);
  } catch {
    // client went away or upstream cut the stream
  } finally {
    res.end();
  }
}

// Anthropic Messages in, OpenAI Chat Completions to the provider, Anthropic out.
async function anthropicProxy(req, res, cfg, env, bodyBuf) {
  let body;
  try {
    body = JSON.parse(bodyBuf.toString("utf8") || "{}");
  } catch {
    return oaiError(res, 400, "request body is not valid JSON", "invalid_request_error");
  }
  const payload = convertRequest(body);
  const model = findModel(cfg, payload.model, env);
  if (!model) return oaiError(res, 404, `no model "${payload.model}": sqhub models lists them`, "invalid_request_error");
  const upstream = providerFor(cfg, model, env);
  if (!upstream || !upstream.baseURL) return oaiError(res, 500, `provider "${model.provider}" has no base URL`);
  if (!upstream.apiKey) return oaiError(res, 401, `provider "${model.provider}" has no API key: add one in Providers`);

  if (upstream.protocol === "anthropic") {
    // The provider speaks Anthropic natively: forward the request as it is.
    let up;
    try {
      up = await httpRequest(`${upstream.baseURL}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${upstream.apiKey}`,
          "x-api-key": upstream.apiKey,
          "anthropic-version": req.headers["anthropic-version"] || "2023-06-01",
        },
        body: bodyBuf,
        signal: AbortSignal.timeout(30 * 60_000),
      });
    } catch (err) {
      return oaiError(res, 502, `${model.provider}: ${err.message}`);
    }
    res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/json" });
    if (!up.body) return res.end();
    try {
      for await (const chunk of up.body) res.write(chunk);
    } catch {}
    return res.end();
  }

  const effort = effortOf(payload.model);
  if (effort && !payload.reasoning_effort) payload.reasoning_effort = effort;
  payload.model = model.upstreamId;
  let up;
  try {
    up = await httpRequest(`${upstream.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${upstream.apiKey}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30 * 60_000),
    });
  } catch (err) {
    return oaiError(res, 502, `${model.provider}: ${err.message}`);
  }

  if (!payload.stream) {
    const text = await up.text();
    if (!up.ok) {
      res.writeHead(up.status, { "Content-Type": "application/json" });
      return res.end(text);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return oaiError(res, 502, "upstream sent a reply that is not JSON");
    }
    return sendJSON(res, 200, convertResponse(json, body.model));
  }

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  const tr = new StreamTranslator(body.model || model.id);
  const dec = new TextDecoder();
  let buf = "";
  const handleLine = (line) => {
    const t = line.trim();
    if (!t.startsWith("data:")) return;
    const data = t.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    for (const ev of tr.push(chunk)) res.write(ev);
  };
  try {
    for await (const value of up.body) {
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
    if (buf) handleLine(buf);
  } catch {
    // upstream cut the stream; close the message cleanly below
  }
  for (const ev of tr.end()) res.write(ev);
  res.end();
}

// ---------- the app UI ----------

const CSS = `
body::before{content:"";position:fixed;top:0;left:0;right:0;height:3px;z-index:9;background:linear-gradient(90deg,#fee235 0 20%,#888 20% 40%,#2f499e 40% 60%,#3f7d3c 60% 80%,#ea5324 80% 100%)}
:root{color-scheme:dark;--bg:#070c14;--panel:#0b1322;--line:#1c2740;--text:#e6edf7;--muted:#7d8ca6;--accent:#fee235;--ok:#3f7d3c;--amber:#fee235;--subq-blue:#2f499e;--subq-orange:#ea5324;--subq-gray:#888--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:#080d16;color:var(--text);font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:880px;margin:0 auto;padding:30px 18px 80px}
.top{display:flex;align-items:center;gap:12px;min-width:0}
.top > img{width:38px;height:38px;border-radius:10px;flex:none}
h1{font-size:20px;margin:0;font-weight:700;letter-spacing:-.01em;line-height:1.2}
h1 .q{color:var(--accent)}
.tagline{color:var(--muted);font-size:11.5px;margin-top:2px}
.pills{display:flex;gap:7px;margin-left:auto;flex-wrap:wrap;justify-content:flex-end;min-width:0}
.pill{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);background:var(--panel);border-radius:999px;padding:5px 11px;font:500 11px/1.2 var(--mono);color:#9fb0cc;max-width:260px}
.pill > span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#keypill{display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}
.on{background:var(--ok);box-shadow:0 0 8px rgba(63,125,60,.65)}
.off{background:#8a97ad}
nav{display:inline-flex;gap:4px;margin:20px 0 6px;background:var(--panel);border:1px solid var(--line);border-radius:11px;padding:4px}
nav a{padding:7px 18px;border-radius:8px;color:#93a2b8;text-decoration:none;font-size:13px;font-weight:600;transition:background .12s,color .12s}
nav a:hover{color:#dbe6f5}
nav a.active{color:#fff;background:var(--subq-blue);box-shadow:0 1px 0 rgba(255,255,255,.04) inset}
h2{display:flex;align-items:center;gap:8px;font-size:11px;color:#71809a;text-transform:uppercase;letter-spacing:.14em;margin:26px 2px 10px;font-weight:700}
h2 .count{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:18px;padding:0 6px;border-radius:6px;background:#101b2e;border:1px solid var(--line);color:#9fb0cc;font:600 10px/1 var(--mono);letter-spacing:0}
.card{border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,#0c1526,#0a111d);margin-bottom:10px;overflow:hidden}
.card-head{display:flex;align-items:center;gap:12px;padding:13px 14px;min-width:0}
.hicon{width:34px;height:34px;border-radius:9px;flex:none}
.brand{border-radius:3px;background:#0b1220}
.grow{flex:1;min-width:0}
.title{font-weight:650;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.subline{display:flex;align-items:center;gap:6px;font:400 11px/1.4 var(--mono);color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.card-body{display:flex;align-items:center;gap:8px;padding:0 14px 13px 60px;flex-wrap:wrap}
select{background:#080e1a;border:1px solid #24324e;color:#cfe0f7;border-radius:9px;padding:7px 9px;font:inherit;font-size:12.5px;font-family:var(--mono);max-width:100%;min-width:0;flex:1}
select:focus,input:focus{outline:none;border-color:var(--subq-blue);box-shadow:0 0 0 3px rgba(47,73,158,.35)}
.details{display:none;padding:0 14px 13px 60px;font:400 11px/1.5 var(--mono);color:#6c7c96;word-break:break-all}
.details.show{display:block}
button{background:var(--subq-blue);color:#fff;border:0;border-radius:9px;padding:8px 13px;font:600 12.5px/1.2 inherit;font-family:inherit;cursor:pointer;transition:background .12s,transform .04s}
button:hover{background:#3a58b8}
button:active{transform:translateY(1px)}
button.ghost{background:#131e32;border:1px solid #24324e;color:#cfe0f7}
button.ghost:hover{background:#182541}
button.small{padding:5px 11px;font-size:12px}
button:disabled{opacity:.45;cursor:default}
input{background:#080e1a;border:1px solid #24324e;color:var(--text);border-radius:9px;padding:9px 11px;font:inherit;font-size:12.5px;flex:1;min-width:0}
#filter{width:100%;margin:0 0 10px}
.row{display:flex;align-items:center;gap:11px;padding:10px 14px;border-bottom:1px solid #111a2b;min-width:0;transition:background .12s}
.row:hover{background:#0d1626}
.row:last-child{border-bottom:0}
.row > button{flex:none}
.row .subline{min-width:0}
.switch{position:relative;width:42px;height:24px;flex:none;display:inline-block}
.switch input{opacity:0;width:0;height:0;position:absolute}
.switch i{position:absolute;inset:0;background:#24324e;border-radius:999px;cursor:pointer;transition:.15s}
.switch i:before{content:"";position:absolute;width:18px;height:18px;left:3px;top:3px;background:#8ea0bb;border-radius:50%;transition:.15s}
.switch input:checked + i{background:var(--subq-blue)}
.switch input:checked + i:before{transform:translateX(18px);background:#fff}
.badge{font:700 9.5px/1 var(--mono);letter-spacing:.05em;border-radius:5px;padding:3px 7px;white-space:nowrap}
.lock{color:#1d1703;border:1px solid var(--subq-yellow,#fee235);background:var(--subq-yellow,#fee235)}
.ok{color:#9adf8f;border:1px solid #2c5e2a;background:#12240f}
.no{color:#8ea0bb;border:1px solid #24324e;background:#0d1526}
.note{color:#6c7c96;font-size:11.5px;margin:10px 2px}
.form{padding:6px 14px 15px;display:grid;gap:10px}
.field{display:flex;align-items:center;gap:12px}
.field > span{width:84px;flex:none;font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
.field input,.field select{flex:1}
.check{display:flex;align-items:center;gap:9px;font-size:12.5px;color:#9fb0cc;cursor:pointer}
.check input{flex:none;width:15px;height:15px;margin:0;accent-color:#2f6fed}
.form-actions{display:flex;gap:8px;margin-top:2px}
.edit{background:#16233d;border:1px solid #24324e;color:#cfe0f7}
#models,.mgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(185px,1fr));gap:8px;padding:12px}
.mcard{display:flex;align-items:center;gap:7px;min-width:0;padding:8px 10px;border:1px solid #1b2740;border-radius:9px;background:#0a1322;font:400 11px/1.3 var(--mono);color:#a9b8cf}
.mcard.locked{border-color:#2c2c1e;background:#0f1220}
.mcard .mid{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcard .mprov{color:#5f708c}
.lockicon{flex:none;color:var(--amber)}
.keybar{display:flex;gap:8px;margin:10px 0}
.pcard{padding:0}
.phead{display:flex;align-items:center;gap:12px;width:100%;padding:13px 14px;background:none;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:14px}
.phead:hover{background:#0d1729}
.phead .grow{display:flex;flex-direction:column;min-width:0}
.phead .title{font-weight:600;font-size:13.5px}
.phead .subline{color:var(--muted);font:11px var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.phead .chev{color:var(--muted);font-size:11px;margin-left:2px}
.pbody{padding:2px 14px 16px;border-top:1px solid var(--line)}
.pbody h3{font-size:10.5px;text-transform:uppercase;letter-spacing:.12em;color:#71809a;margin:16px 0 8px;font-weight:700}
.toast{position:fixed;right:16px;bottom:16px;background:#12203c;border:1px solid var(--subq-blue);border-radius:10px;padding:10px 14px;font-size:12.5px;display:none;max-width:70vw;box-shadow:0 10px 40px rgba(0,0,0,.5)}
@media (max-width:560px){
  main{padding:20px 12px 70px}
  .top{flex-wrap:wrap}
  .pills{margin-left:0;width:100%;justify-content:flex-start}
  .pill{max-width:100%}
  nav{width:100%}
  nav a{flex:1;text-align:center;padding:7px 10px}
  .card-head{gap:9px;padding:11px 11px}
  .card-body,.details{padding-left:11px;padding-right:11px}
  .row{gap:8px;padding:9px 11px}
  .hicon{width:30px;height:30px}
  .field{flex-wrap:wrap}
  .field > span{width:100%}
}
`;

const APP_JS = `
var $ = function (s) { return document.querySelector(s); };
function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
function toast(t){ var el=$('#toast'); el.textContent=t; el.style.display='block'; clearTimeout(toast.t); toast.t=setTimeout(function(){ el.style.display='none'; },2800); }
async function post(url, body){
  var r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body||{})});
  var j = await r.json().catch(function(){ return {}; });
  if(!r.ok) throw new Error((j.error && j.error.message) || j.message || ('HTTP '+r.status));
  return j;
}
function tab(name){
  Array.prototype.forEach.call(document.querySelectorAll('nav a'), function(a){ a.classList.toggle('active', a.dataset.tab===name); });
  $('#panel-harnesses').style.display = name==='harnesses' ? '' : 'none';
  $('#panel-providers').style.display = name==='providers' ? '' : 'none';
}
function modelOptions(h, models){
  var out = '<option value="">Default model</option>';
  for(var i=0;i<models.length;i++){
    var m = models[i];
    out += '<option value="'+esc(m.id)+'"'+(h.model===m.id?' selected':'')+'>'+esc(m.id)+'</option>';
  }
  return out;
}
function wiredCard(h, models){
  var icon = '/icons/h/'+encodeURIComponent(h.name)+'.svg?v=2';
  return '<div class="card">' +
    '<div class="card-head">' +
      '<img class="hicon" src="'+icon+'" width="34" height="34" alt=""/>' +
      '<div class="grow"><div class="title">'+esc(h.title)+'</div>' +
      '<div class="subline"><span class="dot on"></span>Connected · '+models.length+' models</div></div>' +
      '<label class="switch"><input type="checkbox" checked data-toggle="'+esc(h.name)+'"/><i></i></label>' +
    '</div>' +
    '<div class="card-body">' +
      '<select data-model="'+esc(h.name)+'">'+modelOptions(h, models)+'</select>' +
      '<button class="ghost small" data-details="'+esc(h.name)+'">Details</button>' +
    '</div>' +
    '<div class="details" id="det-'+esc(h.name)+'">'+esc(h.path)+'</div>' +
  '</div>';
}
function freeRow(h){
  var icon = '/icons/h/'+encodeURIComponent(h.name)+'.svg?v=2';
  var where = h.path ? h.path : (h.detected ? 'installed' : 'not detected');
  var action = h.supported === false
    ? '<span class="badge no" title="Belum ada adapter untuk agent ini">DETECTED</span>'
    : '<button class="small" data-connect="'+esc(h.name)+'">Connect</button>';
  return '<div class="row" data-title="'+esc(h.title.toLowerCase())+'">' +
    '<img class="hicon" src="'+icon+'" width="30" height="30" alt=""/>' +
    '<div class="grow"><div class="title">'+esc(h.title)+'</div><div class="subline">'+esc(where)+'</div></div>' +
    action +
  '</div>';
}
async function render(){
  var s = await (await fetch('/api/state')).json();
  $('#gw').textContent = s.gatewayUrl;
  $('#dot').className = 'dot ' + (s.running ? 'on' : 'off');
  $('#keypill').textContent = s.keySet ? 'SubQ key: set' : 'SubQ key: not set';
  var wired = s.harnesses.filter(function(h){ return h.wired; });
  var rest = s.harnesses.filter(function(h){ return !h.wired; });
  $('#connected').innerHTML = wired.length ? wired.map(function(h){ return wiredCard(h, s.models); }).join('') : '<p class="note">No harness connected yet.</p>';
  $('#available').innerHTML = rest.length ? rest.map(freeRow).join('') : '<p class="note">'+(s.harnesses.length ? 'Every harness is connected.' : 'No harness found on this machine.')+'</p>';
  $('#available-count').textContent = rest.length;
  var lockSVG = '<svg class="lockicon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';
  var card = function(m){
    var slash = m.id.indexOf('/');
    var prov = slash > 0 ? m.id.slice(0, slash + 1) : '';
    var name = slash > 0 ? m.id.slice(slash + 1) : m.id;
    return '<div class="mcard'+(m.locked?' locked':'')+'" title="'+esc(m.id)+'">' +
      (m.locked ? lockSVG : '') +
      '<span class="mid"><span class="mprov">'+esc(prov)+'</span>'+esc(name)+'</span></div>';
  };
  if (window.__openProvider === undefined) window.__openProvider = 'subq';
  var providerCard = function(o){
    var isOpen = o.id === window.__openProvider;
    return '<div class="card pcard'+(isOpen?' open':'')+'">' +
      '<button class="phead" data-open="'+esc(o.id)+'">' +
        '<img class="hicon brand" src="'+o.icon+'" width="34" height="34" alt=""/>' +
        '<span class="grow"><span class="title">'+esc(o.name)+'</span><span class="subline">'+esc(o.url)+'</span></span>' +
        o.badge + '<span class="chev">'+(isOpen?'▾':'▸')+'</span>' +
      '</button>' +
      (isOpen ? '<div class="pbody">'+o.body+'</div>' : '') +
    '</div>';
  };
  var p = s.provider || {};
  var keys = p.keys || [];
  var keysHtml = keys.length ? keys.map(function(k, i){
    return '<div class="row"><div class="grow"><div class="title">key …'+esc(k.hint)+'</div></div>' +
      '<button class="ghost small" data-key-remove="'+i+'">Remove</button></div>';
  }).join('') : '<p class="note" style="padding:6px 0">No key yet. Add your own SubQ key below.</p>';
  var cards = [providerCard({
    id: 'subq', name: p.name || 'SubQ', url: p.baseURL || '', icon: '/icons/p/subq.svg',
    badge: '<span class="badge ok">BUILT-IN</span>',
    body:
      '<h3>Provider</h3>' +
      '<div class="form">' +
        '<label class="field"><span>Name</span><input id="p-name" value="'+esc(p.name || 'SubQ')+'" autocomplete="off"/></label>' +
        '<label class="field"><span>Base URL</span><input id="p-url" value="'+esc(p.baseURL || '')+'" autocomplete="off"/></label>' +
        '<label class="check"><input type="checkbox" id="p-fetch"'+(p.fetchModels !== false ? ' checked' : '')+'/> Fetch the model list</label>' +
        '<div class="form-actions"><button data-act="save-provider">Save</button><button class="ghost" data-act="refresh">Refresh models</button></div>' +
      '</div>' +
      '<h3>API key</h3>' + keysHtml +
      '<div class="keybar"><input id="keyinput" type="password" placeholder="Add a SubQ API key (sk-...)" autocomplete="off"/><button data-act="key-add">Add key</button></div>' +
      '<h3>Models</h3><div class="mgrid">' + s.models.filter(function(m){ return m.locked; }).map(card).join('') + '</div>'
  })];
  (s.providers || []).forEach(function(pr){
    var mine = s.models.filter(function(m){ return m.id.indexOf(pr.id + '/') === 0; });
    cards.push(providerCard({
      id: pr.id, name: pr.name, url: pr.baseURL, icon: '/icons/p/' + encodeURIComponent(pr.id) + '.svg',
      badge: '<span class="badge ' + (pr.hasKey ? 'ok' : 'no') + '">' + (pr.hasKey ? 'KEY …' + esc(pr.keyHint) : 'NO KEY') + '</span>',
      body:
        '<h3>API key</h3><div class="row"><div class="grow"><div class="title">key …' + esc(pr.keyHint) + '</div></div></div>' +
        '<h3>Models</h3><div class="mgrid">' + (mine.length ? mine.map(card).join('') : '<span class="note">No models yet.</span>') + '</div>'
    }));
  });
  $('#providers').innerHTML = cards.join('');
}
document.addEventListener('change', async function(e){
  var t = e.target;
  try {
    if(t.dataset && t.dataset.toggle !== undefined){
      var name = t.dataset.toggle;
      if(t.checked){ await post('/api/wire', {name:name}); toast('Connected '+name); }
      else { await post('/api/unwire', {name:name}); toast('Disconnected '+name); }
      render();
    }
    if(t.dataset && t.dataset.model !== undefined){
      await post('/api/harness-model', {name:t.dataset.model, model:t.value});
      toast(t.value ? 'Model set: '+t.value : 'Model reset');
    }
  } catch(err){ toast('Error: '+err.message); render(); }
});
document.addEventListener('input', function(e){
  if(e.target.id !== 'filter') return;
  var q = e.target.value.toLowerCase();
  Array.prototype.forEach.call(document.querySelectorAll('#available .row'), function(r){
    r.style.display = (r.dataset.title || '').indexOf(q) >= 0 ? '' : 'none';
  });
});
document.addEventListener('click', async function(e){
  var b = e.target.closest('button');
  if(b && b.dataset.open !== undefined){ window.__openProvider = window.__openProvider === b.dataset.open ? '' : b.dataset.open; render(); return; }
  if(b && b.dataset.connect){ try{ await post('/api/wire', {name:b.dataset.connect}); toast('Connected '+b.dataset.connect); render(); }catch(err){ toast('Error: '+err.message); } return; }
  if(b && b.dataset.details){ var d=$('#det-'+b.dataset.details); if(d) d.classList.toggle('show'); return; }
  if(b && b.dataset.act === 'refresh'){ b.disabled=true; try{ await post('/api/refresh'); toast('SubQ model list refreshed'); render(); }catch(err){ toast('Error: '+err.message); } b.disabled=false; return; }
  if(b && b.dataset.act === 'save-provider'){
    try{
      await post('/api/provider', {name:$('#p-name').value, baseURL:$('#p-url').value, fetchModels:$('#p-fetch').checked});
      toast('Provider saved');
      render();
    }catch(err){ toast('Error: '+err.message); }
    return;
  }
  if(b && b.dataset.act === 'key-add'){
    var kv=$('#keyinput').value.trim();
    if(!kv){ toast('Paste a key first'); return; }
    try{ await post('/api/key-add', {key:kv}); $('#keyinput').value=''; toast('Key added'); render(); }catch(err){ toast('Error: '+err.message); }
    return;
  }
  if(b && b.dataset.keyRemove !== undefined){
    try{ await post('/api/key-remove', {index:Number(b.dataset.keyRemove)}); toast('Key removed'); render(); }catch(err){ toast('Error: '+err.message); }
    return;
  }
  var a = e.target.closest('nav a'); if(a) tab(a.dataset.tab);
});
render();
`;

function dashboard(cfg, env) {
  const gw = gatewayURL(cfg);
  const subq = cfg.upstream?.subq?.baseURL || "https://api.subq.ai/v1";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<link rel="icon" href="/icons/p/app.svg" type="image/svg+xml"/>
<title>SubQ Hub</title><style>${CSS}</style></head>
<body><main>
  <header class="top">
    <img src="/icons/p/app.svg" width="38" height="38" alt=""/>
    <div><h1>Sub<span class="q">Q</span> Hub</h1><div class="tagline">local model gateway · one endpoint for every harness</div></div>
    <div class="pills"><span class="pill"><span id="dot" class="dot on"></span><span id="gw">${gw}</span></span><span class="pill" id="keypill"></span></div>
  </header>

  <nav><a href="#" data-tab="harnesses" class="active">Harnesses</a><a href="#" data-tab="providers">Providers</a></nav>

  <section id="panel-harnesses">
    <h2>Connected</h2>
    <div id="connected"></div>
    <h2>Available <span class="count" id="available-count">0</span></h2>
    <input id="filter" placeholder="Filter harnesses..." autocomplete="off"/>
    <div class="card" id="available"></div>
    <p class="note">Connecting writes the gateway into that harness's own config file. Nothing is changed until you connect it.</p>
  </section>

  <section id="panel-providers" style="display:none">
    <h2>Providers</h2>
    <div id="providers"></div>
    <p class="note">Click a provider to see its models and API key. SubQ models are locked: they always stay in the list.</p>
  </section>
</main><div id="toast" class="toast"></div><script>${APP_JS}</script></body></html>`;
}

// ---------- server ----------

export function createGateway(cfg, env = process.env) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const path = url.pathname;
    const method = req.method || "GET";

    if (method === "GET" && path === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(dashboard(cfg, env));
    }
    if (method === "GET" && path === "/health") return sendJSON(res, 200, { ok: true });

    if (method === "GET" && path.startsWith("/icons/")) {
      const id = decodeURIComponent(url.pathname.slice("/icons/".length)).replace(/\.svg$/, "");
      if (id === "p/subq" || id === "p/app") {
        const own = id === "p/subq" ? nodePath.join(dataDir(env), "icons", "provider-subq.svg") : "";
        const file = id === "p/app" ? appIconPath() : fs.existsSync(own) ? own : nodePath.join(brandDir(), "subq.svg");
        res.writeHead(200, { "Content-Type": iconType(file), "Cache-Control": "public, max-age=3600" });
        return res.end(fs.existsSync(file) ? fs.readFileSync(file) : iconSVG("subq"));
      }
      if (id.startsWith("p/")) {
        const pid = id.slice(2);
        const pname = cfg.providers?.[pid]?.name || pid;
        const brand = brandIcon(pname);
        if (brand) {
          res.writeHead(200, { "Content-Type": iconType(brand), "Cache-Control": "public, max-age=3600" });
          return res.end(fs.readFileSync(brand));
        }
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" });
        return res.end(iconSVG(`provider/${pid}`));
      }
      let name = null;
      if (id.startsWith("h/")) {
        const slugName = id.slice(2);
        const entry = harnessList(cfg, env).find((h) => h.name === slugName);
        const brand = entry && brandIcon(entry.title);
        if (brand) {
          try {
            let bytes = fs.readFileSync(brand);
            // a mark drawn with currentColor would be black on our dark page
            if (nodePath.extname(brand) === ".svg") {
              const text = bytes.toString("utf8");
              if (text.includes("currentColor")) bytes = Buffer.from(text.replace(/currentColor/g, "#e6edf8"));
            }
            res.writeHead(200, { "Content-Type": iconType(brand), "Cache-Control": "no-cache" });
            return res.end(bytes);
          } catch {}
        }
        name = `harness/${slugName}`;
      } else name = allModels(cfg, env).find((m) => iconSlug(m.id) === id)?.id || null;
      if (!name) return sendJSON(res, 404, { error: "no such icon" });
      const cache = id.startsWith("h/") ? "no-cache" : "public, max-age=3600";
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": cache });
      return res.end(iconSVG(name));
    }

    // app API
    if (method === "GET" && path === "/api/state") {
      const key = subqKey(cfg, env);
      let running = false;
      try {
        running = (await fetch(`${gatewayURL(cfg)}/health`, { signal: AbortSignal.timeout(1500) })).ok;
      } catch {
        running = false;
      }
      const s = cfg.upstream?.subq || {};
      return sendJSON(res, 200, {
        gatewayUrl: gatewayURL(cfg),
        running,
        keySet: Boolean(key),
        provider: {
          name: s.name || "SubQ",
          baseURL: s.baseURL || "",
          protocol: s.protocol || "openai-chat",
          fetchModels: s.fetchModels !== false,
          keys: subqKeys(cfg, env).map((k) => ({ hint: k.slice(-4) })),
        },
        providers: Object.entries(cfg.providers || {}).map(([id, p]) => ({
          id,
          name: p.name || id,
          baseURL: p.baseURL || "",
          protocol: p.protocol || "openai-chat",
          hasKey: Boolean(p.apiKey),
          keyHint: p.apiKey ? String(p.apiKey).slice(-4) : "",
        })),
        harnesses: harnessList(cfg, env),
        models: allModels(cfg, env).map((m) => ({ id: m.id, locked: m.locked, icon: iconSlug(m.id) })),
      });
    }
    if (method === "POST" && path.startsWith("/api/")) {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 1 << 20)).toString("utf8") || "{}");
      } catch {
        return sendJSON(res, 400, { error: { message: "bad JSON" } });
      }
      try {
        if (path === "/api/wire" || path === "/api/unwire") {
          const entry = harnessList(cfg, env).find((h) => h.name === body.name);
          if (!entry) return sendJSON(res, 404, { error: { message: `no harness "${body.name}"` } });
          if (path === "/api/wire" && entry.supported === false) {
            return sendJSON(res, 400, { error: { message: `"${entry.title}" terdeteksi, tapi adapter-nya belum ada` } });
          }
          const r = path === "/api/wire" ? wireEntry(entry, cfg, env) : unwireEntry(entry, env);
          return sendJSON(res, 200, { ok: true, ...r });
        }
        if (path === "/api/harness-model") {
          const { setHarnessModel } = await import("./harness.mjs");
          setHarnessModel(cfg, body.name, body.model);
          saveConfig(cfg, env);
          // a connected harness takes the picked model right away
          if (harnessStatus(body.name, cfg, env)?.wired) {
            const r = wireHarness(body.name, cfg, env);
            return sendJSON(res, 200, { ok: true, ...r });
          }
          return sendJSON(res, 200, { ok: true });
        }
        if (path === "/api/refresh") {
          const models = await refreshCatalog(cfg, env);
          return sendJSON(res, 200, { ok: true, models: models.length });
        }
        if (path === "/api/provider") {
          const s = cfg.upstream.subq;
          if (typeof body.name === "string" && body.name.trim()) s.name = body.name.trim();
          if (typeof body.baseURL === "string" && body.baseURL.trim()) s.baseURL = body.baseURL.trim().replace(/\/$/, "");
          if (["openai-chat", "openai-responses", "anthropic", "gemini"].includes(body.protocol)) s.protocol = body.protocol;
          if (typeof body.fetchModels === "boolean") s.fetchModels = body.fetchModels;
          saveConfig(cfg, env);
          return sendJSON(res, 200, { ok: true });
        }
        if (path === "/api/key-add") {
          const key = String(body.key || "").trim();
          if (!key) return sendJSON(res, 400, { error: { message: "empty key" } });
          const s = cfg.upstream.subq;
          s.keys = [...(Array.isArray(s.keys) ? s.keys : []), key];
          saveConfig(cfg, env);
          return sendJSON(res, 200, { ok: true });
        }
        if (path === "/api/key-remove") {
          const s = cfg.upstream.subq;
          const keys = Array.isArray(s.keys) ? s.keys : [];
          const i = Number(body.index);
          if (!Number.isInteger(i) || i < 0 || i >= keys.length) return sendJSON(res, 400, { error: { message: "no such key" } });
          keys.splice(i, 1);
          s.keys = keys;
          saveConfig(cfg, env);
          return sendJSON(res, 200, { ok: true });
        }
      } catch (err) {
        return sendJSON(res, 400, { error: { message: err.message } });
      }
      return sendJSON(res, 404, { error: { message: "no such action" } });
    }

    if (!authorized(req, cfg))
      return oaiError(res, 401, "this gateway has a key: send it as Authorization: Bearer or x-api-key", "authentication_error");

    if (method === "GET" && path === "/v1/models") {
      if ((url.searchParams.get("format") || "") === "antigravity") return sendJSON(res, 200, antigravityList(cfg, env));
      const data = [];
      for (const m of allModels(cfg, env)) {
        const big = m.provider === "subq";
        const context = big ? contextLimit(m.id, env) : undefined;
        const output = big ? SUBQ_ADVERTISED_OUTPUT : undefined;
        for (const effort of effortsOf(m)) {
          const id = effort ? `${m.id}:${effort}` : m.id;
          data.push({
            id,
            object: "model",
            owned_by: m.provider,
            name: id,
            locked: m.locked,
            // harnesses spell the window differently; give them all of them
            context_length: context,
            context_window: context,
            max_context_window: context,
            max_context_tokens: context,
            maxTokens: context,
            max_output_tokens: output,
            maxOutputTokens: output,
            supportsImages: big ? true : undefined,
            supportsThinking: big ? true : undefined,
            icon: `/icons/${iconSlug(m.id)}.svg`,
          });
        }
      }
      return sendJSON(res, 200, { object: "list", data });
    }

    if (method === "POST" && path === "/v1/messages/count_tokens") {
      const bodyBuf = await readBody(req);
      const approx = Math.ceil((bodyBuf.toString("utf8").length || 1) / 4);
      return sendJSON(res, 200, { input_tokens: approx });
    }

    if (method === "POST" && ["/v1/chat/completions", "/v1/completions", "/v1/responses"].includes(path)) {
      let bodyBuf;
      try {
        bodyBuf = await readBody(req);
      } catch (err) {
        return oaiError(res, err.status || 400, err.message);
      }
      return proxy(req, res, cfg, env, bodyBuf, `${path.slice("/v1".length)}${url.search}`);
    }

    if (method === "POST" && path === "/v1/messages") {
      let bodyBuf;
      try {
        bodyBuf = await readBody(req);
      } catch (err) {
        return oaiError(res, err.status || 400, err.message);
      }
      return anthropicProxy(req, res, cfg, env, bodyBuf);
    }

    return oaiError(res, 404, `no route ${method} ${path}`);
  });
}

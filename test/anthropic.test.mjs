import test from "node:test";
import assert from "node:assert/strict";

import { convertRequest, convertResponse, StreamTranslator } from "../src/anthropic.mjs";

test("Anthropic request becomes an OpenAI chat request", () => {
  const payload = convertRequest({
    model: "subq/subq-savant-1.4",
    system: [{ type: "text", text: "You are helpful." }],
    max_tokens: 256,
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "let me check" },
          { type: "tool_use", id: "toolu_1", name: "search", input: { q: "x" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "found" }] },
    ],
    tools: [{ name: "search", description: "search", input_schema: { type: "object", properties: { q: { type: "string" } } } }],
  });
  assert.equal(payload.messages[0].role, "system");
  assert.equal(payload.messages[0].content, "You are helpful.");
  assert.equal(payload.messages[2].tool_calls[0].function.name, "search");
  assert.equal(payload.messages[3].role, "tool");
  assert.equal(payload.messages[3].tool_call_id, "toolu_1");
  assert.equal(payload.tools[0].function.name, "search");
  assert.equal(payload.max_tokens, 256);
});

test("OpenAI reply becomes an Anthropic message", () => {
  const msg = convertResponse(
    {
      id: "chatcmpl-1",
      choices: [
        {
          finish_reason: "tool_calls",
          message: { content: "hello", tool_calls: [{ id: "call_1", function: { name: "search", arguments: '{"q":"x"}' } }] },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
    "subq/subq-savant-1.4",
  );
  assert.equal(msg.type, "message");
  assert.equal(msg.content[0].type, "text");
  assert.equal(msg.content[1].type, "tool_use");
  assert.deepEqual(msg.content[1].input, { q: "x" });
  assert.equal(msg.stop_reason, "tool_use");
  assert.equal(msg.usage.input_tokens, 10);
});

test("stream translation emits Anthropic events in order", () => {
  const tr = new StreamTranslator("m");
  const events = [
    ...tr.push({ choices: [{ delta: { content: "Ha" }, finish_reason: null }] }),
    ...tr.push({ choices: [{ delta: { content: "llo" }, finish_reason: "stop" }] }),
    ...tr.end(),
  ].join("");
  assert.match(events, /event: message_start/);
  assert.match(events, /content_block_start/);
  assert.match(events, /text_delta/);
  assert.match(events, /event: message_delta/);
  assert.match(events, /"stop_reason":"end_turn"/);
  assert.match(events, /event: message_stop/);
  assert.ok(events.indexOf("message_start") < events.indexOf("message_stop"));
});

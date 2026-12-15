// Anthropic Messages <-> OpenAI Chat Completions, so harnesses that speak the
// Anthropic protocol (Claude Code, ZCode's anthropic kind, ...) can use SubQ.

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
  return "";
};

export function convertRequest(body) {
  const messages = [];
  if (body.system) messages.push({ role: "system", content: textOf(body.system) });

  for (const msg of body.messages || []) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    const blocks = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content ?? "") }];

    if (role === "user") {
      for (const b of blocks) {
        if (b?.type === "tool_result") {
          messages.push({
            role: "tool",
            tool_call_id: b.tool_use_id,
            content: textOf(b.content) || "(no output)",
          });
        }
      }
    }

    const parts = [];
    const toolCalls = [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") parts.push({ type: "text", text: b.text || "" });
      else if (b.type === "image" && b.source?.type === "base64") {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
        });
      } else if (b.type === "tool_use" && role === "assistant") {
        toolCalls.push({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        });
      }
    }

    if (parts.length || toolCalls.length) {
      const m = { role };
      if (toolCalls.length) m.tool_calls = toolCalls;
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
      if (text || !toolCalls.length) m.content = text;
      const images = parts.filter((p) => p.type === "image_url");
      if (images.length) {
        m.content = [...(text ? [{ type: "text", text }] : []), ...images];
      }
      messages.push(m);
    }
  }

  const payload = {
    model: body.model,
    messages,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    stop: body.stop_sequences,
    stream: Boolean(body.stream),
  };

  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools
      .filter((t) => t && t.name)
      .map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description || "", parameters: t.input_schema || { type: "object" } },
      }));
  }
  if (body.tool_choice) {
    if (body.tool_choice.type === "auto") payload.tool_choice = "auto";
    else if (body.tool_choice.type === "any") payload.tool_choice = "required";
    else if (body.tool_choice.type === "tool") payload.tool_choice = { type: "function", function: { name: body.tool_choice.name } };
    else if (body.tool_choice.type === "none") payload.tool_choice = "none";
  }

  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  return payload;
}

const STOP_REASON = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", content_filter: "end_turn" };

export function convertResponse(openai, model) {
  const choice = openai.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  const text = typeof msg.content === "string" ? msg.content : "";
  if (text) content.push({ type: "text", text });
  for (const call of msg.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(call.function?.arguments || "{}");
    } catch {
      input = { _raw: call.function?.arguments || "" };
    }
    content.push({ type: "tool_use", id: call.id || `toolu_${Math.random().toString(36).slice(2)}`, name: call.function?.name || "", input });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  return {
    id: openai.id ? `msg_${openai.id}` : `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: model || openai.model || "",
    content,
    stop_reason: STOP_REASON[choice.finish_reason] || "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: openai.usage?.prompt_tokens || 0,
      output_tokens: openai.usage?.completion_tokens || 0,
    },
  };
}

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Turns OpenAI stream chunks into Anthropic stream events. */
export class StreamTranslator {
  constructor(model) {
    this.model = model;
    this.id = `msg_${Date.now().toString(36)}`;
    this.index = 0;
    this.openText = false;
    this.tools = new Map(); // openai tool index -> anthropic block index
    this.finish = null;
    this.usage = { input_tokens: 0, output_tokens: 0 };
    this.started = false;
  }

  start() {
    this.started = true;
    return sse("message_start", {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  push(chunk) {
    const out = [];
    if (!this.started) out.push(this.start());
    if (chunk.usage) {
      this.usage.input_tokens = chunk.usage.prompt_tokens || this.usage.input_tokens;
      this.usage.output_tokens = chunk.usage.completion_tokens || this.usage.output_tokens;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta || {};

    if (typeof delta.content === "string" && delta.content) {
      if (!this.openText) {
        out.push(sse("content_block_start", { type: "content_block_start", index: this.index, content_block: { type: "text", text: "" } }));
        this.openText = true;
      }
      out.push(sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "text_delta", text: delta.content } }));
    }

    for (const call of delta.tool_calls || []) {
      const oi = call.index ?? 0;
      if (!this.tools.has(oi)) {
        if (this.openText) {
          out.push(sse("content_block_stop", { type: "content_block_stop", index: this.index }));
          this.openText = false;
          this.index += 1;
        }
        const blockIndex = this.index;
        this.tools.set(oi, blockIndex);
        out.push(
          sse("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "tool_use", id: call.id || `toolu_${oi}`, name: call.function?.name || "", input: {} },
          }),
        );
        this.index += 1;
      }
      const blockIndex = this.tools.get(oi);
      const args = call.function?.arguments;
      if (args) {
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "input_json_delta", partial_json: args },
          }),
        );
      }
    }

    if (choice.finish_reason) this.finish = choice.finish_reason;
    return out;
  }

  end() {
    const out = [];
    if (!this.started) out.push(this.start());
    if (this.openText) out.push(sse("content_block_stop", { type: "content_block_stop", index: this.index }));
    for (const blockIndex of this.tools.values()) {
      out.push(sse("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    }
    out.push(
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: STOP_REASON[this.finish] || "end_turn", stop_sequence: null },
        usage: { output_tokens: this.usage.output_tokens },
      }),
    );
    out.push(sse("message_stop", { type: "message_stop" }));
    return out;
  }
}

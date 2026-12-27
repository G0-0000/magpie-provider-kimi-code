import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { shapeKimiError, wrapKimiResponse } from "../src/stream-shape.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sseResponse(
  chunks: Array<string | Uint8Array>,
  init: { status?: number; statusText?: string; headers?: Record<string, string> } = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...init.headers },
  });
}

function sseEvent(payload: Record<string, unknown> | string, eventName?: string): string {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  return `${eventName ? `event: ${eventName}\n` : ""}data: ${data}\n\n`;
}

interface ParsedSseEvent {
  event: string;
  data: string;
  json?: Record<string, unknown>;
}

function parseSseEvents(raw: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = "";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trimStart();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join("\n");
    if (!data) continue;
    let json: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      // [DONE] or other non-JSON payload
    }
    events.push({ event, data, ...(json ? { json } : {}) });
  }
  return events;
}

function chatChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return sseEvent({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "kimi-for-coding",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

function byteChunks(text: string, size = 1): Uint8Array[] {
  const bytes = encoder.encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    chunks.push(bytes.slice(offset, offset + size));
  }
  return chunks;
}

describe("stream-shape module boundary", () => {
  it("has no Pi runtime, Pi config, or Pi stream/oauth imports", () => {
    const source = readFileSync(new URL("../src/stream-shape.ts", import.meta.url), "utf8");
    for (const forbidden of [
      "@earendil-works/",
      "./config.ts",
      "./oauth.ts",
      "./oauth-core.ts",
      "./stream.ts",
    ]) {
      assert.equal(source.includes(forbidden), false, `unexpected import of ${forbidden}`);
    }
  });
});

describe("wrapKimiResponse: OpenAI Chat Completions", () => {
  it("suppresses synthetic (Empty response: ...) content while keeping reasoning, finish_reason, usage, and [DONE]", async () => {
    const input = [
      chatChunk({ role: "assistant", content: "" }),
      chatChunk({ reasoning_content: "让我想想 🤔" }),
      chatChunk({ content: "(Empty" }),
      chatChunk({
        content: " response: {'content': [{'type': 'thinking', 'thinking': '让我想想 🤔'}]})",
      }),
      chatChunk({ content: " trailing synthetic bytes" }),
      chatChunk({}, "stop"),
      sseEvent({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model: "kimi-for-coding",
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      }),
      sseEvent("[DONE]"),
    ].join("");

    const output = await wrapKimiResponse(sseResponse([input])).text();
    assert.equal(output.includes("Empty response"), false);
    assert.equal(output.includes("trailing synthetic bytes"), false);

    const events = parseSseEvents(output);
    assert.equal(events.at(-1)?.data, "[DONE]");
    const chunks = events
      .map((event) => event.json)
      .filter((json): json is Record<string, unknown> =>
        Boolean(json && Array.isArray(json.choices)),
      );
    const reasoning = chunks
      .flatMap((json) => json.choices as Array<Record<string, unknown>>)
      .map((choice) => (choice.delta as Record<string, unknown>).reasoning_content)
      .filter(Boolean);
    assert.deepEqual(reasoning, ["让我想想 🤔"]);
    const finish = chunks
      .flatMap((json) => json.choices as Array<Record<string, unknown>>)
      .find((choice) => choice.finish_reason === "stop");
    assert.ok(finish, "finish_reason=stop must survive suppression");
    const usageChunk = chunks.find((json) => json.usage !== undefined);
    assert.deepEqual(usageChunk?.usage, {
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
    });
  });

  it("keeps finish_reason and role when they share a chunk with suppressed content", async () => {
    const input = [
      chatChunk({ role: "assistant", content: "(Empty response: {'content': []})" }),
      chatChunk({ content: "(Empty response: {'content': []})" }, "stop"),
    ].join("");
    // Single-chunk variant: role + full marker + finish_reason together.
    const single = sseEvent({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "kimi-for-coding",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "(Empty response: {'content': []})" },
          finish_reason: "stop",
        },
      ],
    });

    const singleOut = await wrapKimiResponse(sseResponse([single])).text();
    const singleEvents = parseSseEvents(singleOut);
    assert.equal(singleEvents.length, 1);
    const choice = (singleEvents[0]!.json!.choices as Array<Record<string, unknown>>)[0];
    assert.equal(choice?.finish_reason, "stop");
    assert.deepEqual(choice?.delta, { role: "assistant" });

    const twoChunkOut = await wrapKimiResponse(sseResponse([input])).text();
    assert.equal(twoChunkOut.includes("Empty response"), false);
    const twoChunks = parseSseEvents(twoChunkOut);
    assert.equal(twoChunks.length, 2);
    assert.deepEqual((twoChunks[0]!.json!.choices as Array<Record<string, unknown>>)[0]?.delta, {
      role: "assistant",
    });
    assert.equal(
      (twoChunks[1]!.json!.choices as Array<Record<string, unknown>>)[0]?.finish_reason,
      "stop",
    );
  });

  it("releases prefix-looking normal text immediately once it diverges from the marker", async () => {
    const prefixChunk = chatChunk({ content: "(Empty response" });
    let releaseRest!: () => void;
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });

    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(prefixChunk));
        await restGate;
        controller.enqueue(encoder.encode(chatChunk({ content: " is just a phrase" })));
        controller.enqueue(encoder.encode(chatChunk({ content: " 🙂" }, "stop")));
        controller.enqueue(encoder.encode(sseEvent("[DONE]")));
        controller.close();
      },
    });
    const reader = wrapKimiResponse(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    ).body!.getReader();

    // The strict prefix "(Empty response" alone is held...
    const pending = reader.read();
    const race = await Promise.race([
      pending.then(() => "emitted"),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("held"), 10);
      }),
    ]);
    assert.equal(race, "held");

    // ...and the diverging delta flushes both chunks before finish_reason/[DONE].
    releaseRest();
    const first = await pending;
    assert.equal(first.done, false);
    assert.ok(first.value);
    let collected = decoder.decode(first.value, { stream: true });
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    collected += decoder.decode();
    assert.ok(collected.startsWith(prefixChunk));
    const expected =
      prefixChunk +
      chatChunk({ content: " is just a phrase" }) +
      chatChunk({ content: " 🙂" }, "stop") +
      sseEvent("[DONE]");
    assert.equal(collected, expected);
  });

  it("never suppresses reasoning_content or tool_calls containing the marker", async () => {
    const input = [
      chatChunk({ reasoning_content: 'debug: "(Empty response: foo)"' }),
      sseEvent({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "kimi-for-coding",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "echo", arguments: '{"text":"(Empty response:"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({}, "tool_calls"),
      sseEvent("[DONE]"),
    ].join("");

    const output = await wrapKimiResponse(sseResponse([input])).text();
    assert.equal(output, input);
  });
});

describe("wrapKimiResponse: OpenAI Responses", () => {
  it("suppresses the whole output_text part lifecycle and cleans output_item.done + response.completed", async () => {
    const synthetic = "(Empty response: {'content': [{'type': 'thinking'}]})";
    const input = [
      sseEvent(
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        "response.created",
      ),
      sseEvent(
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "rs_1", type: "reasoning", summary: [] },
        },
        "response.output_item.added",
      ),
      sseEvent(
        {
          type: "response.reasoning_text.delta",
          item_id: "rs_1",
          output_index: 0,
          content_index: 0,
          delta: "thinking (Empty response: not text)",
        },
        "response.reasoning_text.delta",
      ),
      sseEvent(
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "rs_1",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "thinking" }],
          },
        },
        "response.output_item.done",
      ),
      sseEvent(
        {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            id: "msg_1",
            type: "message",
            status: "in_progress",
            role: "assistant",
            content: [],
          },
        },
        "response.output_item.added",
      ),
      sseEvent(
        {
          type: "response.content_part.added",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        },
        "response.content_part.added",
      ),
      sseEvent(
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          delta: "(Empty",
        },
        "response.output_text.delta",
      ),
      sseEvent(
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          delta: " response: {'content': [{'type': 'thinking'}]})",
        },
        "response.output_text.delta",
      ),
      sseEvent(
        {
          type: "response.output_text.done",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          text: synthetic,
        },
        "response.output_text.done",
      ),
      sseEvent(
        {
          type: "response.content_part.done",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          part: { type: "output_text", text: synthetic, annotations: [] },
        },
        "response.content_part.done",
      ),
      sseEvent(
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "msg_1",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: synthetic, annotations: [] }],
          },
        },
        "response.output_item.done",
      ),
      sseEvent(
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            output: [
              {
                id: "rs_1",
                type: "reasoning",
                summary: [{ type: "summary_text", text: "thinking" }],
              },
              {
                id: "msg_1",
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: synthetic, annotations: [] }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        },
        "response.completed",
      ),
    ].join("");

    const output = await wrapKimiResponse(sseResponse([input])).text();
    assert.equal(output.includes("output_text.delta"), false);
    assert.equal(output.includes("output_text.done"), false);
    assert.equal(output.includes("content_part.done"), false);
    assert.equal(output.includes(synthetic), false);

    const events = parseSseEvents(output);
    assert.deepEqual(
      events.map((event) => event.event),
      [
        "response.created",
        "response.output_item.added",
        "response.reasoning_text.delta",
        "response.output_item.done",
        "response.output_item.added",
        "response.output_item.done",
        "response.completed",
      ],
    );
    const itemDone = events.find(
      (event) => event.event === "response.output_item.done" && event.data.includes("msg_1"),
    );
    assert.deepEqual((itemDone!.json!.item as Record<string, unknown>).content, []);

    const completed = events.find((event) => event.event === "response.completed")?.json
      ?.response as Record<string, unknown>;
    const outputItems = completed.output as Array<Record<string, unknown>>;
    assert.equal(outputItems.length, 2);
    assert.equal(outputItems[0]?.type, "reasoning");
    assert.deepEqual(outputItems[1]?.content, []);
    assert.deepEqual(completed.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });

  it("keeps prefix-looking normal Responses text byte-for-byte intact", async () => {
    const fullText = "(Empty set is math 🙂";
    const input = [
      sseEvent(
        {
          type: "response.content_part.added",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "" },
        },
        "response.content_part.added",
      ),
      sseEvent(
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "(Empty",
        },
        "response.output_text.delta",
      ),
      sseEvent(
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: " set is math 🙂",
        },
        "response.output_text.delta",
      ),
      sseEvent(
        {
          type: "response.output_text.done",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          text: fullText,
        },
        "response.output_text.done",
      ),
      sseEvent(
        {
          type: "response.content_part.done",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: fullText },
        },
        "response.content_part.done",
      ),
      sseEvent(
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "msg_1",
            type: "message",
            content: [{ type: "output_text", text: fullText }],
          },
        },
        "response.output_item.done",
      ),
      sseEvent(
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              { id: "msg_1", type: "message", content: [{ type: "output_text", text: fullText }] },
            ],
          },
        },
        "response.completed",
      ),
    ].join("");

    const output = await wrapKimiResponse(sseResponse(byteChunks(input, 3))).text();
    assert.equal(output, input);
  });

  it("suppresses an output_text part whose full text only appears in output_text.done", async () => {
    const synthetic = "(Empty response: {'content': []})";
    const input = [
      sseEvent(
        {
          type: "response.content_part.added",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "" },
        },
        "response.content_part.added",
      ),
      sseEvent(
        {
          type: "response.output_text.done",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          text: synthetic,
        },
        "response.output_text.done",
      ),
      sseEvent(
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "msg_1",
            type: "message",
            content: [{ type: "output_text", text: synthetic }],
          },
        },
        "response.output_item.done",
      ),
    ].join("");

    const output = await wrapKimiResponse(sseResponse([input])).text();
    const expected = sseEvent(
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "msg_1", type: "message", content: [] },
      },
      "response.output_item.done",
    );
    assert.equal(output, expected);
  });
});

describe("wrapKimiResponse: Anthropic Messages", () => {
  it("suppresses the synthetic text block while keeping thinking, ping, message_delta, and message_stop", async () => {
    const input = [
      sseEvent(
        {
          type: "message_start",
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [],
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        },
        "message_start",
      ),
      sseEvent(
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        "content_block_start",
      ),
      sseEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "思考 (Empty response: 不是文本)" },
        },
        "content_block_delta",
      ),
      sseEvent({ type: "content_block_stop", index: 0 }, "content_block_stop"),
      ": keep-alive\n\n",
      sseEvent(
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        "content_block_start",
      ),
      sseEvent(
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "(Empty response:" },
        },
        "content_block_delta",
      ),
      sseEvent(
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: " {'content': [{'type': 'thinking'}]})" },
        },
        "content_block_delta",
      ),
      sseEvent({ type: "content_block_stop", index: 1 }, "content_block_stop"),
      sseEvent({ type: "ping" }, "ping"),
      sseEvent(
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 42 },
        },
        "message_delta",
      ),
      sseEvent({ type: "message_stop" }, "message_stop"),
    ].join("");

    const output = await wrapKimiResponse(sseResponse(byteChunks(input, 1))).text();
    assert.equal(output.includes('"index":1'), false);
    assert.equal(output.includes("(Empty response: {"), false);
    assert.equal(output.includes("思考 (Empty response: 不是文本)"), true);

    const events = parseSseEvents(output);
    assert.deepEqual(
      events.map((event) => event.event),
      [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "ping",
        "message_delta",
        "message_stop",
      ],
    );
    assert.deepEqual(events[2]?.json, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "思考 (Empty response: 不是文本)" },
    });
    assert.deepEqual(events[4]?.json, { type: "ping" });
    assert.deepEqual(events[5]?.json, {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 42 },
    });
    assert.deepEqual(events[6]?.json, { type: "message_stop" });
    assert.equal(output.includes(": keep-alive\n\n"), true);
  });

  it("releases prefix-looking normal text blocks with content_block_start intact", async () => {
    const input = [
      sseEvent(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        "content_block_start",
      ),
      sseEvent(
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "(Empty" } },
        "content_block_delta",
      ),
      sseEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: " response is a phrase" },
        },
        "content_block_delta",
      ),
      sseEvent(
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "。" } },
        "content_block_delta",
      ),
      sseEvent({ type: "content_block_stop", index: 0 }, "content_block_stop"),
      sseEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }, "message_delta"),
      sseEvent({ type: "message_stop" }, "message_stop"),
    ].join("");

    const output = await wrapKimiResponse(sseResponse(byteChunks(input, 2))).text();
    assert.equal(output, input);
  });

  it("suppresses a marker delivered directly inside content_block_start", async () => {
    const input = [
      sseEvent(
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "(Empty response: inline)" },
        },
        "content_block_start",
      ),
      sseEvent({ type: "content_block_stop", index: 0 }, "content_block_stop"),
      sseEvent({ type: "message_stop" }, "message_stop"),
    ].join("");
    const output = await wrapKimiResponse(sseResponse([input])).text();
    assert.equal(output, sseEvent({ type: "message_stop" }, "message_stop"));
  });
});

describe("wrapKimiResponse: byte boundaries, framing, headers, and pass-through", () => {
  it("handles split multi-byte UTF-8 inside both normal text and suppressed blocks", async () => {
    const input = [
      sseEvent(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        "content_block_start",
      ),
      sseEvent(
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好🙂" } },
        "content_block_delta",
      ),
      sseEvent({ type: "content_block_stop", index: 0 }, "content_block_stop"),
      sseEvent(
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        "content_block_start",
      ),
      sseEvent(
        {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "text_delta",
            text: "(Empty response: {'content': [{'type': 'thinking', 'thinking': '你好🙂'}]})",
          },
        },
        "content_block_delta",
      ),
      sseEvent({ type: "content_block_stop", index: 1 }, "content_block_stop"),
      sseEvent({ type: "message_stop" }, "message_stop"),
    ].join("");

    const output = await wrapKimiResponse(sseResponse(byteChunks(input, 1))).text();
    assert.equal(output.includes("你好🙂"), true);
    assert.equal(output.includes('"index":1'), false);
    assert.equal(output.includes("Empty response: {"), false);
    assert.equal(output.includes("\uFFFD"), false);
  });

  it("handles split \\r\\n line endings and preserves comments, blank lines, and unmodified events verbatim", async () => {
    const input = [
      ": connected\r\n\r\n",
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","item_id":"m","output_index":0,"content_index":0,"delta":"(Empty"}\r\n\r\n',
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","item_id":"m","output_index":0,"content_index":0,"delta":" response is normal"}\r\n\r\n',
      "data: [DONE]\r\n\r\n",
    ].join("");
    const splitAt = input.indexOf("\r") + 1;
    const output = await wrapKimiResponse(
      sseResponse([input.slice(0, splitAt), input.slice(splitAt)]),
    ).text();
    assert.equal(output, input);
    assert.deepEqual(
      parseSseEvents(output).map((event) => event.event || event.data),
      ["response.output_text.delta", "response.output_text.delta", "[DONE]"],
    );
  });

  it("flushes an unterminated trailing normal event and held prefix at EOF", async () => {
    const input =
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"(Empty"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}';
    const output = await wrapKimiResponse(sseResponse(byteChunks(input, 5))).text();
    assert.equal(output, input);
  });

  it("removes content-length and content-encoding while preserving status, statusText, and other headers", async () => {
    const wrapped = wrapKimiResponse(
      sseResponse([sseEvent("[DONE]")], {
        status: 200,
        statusText: "OK",
        headers: {
          "content-length": "999",
          "content-encoding": "gzip",
          "cache-control": "no-cache",
          "x-request-id": "req-123",
        },
      }),
    );
    assert.equal(wrapped.status, 200);
    assert.equal(wrapped.statusText, "OK");
    assert.equal(wrapped.headers.get("content-length"), null);
    assert.equal(wrapped.headers.get("content-encoding"), null);
    assert.equal(wrapped.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(wrapped.headers.get("cache-control"), "no-cache");
    assert.equal(wrapped.headers.get("x-request-id"), "req-123");
    assert.equal(await wrapped.text(), sseEvent("[DONE]"));
  });

  it("returns non-SSE 2xx JSON and bodyless responses untouched", async () => {
    const json = JSON.stringify({
      choices: [{ message: { role: "assistant", content: "(Empty response: keep me)" } }],
    });
    const jsonResponse = new Response(json, {
      status: 200,
      headers: { "content-type": "application/json", "content-length": String(json.length) },
    });
    const wrappedJson = wrapKimiResponse(jsonResponse);
    assert.equal(wrappedJson, jsonResponse);
    assert.equal(wrappedJson.headers.get("content-length"), String(json.length));
    assert.equal(await wrappedJson.text(), json);

    const empty = new Response(null, { status: 204 });
    assert.equal(wrapKimiResponse(empty), empty);
  });
});

describe("wrapKimiResponse: streaming, backpressure, and cancellation", () => {
  it("streams normal text before the upstream stream ends", async () => {
    let releaseSecond!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(chatChunk({ content: "first" })));
        await gate;
        controller.enqueue(encoder.encode(chatChunk({ content: " second" }, "stop")));
        controller.close();
      },
    });
    const reader = wrapKimiResponse(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    ).body!.getReader();

    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(decoder.decode(first.value), chatChunk({ content: "first" }));

    releaseSecond();
    const second = await reader.read();
    assert.equal(second.done, false);
    assert.equal(decoder.decode(second.value), chatChunk({ content: " second" }, "stop"));
    assert.deepEqual(await reader.read(), { value: undefined, done: true });
  });

  it("applies backpressure instead of eagerly draining the upstream stream", async () => {
    let pulls = 0;
    const total = 100;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > total) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chatChunk({ content: `chunk-${pulls}` })));
      },
    });
    const reader = wrapKimiResponse(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    ).body!.getReader();

    const first = await reader.read();
    assert.equal(first.done, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(pulls < 10, `expected bounded read-ahead, observed ${pulls} pulls of ${total}`);
    await reader.cancel("done testing backpressure");
  });

  it("propagates consumer cancellation to the upstream stream with the same reason", async () => {
    let cancelledWith: unknown;
    let notifyCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      notifyCancelled = resolve;
    });
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            sseEvent(
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              "content_block_start",
            ) +
              sseEvent(
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "hello" },
                },
                "content_block_delta",
              ),
          ),
        );
      },
      cancel(reason) {
        cancelledWith = reason;
        notifyCancelled();
      },
    });
    const response = wrapKimiResponse(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    );
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel("user aborted");
    reader.releaseLock();
    await cancelled;
    assert.equal(cancelledWith, "user aborted");
    assert.equal(response.body!.locked, false);
    assert.equal(upstream.locked, false);
  });

  it("propagates mid-stream upstream errors to the consumer", async () => {
    const boom = new Error("upstream socket reset");
    let step = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step++ === 0) {
          controller.enqueue(encoder.encode(chatChunk({ content: "partial" })));
        } else {
          controller.error(boom);
        }
      },
    });
    const reader = wrapKimiResponse(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    ).body!.getReader();

    await assert.rejects(async () => {
      await reader.read();
      await reader.read();
    }, boom);
  });
});

describe("shapeKimiError + wrapKimiResponse: hard vs transient quota errors", () => {
  const hardQuotaBody = JSON.stringify({
    error: {
      message: "You have exceeded your current quota",
      type: "exceeded_current_quota_error",
      code: "quota_exceeded",
    },
  });
  const transientBody = JSON.stringify({
    error: { message: "Too many requests, slow down", type: "rate_limit_error" },
  });

  it("rewrites hard-quota 429s from numeric status or status line without setting signIn", () => {
    for (const status of [429, "429", "429 Too Many Requests"]) {
      const shaped = shapeKimiError(status, hardQuotaBody);
      assert.match(shaped.message, /hard quota limit/);
      assert.match(shaped.message, /magpie quota/);
      assert.ok(shaped.message.includes(hardQuotaBody));
      assert.equal(shaped.signIn, undefined);
    }
  });

  it("leaves transient 429s, non-429 quota codes, and membership 403s untouched", () => {
    assert.deepEqual(shapeKimiError(429, transientBody), { message: transientBody });
    assert.deepEqual(shapeKimiError(400, hardQuotaBody), { message: hardQuotaBody });
    assert.deepEqual(shapeKimiError("Too Many Requests", hardQuotaBody), {
      message: hardQuotaBody,
    });
    const membership = JSON.stringify({
      error: { message: "Current subscription does not have access to K3" },
    });
    assert.deepEqual(shapeKimiError(403, membership), { message: membership });
  });

  it("marks 401s as signIn expired without altering the vendor body", () => {
    const body = '{"error":{"type":"invalid_authentication_error","message":"invalid key"}}';
    assert.deepEqual(shapeKimiError(401, body), { message: body, signIn: "expired" });
  });

  it("rewrites 403 usage-limit errors as hard quota and keeps overflow 401s out of signIn expired", () => {
    const usageLimit = JSON.stringify({
      error: { message: "You've reached your weekly usage limit" },
    });
    const quota = shapeKimiError(403, usageLimit);
    assert.match(quota.message, /hard quota limit/);
    assert.equal(quota.signIn, undefined);

    const overflow = JSON.stringify({
      error: { message: "k3-256k supports only 256K context" },
    });
    const shaped = shapeKimiError(401, overflow);
    assert.match(shaped.message, /not an authentication failure/);
    assert.equal(shaped.signIn, undefined);
  });

  it("rewrites JSON hard-quota 429 response bodies while preserving status and vendor error fields", async () => {
    const wrapped = wrapKimiResponse(
      new Response(hardQuotaBody, {
        status: 429,
        statusText: "Too Many Requests",
        headers: {
          "content-type": "application/json",
          "content-length": String(hardQuotaBody.length),
          "content-encoding": "gzip",
        },
      }),
    );
    assert.equal(wrapped.status, 429);
    assert.equal(wrapped.statusText, "Too Many Requests");
    assert.equal(wrapped.headers.get("content-type"), "application/json");
    assert.equal(wrapped.headers.get("content-length"), null);
    assert.equal(wrapped.headers.get("content-encoding"), null);

    const parsed = JSON.parse(await wrapped.text()) as { error: Record<string, unknown> };
    assert.equal(parsed.error.type, "exceeded_current_quota_error");
    assert.equal(parsed.error.code, "quota_exceeded");
    assert.match(String(parsed.error.message), /hard quota limit/);
    assert.ok(String(parsed.error.message).includes("You have exceeded your current quota"));
  });

  it("rewrites plain-text hard-quota 429 bodies and keeps transient 429 / 401 bodies byte-for-byte", async () => {
    const plain = wrapKimiResponse(
      new Response("exceeded_current_quota_error: quota exhausted", {
        status: 429,
        headers: { "content-type": "text/plain" },
      }),
    );
    assert.equal(plain.status, 429);
    const plainText = await plain.text();
    assert.match(plainText, /hard quota limit/);
    assert.ok(plainText.includes("exceeded_current_quota_error: quota exhausted"));

    const transient = wrapKimiResponse(
      new Response(transientBody, {
        status: 429,
        headers: {
          "content-type": "application/json",
          "content-length": String(transientBody.length),
        },
      }),
    );
    assert.equal(transient.status, 429);
    assert.equal(await transient.text(), transientBody);

    const unauthorized = wrapKimiResponse(
      new Response("unauthorized", { status: 401, headers: { "content-type": "text/plain" } }),
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(await unauthorized.text(), "unauthorized");
  });
});

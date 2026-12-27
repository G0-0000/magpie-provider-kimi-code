// Pi-runtime-independent response stream shaping for Magpie's loader.fetch.
//
// Suppresses Kimi's synthetic "(Empty response: ...)" text blocks at the SSE
// byte-stream level across OpenAI Chat Completions, OpenAI Responses, and
// Anthropic Messages shapes, and rewrites non-2xx hard-quota error bodies via
// improveKimiErrorMessage without changing status or dropping vendor fields.
// Token refresh and 401 recovery belong to the entry slice, not this module.

import { improveKimiErrorMessage, isKimiAuthErrorMessage } from "./errors.ts";

const EMPTY_RESPONSE_PREFIX = "(Empty response:";
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export interface KimiShapedError {
  message: string;
  /** Present only when the HTTP status itself requires re-authentication. */
  signIn?: "expired";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Shape a non-2xx upstream failure into `{ message, signIn? }`.
 *
 * `status` must be the numeric HTTP status (`response.status`) or a status
 * line that includes the numeric code (e.g. `"429 Too Many Requests"`), so
 * `isKimiQuotaExhaustedMessage` can see the 429 marker even when the vendor
 * JSON body omits it. Transient 429s and unrelated errors return the vendor
 * body unchanged; hard-quota 429s return the actionable rewrite (which embeds
 * the original status + body under `Original error:`).
 */
export function shapeKimiError(
  status: number | string | undefined,
  body: unknown,
): KimiShapedError {
  const rawBody =
    typeof body === "string"
      ? body
      : body === undefined || body === null
        ? ""
        : safeStringify(body);
  const statusLine =
    typeof status === "number"
      ? Number.isFinite(status)
        ? String(status)
        : ""
      : typeof status === "string"
        ? status.trim()
        : "";
  const combined = statusLine ? `${statusLine} ${rawBody}` : rawBody;
  const improved = improveKimiErrorMessage(combined);
  const unauthorized =
    (status === 401 || /^401(?:\s|$)/.test(statusLine)) && isKimiAuthErrorMessage(combined);
  return {
    message: improved === combined ? rawBody : improved,
    ...(unauthorized ? { signIn: "expired" as const } : {}),
  };
}

// =============================================================================
// SSE empty-response filter
// =============================================================================

type PrefixDecision = "hold" | "suppress" | "release";

// A text block is held only while its accumulated text is a strict prefix of
// "(Empty response:". As soon as it diverges, all held events are flushed and
// the block streams untouched; once the full marker matches, the whole text
// block is suppressed.
function classifyPrefix(
  accumulated: string,
  delta: string,
): { text: string; decision: PrefixDecision } {
  const text = accumulated + delta;
  if (text.startsWith(EMPTY_RESPONSE_PREFIX)) return { text, decision: "suppress" };
  if (EMPTY_RESPONSE_PREFIX.startsWith(text)) return { text, decision: "hold" };
  return { text, decision: "release" };
}

function startsWithMarker(text: unknown): boolean {
  return typeof text === "string" && text.startsWith(EMPTY_RESPONSE_PREFIX);
}

function serializeEvent(type: string, id: string, json: Record<string, unknown>): string {
  let out = "";
  if (type) out += `event: ${type}\n`;
  if (id) out += `id: ${id}\n`;
  return `${out}data: ${JSON.stringify(json)}\n\n`;
}

interface CandidateState {
  mode: "idle" | "buffering" | "suppressed" | "released";
  text: string;
  buffered: string[];
}

function drainBuffered(states: Iterable<CandidateState>): string[] {
  const out: string[] = [];
  for (const state of states) {
    if (state.mode === "buffering") {
      out.push(...state.buffered);
      state.buffered = [];
      state.mode = "released";
    }
  }
  return out;
}

function stripDeltaContent(choice: Record<string, unknown>): Record<string, unknown> {
  const delta = isObject(choice.delta) ? { ...choice.delta } : {};
  delete delta.content;
  return { ...choice, delta };
}

class ChatCompletionsFilter {
  private readonly choices = new Map<number, CandidateState>();

  process(json: Record<string, unknown>, raw: string, type: string, id: string): string[] {
    if (!Array.isArray(json.choices)) return [raw];

    const flushed: string[] = [];
    const strippedByIndex = new Map<number, Record<string, unknown>>();
    // "raw": emit this event as-is; "stripped": emit with suppressed content
    // removed (keeping finish_reason / role); "none": already buffered or dropped.
    let emitCurrent: "raw" | "stripped" | "none" = "raw";

    for (const choice of json.choices) {
      if (!isObject(choice)) continue;
      const index = typeof choice.index === "number" ? choice.index : 0;
      let state = this.choices.get(index);
      if (!state) {
        state = { mode: "idle", text: "", buffered: [] };
        this.choices.set(index, state);
      }
      const delta = isObject(choice.delta) ? choice.delta : undefined;
      const content = delta && typeof delta.content === "string" ? delta.content : undefined;
      const hasFinish = choice.finish_reason !== undefined && choice.finish_reason !== null;

      if (state.mode === "released") continue;
      if (state.mode === "suppressed") {
        if (content) {
          const stripped = stripDeltaContent(choice);
          if (hasFinish || Object.keys(stripped.delta as Record<string, unknown>).length > 0) {
            strippedByIndex.set(index, stripped);
            emitCurrent = "stripped";
          } else {
            emitCurrent = "none";
          }
        }
        continue;
      }

      if (content === undefined || content === "") {
        if (state.mode === "buffering") {
          if (hasFinish) {
            flushed.push(...state.buffered, raw);
            state.buffered = [];
            state.mode = "released";
            emitCurrent = "none";
          } else {
            state.buffered.push(raw);
            emitCurrent = "none";
          }
        }
        continue;
      }

      const { text, decision } = classifyPrefix(state.text, content);
      state.text = text;
      if (decision === "suppress") {
        state.mode = "suppressed";
        state.buffered = [];
        const stripped = stripDeltaContent(choice);
        if (hasFinish || Object.keys(stripped.delta as Record<string, unknown>).length > 0) {
          strippedByIndex.set(index, stripped);
          emitCurrent = "stripped";
        } else {
          emitCurrent = "none";
        }
      } else if (decision === "hold") {
        state.mode = "buffering";
        state.buffered.push(raw);
        emitCurrent = "none";
        if (hasFinish) {
          flushed.push(...state.buffered);
          state.buffered = [];
          state.mode = "released";
        }
      } else {
        flushed.push(...state.buffered);
        state.buffered = [];
        state.mode = "released";
      }
    }

    if (emitCurrent === "none") return flushed;
    if (strippedByIndex.size === 0) return [...flushed, raw];
    const choices = json.choices.map((choice) => {
      if (!isObject(choice)) return choice;
      const index = typeof choice.index === "number" ? choice.index : 0;
      return strippedByIndex.get(index) ?? choice;
    });
    return [...flushed, serializeEvent(type, id, { ...json, choices })];
  }

  flush(): string[] {
    return drainBuffered(this.choices.values());
  }
}

const ANTHROPIC_EVENT_TYPES = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
]);

class AnthropicFilter {
  private readonly blocks = new Map<number, CandidateState>();

  process(json: Record<string, unknown>, raw: string): string[] {
    const index = typeof json.index === "number" ? json.index : 0;

    if (json.type === "content_block_start") {
      const block = isObject(json.content_block) ? json.content_block : undefined;
      if (!block || block.type !== "text") return [raw];
      const initial = typeof block.text === "string" ? block.text : "";
      if (initial.startsWith(EMPTY_RESPONSE_PREFIX)) {
        this.blocks.set(index, { mode: "suppressed", text: initial, buffered: [] });
        return [];
      }
      if (initial === "" || EMPTY_RESPONSE_PREFIX.startsWith(initial)) {
        this.blocks.set(index, { mode: "buffering", text: initial, buffered: [raw] });
        return [];
      }
      this.blocks.set(index, { mode: "released", text: initial, buffered: [] });
      return [raw];
    }

    if (json.type === "content_block_delta") {
      const state = this.blocks.get(index);
      if (!state || state.mode === "released") return [raw];
      if (state.mode === "suppressed") return [];
      const delta = isObject(json.delta) ? json.delta : undefined;
      if (!delta || delta.type !== "text_delta" || typeof delta.text !== "string") {
        state.mode = "released";
        const out = [...state.buffered, raw];
        state.buffered = [];
        return out;
      }
      const { text, decision } = classifyPrefix(state.text, delta.text);
      state.text = text;
      if (decision === "suppress") {
        state.mode = "suppressed";
        state.buffered = [];
        return [];
      }
      if (decision === "hold") {
        state.buffered.push(raw);
        return [];
      }
      state.mode = "released";
      const out = [...state.buffered, raw];
      state.buffered = [];
      return out;
    }

    if (json.type === "content_block_stop") {
      const state = this.blocks.get(index);
      if (!state) return [raw];
      this.blocks.delete(index);
      if (state.mode === "suppressed") return [];
      return [...state.buffered, raw];
    }

    return [raw];
  }

  flush(): string[] {
    return drainBuffered(this.blocks.values());
  }
}

function isOutputTextPart(
  value: unknown,
): value is Record<string, unknown> & { type: "output_text" } {
  return isObject(value) && value.type === "output_text";
}

function responsesPartKey(source: Record<string, unknown>, fallbackIndex = 0): string {
  const contentIndex =
    typeof source.content_index === "number" ? source.content_index : fallbackIndex;
  if (typeof source.output_index === "number") return `o:${source.output_index}:${contentIndex}`;
  return `i:${String(source.item_id ?? "")}:${contentIndex}`;
}

function itemPartKey(
  item: Record<string, unknown>,
  outputIndex: number | undefined,
  contentIndex: number,
): string {
  if (outputIndex !== undefined) return `o:${outputIndex}:${contentIndex}`;
  return `i:${String(item.id ?? "")}:${contentIndex}`;
}

class ResponsesFilter {
  private readonly parts = new Map<string, CandidateState>();

  process(json: Record<string, unknown>, raw: string, type: string, id: string): string[] {
    switch (json.type) {
      case "response.content_part.added": {
        if (!isOutputTextPart(json.part)) return [raw];
        const initial = typeof json.part.text === "string" ? json.part.text : "";
        return this.startPart(responsesPartKey(json), initial, raw);
      }
      case "response.output_text.delta": {
        const key = responsesPartKey(json);
        let state = this.parts.get(key);
        if (!state) {
          state = { mode: "buffering", text: "", buffered: [] };
          this.parts.set(key, state);
        }
        return this.pushDelta(state, typeof json.delta === "string" ? json.delta : "", raw);
      }
      case "response.output_text.done": {
        const full = typeof json.text === "string" ? json.text : "";
        return this.finishPart(responsesPartKey(json), full, raw);
      }
      case "response.content_part.done": {
        const full =
          isOutputTextPart(json.part) && typeof json.part.text === "string" ? json.part.text : "";
        return this.finishPart(responsesPartKey(json), full, raw);
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        if (!isObject(json.item) || !Array.isArray(json.item.content)) return [raw];
        const outputIndex = typeof json.output_index === "number" ? json.output_index : undefined;
        const flushed: string[] = [];
        const content = this.filterContent(json.item, json.item.content, outputIndex, flushed);
        if (content === json.item.content) return [...flushed, raw];
        return [...flushed, serializeEvent(type, id, { ...json, item: { ...json.item, content } })];
      }
      case "response.completed":
      case "response.incomplete": {
        if (!isObject(json.response) || !Array.isArray(json.response.output)) return [raw];
        const flushed: string[] = [];
        let changed = false;
        const output = json.response.output.map((item, outputIndex) => {
          if (!isObject(item) || !Array.isArray(item.content)) return item;
          const content = this.filterContent(item, item.content, outputIndex, flushed);
          if (content === item.content) return item;
          changed = true;
          return { ...item, content };
        });
        if (!changed) return [raw];
        return [
          ...flushed,
          serializeEvent(type, id, { ...json, response: { ...json.response, output } }),
        ];
      }
      default:
        return [raw];
    }
  }

  private startPart(key: string, initial: string, raw: string): string[] {
    if (initial.startsWith(EMPTY_RESPONSE_PREFIX)) {
      this.parts.set(key, { mode: "suppressed", text: initial, buffered: [] });
      return [];
    }
    if (initial === "" || EMPTY_RESPONSE_PREFIX.startsWith(initial)) {
      this.parts.set(key, { mode: "buffering", text: initial, buffered: [raw] });
      return [];
    }
    this.parts.set(key, { mode: "released", text: initial, buffered: [] });
    return [raw];
  }

  private pushDelta(state: CandidateState, delta: string, raw: string): string[] {
    if (state.mode === "released") return [raw];
    if (state.mode === "suppressed") return [];
    const { text, decision } = classifyPrefix(state.text, delta);
    state.text = text;
    if (decision === "suppress") {
      state.mode = "suppressed";
      state.buffered = [];
      return [];
    }
    if (decision === "hold") {
      state.buffered.push(raw);
      return [];
    }
    state.mode = "released";
    const out = [...state.buffered, raw];
    state.buffered = [];
    return out;
  }

  private finishPart(key: string, fullText: string, raw: string): string[] {
    const state = this.parts.get(key);
    if (!state) return [raw];
    if (state.mode === "suppressed") return [];
    if (state.mode === "buffering") {
      const candidate = fullText || state.text;
      if (candidate.startsWith(EMPTY_RESPONSE_PREFIX)) {
        state.mode = "suppressed";
        state.buffered = [];
        return [];
      }
      state.mode = "released";
    }
    const out = [...state.buffered, raw];
    state.buffered = [];
    return out;
  }

  private filterContent(
    item: Record<string, unknown>,
    content: unknown[],
    outputIndex: number | undefined,
    flushed: string[],
  ): unknown[] {
    let changed = false;
    const kept: unknown[] = [];
    content.forEach((part, contentIndex) => {
      const key = itemPartKey(item, outputIndex, contentIndex);
      const state = this.parts.get(key);
      const markerInPart = isOutputTextPart(part) && startsWithMarker(part.text);
      if (state?.mode === "buffering") {
        if (markerInPart) {
          state.mode = "suppressed";
          state.buffered = [];
        } else {
          flushed.push(...state.buffered);
          state.buffered = [];
          state.mode = "released";
        }
      }
      if (state?.mode === "suppressed" || markerInPart) {
        changed = true;
        return;
      }
      kept.push(part);
    });
    return changed ? kept : content;
  }

  flush(): string[] {
    return drainBuffered(this.parts.values());
  }
}

class SseEmptyResponseFilter {
  private readonly chat = new ChatCompletionsFilter();
  private readonly anthropic = new AnthropicFilter();
  private readonly responses = new ResponsesFilter();

  filter(data: string, type: string, id: string, raw: string): string[] {
    if (data === "[DONE]") return [raw];
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return [raw];
    }
    if (!isObject(parsed)) return [raw];

    const payloadType = typeof parsed.type === "string" ? parsed.type : "";
    if (type.startsWith("response.") || payloadType.startsWith("response.")) {
      return this.responses.process(parsed, raw, type, id);
    }
    if (ANTHROPIC_EVENT_TYPES.has(payloadType)) {
      return this.anthropic.process(parsed, raw);
    }
    if (Array.isArray(parsed.choices)) {
      return this.chat.process(parsed, raw, type, id);
    }
    return [raw];
  }

  flush(): string[] {
    return [...this.chat.flush(), ...this.anthropic.flush(), ...this.responses.flush()];
  }
}

// =============================================================================
// Byte-stream plumbing (Fetch ReadableStream <-> SSE events)
// =============================================================================

interface ByteProcessor {
  push(chunk: Uint8Array): Uint8Array[];
  finish(): Uint8Array[];
}

/**
 * Pull-based wrapper over `source`: reads upstream only when downstream pulls
 * and no processed chunks are queued, forwards `cancel(reason)` verbatim to
 * the upstream reader, and always releases the upstream lock.
 */
function createFilteredByteStream(
  source: ReadableStream<Uint8Array>,
  processor: ByteProcessor,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let queued: Uint8Array[] = [];
  let sourceDone = false;
  let cancelled = false;

  const release = (): void => {
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (queued.length === 0 && !sourceDone) {
          const { value, done } = await reader.read();
          if (cancelled) return;
          if (done) {
            sourceDone = true;
            release();
            queued = processor.finish();
            break;
          }
          if (value && value.byteLength > 0) {
            queued = processor.push(value);
          }
        }
        if (cancelled) return;
        const next = queued.shift();
        if (next) {
          controller.enqueue(next);
        } else if (sourceDone) {
          controller.close();
        }
      } catch (error) {
        if (cancelled) return;
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      queued = [];
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

function createSseFilterProcessor(): ByteProcessor {
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();
  const filter = new SseEmptyResponseFilter();
  let lineBuffer = "";
  let eventRawParts: string[] = [];
  let dataParts: string[] = [];
  let hasData = false;
  let eventType = "";
  let eventId = "";

  const dispatch = (out: string[]): void => {
    const raw = eventRawParts.join("");
    const data = dataParts.join("\n");
    const type = eventType;
    const id = eventId;
    const hasEventData = hasData;
    eventRawParts = [];
    dataParts = [];
    hasData = false;
    eventType = "";
    eventId = "";
    if (!hasEventData) {
      out.push(raw);
      return;
    }
    for (const chunk of filter.filter(data, type, id, raw)) {
      if (chunk) out.push(chunk);
    }
  };

  const consumeLine = (line: string, raw: string, out: string[]): void => {
    if (line === "") {
      if (eventRawParts.length === 0) {
        out.push(raw);
        return;
      }
      eventRawParts.push(raw);
      dispatch(out);
      return;
    }
    eventRawParts.push(raw);
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      hasData = true;
      dataParts.push(value);
    } else if (field === "event") {
      eventType = value;
    } else if (field === "id") {
      eventId = value;
    }
  };

  const pushText = (text: string, end: boolean): Uint8Array[] => {
    // Prior buffer holds at most one unterminated line plus a possible trailing \r.
    const scanFrom = Math.max(0, lineBuffer.length - 1);
    lineBuffer += text;
    const out: string[] = [];
    let start = 0;
    let i = scanFrom;
    while (i < lineBuffer.length) {
      const ch = lineBuffer[i];
      if (ch !== "\n" && ch !== "\r") {
        i++;
        continue;
      }
      // A trailing \r may be the first half of a split \r\n across chunks.
      if (ch === "\r" && i + 1 === lineBuffer.length && !end) break;
      const eol = ch === "\r" && lineBuffer[i + 1] === "\n" ? "\r\n" : ch;
      const line = lineBuffer.slice(start, i);
      start = i + eol.length;
      i = start;
      consumeLine(line, line + eol, out);
    }
    lineBuffer = lineBuffer.slice(start);

    if (end) {
      if (lineBuffer) {
        consumeLine(lineBuffer, lineBuffer, out);
        lineBuffer = "";
      }
      if (eventRawParts.length > 0) dispatch(out);
      out.push(...filter.flush());
    }
    return out.map((item) => encoder.encode(item));
  };

  return {
    push(chunk) {
      return pushText(decoder.decode(chunk, { stream: true }), false);
    },
    finish() {
      return pushText(decoder.decode(), true);
    },
  };
}

function createErrorShapingProcessor(status: number, contentType: string): ByteProcessor {
  let chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;
  const encoder = new TextEncoder();

  return {
    push(chunk) {
      if (overflowed) return [chunk];
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_ERROR_BODY_BYTES) {
        overflowed = true;
        const out = [...chunks, chunk];
        chunks = [];
        return out;
      }
      chunks.push(chunk);
      return [];
    },
    finish() {
      if (overflowed || chunks.length === 0) return [];
      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder("utf-8").decode(bytes);
      const shaped = shapeKimiError(status, text);
      if (shaped.message === text) return [bytes];

      const lowerType = contentType.toLowerCase();
      if (lowerType.includes("json")) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (isObject(parsed)) {
            if (isObject(parsed.error) && typeof parsed.error.message === "string") {
              return [
                encoder.encode(
                  JSON.stringify({
                    ...parsed,
                    error: { ...parsed.error, message: shaped.message },
                  }),
                ),
              ];
            }
            if (typeof parsed.message === "string") {
              return [encoder.encode(JSON.stringify({ ...parsed, message: shaped.message }))];
            }
          }
        } catch {
          // Not valid JSON despite the header: leave the vendor bytes untouched.
        }
        return [bytes];
      }

      if (lowerType === "" || lowerType.startsWith("text/plain")) {
        return [encoder.encode(shaped.message)];
      }
      return [bytes];
    },
  };
}

function rebuildResponse(response: Response, body: ReadableStream<Uint8Array>): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Wrap a native fetch Response for Magpie's `loader.fetch`.
 *
 * - 2xx SSE bodies (`text/event-stream`, or untyped streams) are filtered to
 *   drop Kimi's synthetic `(Empty response: ...)` text blocks while preserving
 *   content types, unrelated events, streaming, backpressure, and cancellation.
 * - Non-2xx bodies have hard-quota 429 messages rewritten via
 *   `improveKimiErrorMessage` while preserving HTTP status and vendor error
 *   fields; other error bodies pass through byte-for-byte.
 * - Non-SSE 2xx responses (and bodyless responses) are returned as-is.
 *
 * Whenever the body stream is replaced, `content-length` and `content-encoding`
 * are deleted as Magpie requires. Token refresh is intentionally not performed.
 */
export function wrapKimiResponse(response: Response): Response {
  const body = response.body;
  if (!body) return response;

  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    return rebuildResponse(
      response,
      createFilteredByteStream(body, createErrorShapingProcessor(response.status, contentType)),
    );
  }
  if (contentType !== "" && !contentType.toLowerCase().includes("text/event-stream")) {
    return response;
  }
  return rebuildResponse(response, createFilteredByteStream(body, createSseFilterProcessor()));
}

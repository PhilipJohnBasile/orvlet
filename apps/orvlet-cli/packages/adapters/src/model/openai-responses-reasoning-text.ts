// Raw reasoning text in OpenAI Responses streams (LM Studio, gpt-oss style servers).
//
// Root cause: OpenAI itself streams reasoning only as summaries
// (`response.reasoning_summary_part.added` / `response.reasoning_summary_text.delta`). Servers that
// expose the model's full chain of thought, such as LM Studio, instead stream
// `response.reasoning_text.delta` events for a `reasoning` output item (content parts of type
// `reasoning_text`, an empty `summary`). The AI SDK Responses adapter (@ai-sdk/openai 3.x) parses
// those events through its unknown-chunk fallback and drops them, so the reasoning part it opens on
// `response.output_item.added` stays empty and no reasoning reaches the transcript. Chat Completions
// (`reasoning_content`) was unaffected.
//
// Repair: before the SDK parses the stream, rewrite each `response.reasoning_text.delta` into the
// summary-delta event the SDK already maps to `reasoning-delta`, with `summary_index` =
// `content_index` (a synthetic `response.reasoning_summary_part.added` opens an index above 0).
//
// The `response.output_item.added` of a reasoning item is held back until the item shows which shape
// it uses (a `reasoning_text` content part or delta means raw; anything else, such as a summary
// event or `output_item.done`, means native):
// - raw text: the item and every later event of it get the id `orvlet_raw_<id>`
//   (RAW_RESPONSES_REASONING_ITEM_PREFIX), so the transcript classes it as full reasoning, not as an
//   OpenAI "Reasoning summary" (specs/transcript-views.md);
// - summary (OpenAI): everything passes through byte for byte.
// If summary events follow raw text for the same item, the summary events are dropped and no further
// raw text is translated, so the two sources are never merged or duplicated. Raw deltas that arrive
// after the item's `output_item.done` are dropped (the SDK has already closed the item).

import { RAW_RESPONSES_REASONING_ITEM_PREFIX } from "@orvlet/shared";

type ProviderFetch = typeof globalThis.fetch;

const REASONING_TEXT_DELTA = "response.reasoning_text.delta";
const SUMMARY_PART_ADDED = "response.reasoning_summary_part.added";
const SUMMARY_TEXT_DELTA = "response.reasoning_summary_text.delta";
const SUMMARY_EVENT_PREFIX = "response.reasoning_summary_";
const OUTPUT_ITEM_ADDED = "response.output_item.added";
const OUTPUT_ITEM_DONE = "response.output_item.done";
const CONTENT_PART_ADDED = "response.content_part.added";

/** Fetch wrapper that applies {@link createResponsesReasoningTextTransform} to event streams. */
export function createOpenAIResponsesReasoningTextFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!response.ok || !response.body || !isEventStream(response)) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(response.body.pipeThrough(createResponsesReasoningTextTransform()), {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

/** The id a raw-reasoning item is given (see the header comment). */
export function rawReasoningItemId(itemId: string): string {
  return itemId.startsWith(RAW_RESPONSES_REASONING_ITEM_PREFIX)
    ? itemId
    : `${RAW_RESPONSES_REASONING_ITEM_PREFIX}${itemId}`;
}

interface ReasoningItemState {
  mode: "pending" | "raw" | "native" | "raw-then-summary";
  /** The held `output_item.added` block while the mode is pending. */
  heldAdded?: string;
  /** Summary indices already opened for translated reasoning text. */
  openedParts: Set<number>;
  done: boolean;
}

type Items = Map<string, ReasoningItemState>;

/** Byte-level SSE transform translating raw reasoning text into reasoning summary events. */
export function createResponsesReasoningTextTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const items: Items = new Map();
  let buffer = "";
  let scanFrom = 0;
  let pendingCarriageReturn = false;

  const emit = (controller: TransformStreamDefaultController<Uint8Array>, blocks: string[]) => {
    for (const block of blocks) controller.enqueue(encoder.encode(`${block}\n\n`));
  };

  const append = (text: string) => {
    // Normalise only the new text; a trailing "\r" may be the first half of a CRLF in the next chunk.
    let next = pendingCarriageReturn ? `\r${text}` : text;
    pendingCarriageReturn = next.endsWith("\r");
    if (pendingCarriageReturn) next = next.slice(0, -1);
    buffer += next.replace(/\r\n?/g, "\n");
  };

  const drain = (controller: TransformStreamDefaultController<Uint8Array>) => {
    let boundary = buffer.indexOf("\n\n", scanFrom);
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      emit(controller, translateEventBlock(block, items));
      boundary = buffer.indexOf("\n\n");
    }
    // A boundary may straddle the next chunk by one character.
    scanFrom = Math.max(0, buffer.length - 1);
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      append(decoder.decode(chunk, { stream: true }));
      drain(controller);
    },
    flush(controller) {
      append(decoder.decode());
      if (pendingCarriageReturn) buffer += "\n";
      drain(controller);
      const tail = buffer.length > 0 ? translateEventBlock(buffer, items) : [];
      // Items still pending at the end are released unchanged.
      const held = [...items.values()].flatMap((state) => (state.heldAdded ? [state.heldAdded] : []));
      emit(controller, held);
      for (const block of tail) controller.enqueue(encoder.encode(block));
    },
  });
}

/** Translates one SSE event block (without its terminating blank line) into zero or more blocks. */
function translateEventBlock(block: string, items: Items): string[] {
  if (!block.includes("reasoning") && !mentionsTrackedItem(block, items)) return [block];
  const lines = block.split("\n");
  const dataLines = lines.filter((line) => line.startsWith("data:"));
  if (dataLines.length === 0) return [block];
  const event = parseJsonRecord(
    dataLines.map((line) => line.slice(line.startsWith("data: ") ? 6 : 5)).join("\n"),
  );
  if (!event || typeof event.type !== "string") return [block];
  const otherLines = lines.filter((line) => !line.startsWith("data:") && !line.startsWith("event:"));

  if (event.type === OUTPUT_ITEM_ADDED) {
    const item = asRecord(event.item);
    if (item?.type === "reasoning" && typeof item.id === "string" && !items.has(item.id)) {
      items.set(item.id, { mode: "pending", heldAdded: block, openedParts: new Set([0]), done: false });
      return [];
    }
    return [block];
  }

  const item = asRecord(event.item);
  const itemId =
    typeof event.item_id === "string" ? event.item_id : typeof item?.id === "string" ? item.id : undefined;
  const state = itemId === undefined ? undefined : items.get(itemId);
  if (!state || itemId === undefined) return [block];

  const released = releaseHeld(state, !state.done && isRawReasoningEvent(event) ? "raw" : "native");
  const rename = (record: Record<string, unknown>) => withRawItemId(record, otherLines);

  if (event.type === OUTPUT_ITEM_DONE) {
    state.done = true;
    return [...released, state.mode === "native" ? block : rename(event)];
  }

  if (event.type.startsWith(SUMMARY_EVENT_PREFIX)) {
    if (state.mode === "raw" || state.mode === "raw-then-summary") {
      // Raw text was already shown for this item; never merge a summary into it.
      state.mode = "raw-then-summary";
      return released;
    }
    return [...released, block];
  }

  if (event.type !== REASONING_TEXT_DELTA) {
    return [...released, state.mode === "native" ? block : rename(event)];
  }

  // A raw reasoning delta.
  if (state.mode !== "raw" || state.done || typeof event.delta !== "string") {
    // Native items, items whose summary arrived, and late deltas after output_item.done stay
    // untranslated: the SDK ignores the raw event (and a late part would crash it).
    return state.done && state.mode === "raw" ? released : [...released, block];
  }
  const summaryIndex = nonNegativeInteger(event.content_index) ?? 0;
  const outputIndex = nonNegativeInteger(event.output_index) ?? 0;
  const rawId = rawReasoningItemId(itemId);
  const blocks = [...released];
  if (!state.openedParts.has(summaryIndex)) {
    state.openedParts.add(summaryIndex);
    blocks.push(
      formatEvent([], SUMMARY_PART_ADDED, {
        type: SUMMARY_PART_ADDED,
        item_id: rawId,
        output_index: outputIndex,
        summary_index: summaryIndex,
        part: { type: "summary_text", text: "" },
      }),
    );
  }
  blocks.push(
    formatEvent(otherLines, SUMMARY_TEXT_DELTA, {
      type: SUMMARY_TEXT_DELTA,
      item_id: rawId,
      output_index: outputIndex,
      summary_index: summaryIndex,
      delta: event.delta,
      ...(event.sequence_number !== undefined ? { sequence_number: event.sequence_number } : {}),
    }),
  );
  return blocks;
}

/** Decides a pending item's mode and returns its held `output_item.added`, renamed when raw. */
function releaseHeld(state: ReasoningItemState, mode: "raw" | "native"): string[] {
  if (state.mode !== "pending") return [];
  state.mode = mode;
  const held = state.heldAdded;
  state.heldAdded = undefined;
  if (held === undefined) return [];
  if (mode === "native") return [held];
  const lines = held.split("\n");
  const event = parseJsonRecord(
    lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
      .join("\n"),
  );
  if (!event) return [held];
  return [withRawItemId(event, lines.filter((line) => !line.startsWith("data:") && !line.startsWith("event:")))];
}

/** Re-serialises an event of a raw-reasoning item under its raw id. */
function withRawItemId(event: Record<string, unknown>, otherLines: readonly string[]): string {
  const renamed: Record<string, unknown> = { ...event };
  if (typeof renamed.item_id === "string") renamed.item_id = rawReasoningItemId(renamed.item_id);
  const item = asRecord(renamed.item);
  if (item && typeof item.id === "string") renamed.item = { ...item, id: rawReasoningItemId(item.id) };
  return formatEvent(otherLines, String(event.type), renamed);
}

/** A raw reasoning delta, or the `reasoning_text` content part LM Studio opens before its deltas. */
function isRawReasoningEvent(event: Record<string, unknown>): boolean {
  if (event.type === REASONING_TEXT_DELTA) return true;
  return event.type === CONTENT_PART_ADDED && asRecord(event.part)?.type === "reasoning_text";
}

function mentionsTrackedItem(block: string, items: Items): boolean {
  for (const id of items.keys()) if (block.includes(id)) return true;
  return false;
}

function formatEvent(otherLines: readonly string[], type: string, data: Record<string, unknown>): string {
  return [...otherLines, `event: ${type}`, `data: ${JSON.stringify(data)}`].join("\n");
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function isEventStream(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true;
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// Missing `output_index` in OpenAI Responses streams (llama.cpp's llama-server, seen with b11429).
//
// Root cause: llama.cpp streams `/v1/responses` events without `output_index` (and without
// `content_index` / `sequence_number`), e.g.
// `{"type":"response.output_item.added","item":{"id":"msg_…","type":"message",…}}`. The AI SDK
// Responses adapter (@ai-sdk/openai 3.x) requires `output_index: number` on
// `response.output_item.added` / `.done` and on the tool-call delta events, so those events fall
// through to its unknown-chunk fallback. The message's text part is then never opened and the first
// `response.output_text.delta` fails the stream with "text part msg_… not found".
//
// Repair: before the SDK parses the stream, give every event of an output item that lacks
// `output_index` the item's position in the response output, derived from the order of
// `response.output_item.added` events. Later events of the item are matched by `item_id` (or by
// `item.id` for `output_item.done`); an item the stream never announced gets the next free index.
// Indices the server sent are kept, and a filled-in index is always above every index announced
// before it. `content_index` is not filled in: the SDK keys text parts by item id and never reads it.
// Events that already carry `output_index` (OpenAI) and events not about an output item pass
// unchanged (CRLF line endings are normalised to LF, as in the raw-reasoning repair).

type ProviderFetch = typeof globalThis.fetch;

const OUTPUT_ITEM_ADDED = "response.output_item.added";
const OUTPUT_INDEX_KEY = '"output_index"';

/** Fetch wrapper that applies {@link createResponsesOutputIndexTransform} to event streams. */
export function createOpenAIResponsesOutputIndexFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!response.ok || !response.body || !isEventStream(response)) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(response.body.pipeThrough(createResponsesOutputIndexTransform()), {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

interface OutputIndices {
  /** Output index of each item id seen so far. */
  byItemId: Map<string, number>;
  /** The lowest index above every index seen or assigned. */
  next: number;
}

/** Byte-level SSE transform filling in a missing `output_index` on output item events. */
export function createResponsesOutputIndexTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const indices: OutputIndices = { byItemId: new Map(), next: 0 };
  let buffer = "";
  let scanFrom = 0;
  let pendingCarriageReturn = false;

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
      controller.enqueue(encoder.encode(`${fillOutputIndex(block, indices)}\n\n`));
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
      if (buffer.length > 0) controller.enqueue(encoder.encode(fillOutputIndex(buffer, indices)));
    },
  });
}

/** Returns one SSE event block (without its terminating blank line) with `output_index` filled in. */
function fillOutputIndex(block: string, indices: OutputIndices): string {
  // Only output_item.added events that carry an index need reading (to reserve it).
  if (block.includes(OUTPUT_INDEX_KEY) && !block.includes(OUTPUT_ITEM_ADDED)) return block;
  const lines = block.split("\n");
  const dataLines = lines.filter((line) => line.startsWith("data:"));
  if (dataLines.length === 0) return block;
  const event = parseJsonRecord(
    dataLines.map((line) => line.slice(line.startsWith("data: ") ? 6 : 5)).join("\n"),
  );
  if (!event || typeof event.type !== "string") return block;

  const item = asRecord(event.item);
  const itemId =
    typeof event.item_id === "string" ? event.item_id : typeof item?.id === "string" ? item.id : undefined;
  const sent = nonNegativeInteger(event.output_index);
  if (sent !== undefined) {
    if (event.type === OUTPUT_ITEM_ADDED) reserve(indices, itemId, sent);
    return block;
  }
  if (event.type !== OUTPUT_ITEM_ADDED && itemId === undefined) return block;

  const known = event.type === OUTPUT_ITEM_ADDED || itemId === undefined ? undefined : indices.byItemId.get(itemId);
  const outputIndex = known ?? reserve(indices, itemId, indices.next);
  const otherLines = lines.filter((line) => !line.startsWith("data:"));
  return [...otherLines, `data: ${JSON.stringify({ ...event, output_index: outputIndex })}`].join("\n");
}

function reserve(indices: OutputIndices, itemId: string | undefined, index: number): number {
  if (itemId !== undefined) indices.byItemId.set(itemId, index);
  indices.next = Math.max(indices.next, index + 1);
  return index;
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

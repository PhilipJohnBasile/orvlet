// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/bedrock-event-stream-translation.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { bedrockInvokeStreamToAnthropicEvents } from "../src/model/anthropic-cloud-fetch.ts";
import { encodeAwsEventStreamMessage } from "../src/model/aws-eventstream.ts";
import { converseEventStreamToChatChunks } from "../src/model/bedrock-converse-fetch.ts";

function event(eventType: string, payload: unknown): Uint8Array {
  return encodeAwsEventStreamMessage(
    { ":message-type": "event", ":event-type": eventType, ":content-type": "application/json" },
    JSON.stringify(payload),
  );
}

/** A body that delivers the given network chunks one by one, as a slow connection would. */
function body(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else controller.close();
    },
  });
}

/** Splits bytes into chunks of `size` bytes, so messages and multi-byte characters are cut. */
function split(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) out.push(bytes.slice(offset, offset + size));
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("The translated stream stalled.")), 2_000).unref(),
  );
  for (;;) {
    const { done, value } = await Promise.race([reader.read(), timeout]);
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

test("Converse stream translation keeps reading when a chunk holds no complete event", async () => {
  const bytes = concat([
    event("messageStart", { role: "assistant" }),
    event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "héllo 🌍" } }),
    event("contentBlockStop", { contentBlockIndex: 0 }),
    event("messageStop", { stopReason: "end_turn" }),
  ]);
  const text = await readAll(converseEventStreamToChatChunks(body(split(bytes, 7)), "model"));
  assert.match(text, /"content":"héllo 🌍"/u);
  assert.match(text, /"finish_reason":"stop"/u);
  assert.match(text, /data: \[DONE\]/u);
});

test("Converse stream translation keeps reading past events it does not translate", async () => {
  const chunks = [
    event("messageStart", { role: "assistant" }),
    event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }),
    event("messageStop", { stopReason: "end_turn" }),
  ];
  const text = await readAll(converseEventStreamToChatChunks(body(chunks), "model"));
  assert.match(text, /"content":"ok"/u);
});

test("Bedrock InvokeModel stream translation keeps reading when a chunk holds no complete event", async () => {
  const chunk = (value: unknown) =>
    event("chunk", { bytes: Buffer.from(JSON.stringify(value), "utf8").toString("base64") });
  const bytes = concat([
    chunk({ type: "message_start", message: { id: "m", role: "assistant", content: [] } }),
    chunk({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "héllo 🌍" } }),
    chunk({ type: "message_stop" }),
  ]);
  const text = await readAll(bedrockInvokeStreamToAnthropicEvents(body(split(bytes, 5))));
  assert.match(text, /event: message_start/u);
  assert.match(text, /"text":"héllo 🌍"/u);
  assert.match(text, /event: message_stop/u);
});

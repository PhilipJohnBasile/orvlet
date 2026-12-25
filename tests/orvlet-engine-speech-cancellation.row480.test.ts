// Run with: pnpm exec tsx --test tests/orvlet-engine-speech-cancellation.row480.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";

test("speech synthesis forwards abort so a stopped render cancels the engine HTTP request", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const media = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: "http://127.0.0.1:43123/v1", token: "a".repeat(64), generation: 1 }),
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException("The operation was aborted", "AbortError"));
        if (requestSignal?.aborted) abort();
        else requestSignal?.addEventListener("abort", abort, { once: true });
      });
    }) as typeof fetch,
  });
  const rendering = media.synthesize({ text: "Stop me", voice: "com.apple.voice.compact.en-US.Samantha", signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(requestSignal instanceof AbortSignal);
  controller.abort();
  assert.equal(requestSignal.aborted, true);
  await assert.rejects(rendering, { name: "AbortError" });
});

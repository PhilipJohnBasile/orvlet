import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createOrvletEngineRelevanceOperations } from "../packages/services/src/model-provider/orvletEngineRelevance.ts";
import { orvletImageClassificationRequestSchema } from "../packages/shared/src/orvlet-engine-clip-classification.ts";

const endpoint = { baseUrl: "http://127.0.0.1:44321/v1", token: "a".repeat(64), generation: 1 };
const engine = {
  endpoint: async () => endpoint,
  state: async () => ({ process: "running" as const, generation: 1 }),
};
const input = () => ({
  requestId: randomUUID(),
  model: "local/clip",
  image: { mimeType: "image/png" as const, dataBase64: "AA==" },
  labels: [" A cat ", "A cat"],
});
function wire(request = input()) {
  return {
    object: "image_classification",
    model: request.model,
    model_identity: "sha256:" + "a".repeat(64),
    scoring: "clip-trained-logit-softmax",
    logit_scale: 4,
    best_index: 0,
    predictions: request.labels.map((label, index) => ({
      index,
      label,
      logit: 2,
      probability: 0.5,
      input_ids: [49406, 320, 49407],
    })),
    usage: { prompt_tokens: 6, total_tokens: 6 },
  };
}
const json = (value: unknown) => new Response(JSON.stringify(value));

test("classification preserves exact label prompts and stable ties, hides native correlation and uses owner loopback", async () => {
  const request = input();
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url, init) => {
      assert.equal(url, endpoint.baseUrl + "/multimodal/classify");
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer " + endpoint.token);
      assert.notEqual(headers.get("x-mtplx-request-id"), request.requestId);
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        image: { id: "image", type: "image", content: "AA==", mimeType: "image/png" },
        labels: request.labels,
      });
      return json(wire(request));
    },
  });
  const result = await service.classifyOrvletEngineImage(request);
  assert.equal(result.requestId, request.requestId);
  assert.deepEqual(
    result.predictions.map((item) => item.label),
    request.labels,
  );
  assert.equal(result.best_index, 0);
  assert.equal(result.predictions[0]!.logit, 2);
});

test("classification refuses invalid input before transport", async () => {
  let calls = 0;
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async () => {
      calls++;
      return json(wire());
    },
  });
  for (const patch of [
    { model: " " },
    { labels: ["only"] },
    { labels: ["a", " "] },
    { labels: Array(65).fill("a") },
    { labels: ["a", "é".repeat(2049)] },
    { image: { mimeType: "image/png", dataBase64: "https://example.test/image.png" } },
    { unexpected: true },
  ]) {
    await assert.rejects(service.classifyOrvletEngineImage({ ...input(), ...patch } as never));
  }
  assert.equal(calls, 0);
  assert.equal(
    orvletImageClassificationRequestSchema.safeParse({
      ...input(),
      image: { mimeType: "image/png", dataBase64: "AAAA".repeat(1398102) },
    }).success,
    false,
  );
});

test("classification rejects changed identity/order/prompts, nonfinite logits, wrong softmax and wrong tie winner", async () => {
  const request = input(),
    base = wire(request);
  for (const patch of [
    { model: "another" },
    { model_identity: "guessed" },
    { scoring: "clip-bi-encoder-cosine" },
    { best_index: 1 },
    { predictions: [...base.predictions].reverse() },
    { predictions: base.predictions.slice(1) },
    { predictions: base.predictions.map((item) => ({ ...item, probability: 0.6 })) },
    { predictions: base.predictions.map((item) => ({ ...item, logit: Infinity })) },
    { predictions: base.predictions.map((item) => ({ ...item, label: item.label.trim() })) },
    { usage: { prompt_tokens: 5, total_tokens: 5 } },
  ]) {
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json({ ...base, ...patch }),
    });
    await assert.rejects(service.classifyOrvletEngineImage(request), /do not match/);
  }
});

test("classification discards valid output from a replaced engine generation", async () => {
  const request = input();
  const service = createOrvletEngineRelevanceOperations(
    { ...engine, state: async () => ({ process: "running" as const, generation: 2 }) },
    { fetch: async () => json(wire(request)) },
  );
  await assert.rejects(service.classifyOrvletEngineImage(request), /restarted/);
});

test("classification Stop cancels the exact native request and prevents a late valid response", async () => {
  const request = input();
  let started!: () => void,
    finish!: (response: Response) => void,
    nativeId = "";
  const sent = new Promise<void>((resolve) => {
    started = resolve;
  });
  const result = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url, init) => {
      if (String(url).includes("/cancel/")) {
        assert.equal(url, endpoint.baseUrl + "/mtplx/cancel/" + nativeId);
        return json({ ok: true, cancelled: true, active_requests: 1, request_id: nativeId });
      }
      nativeId = new Headers(init?.headers).get("x-mtplx-request-id")!;
      started();
      return result;
    },
  });
  const pending = service.classifyOrvletEngineImage(request);
  await sent;
  assert.equal(await service.cancelOrvletEngineImageClassification(request.requestId), true);
  finish(json(wire(request)));
  await assert.rejects(pending, /Classification stopped/);
  assert.equal(await service.cancelOrvletEngineImageClassification(request.requestId), false);
});

test("classification Stop reports a native request that already finished without claiming cancellation", async () => {
  const request = input();
  let started!: () => void, finish!: (response: Response) => void;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  const response = new Promise<Response>((resolve) => { finish = resolve; });
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url) => {
      if (String(url).includes("/cancel/"))
        return json({ ok: false, cancelled: false, active_requests: 0, request_id: String(url).split("/").at(-1) });
      started();
      return response;
    },
  });
  const pending = service.classifyOrvletEngineImage(request);
  await sent;
  assert.equal(await service.cancelOrvletEngineImageClassification(request.requestId), false);
  finish(json(wire(request)));
  await assert.rejects(pending, /Classification stopped/);
});

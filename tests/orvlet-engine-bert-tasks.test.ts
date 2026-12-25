import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createOrvletEngineRelevanceOperations } from "../packages/services/src/model-provider/orvletEngineRelevance.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";
import {
  appSettingsSchema,
  appSettingsPatchSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import type { OrvletTextPredictionRequest } from "../packages/shared/src/orvlet-engine-bert-tasks.ts";

const endpoint = { baseUrl: "http://127.0.0.1:44321/v1", token: "a".repeat(64), generation: 1 };
const engine = {
  endpoint: async () => endpoint,
  state: async () => ({ process: "running" as const, generation: 1 }),
};
const input = (): Extract<OrvletTextPredictionRequest, { task: "fill-mask" }> => ({
  requestId: randomUUID(),
  model: "bert-task:/tmp/checkpoint",
  task: "fill-mask",
  text: "Café\n [MASK].",
  topK: 2,
});
const execution = {
  engine: "mlx-swift",
  neural_device: "gpu",
  precision: "float32",
  preprocessing: "cpu",
  postprocessing: "cpu",
};
function wire(request = input()) {
  return {
    object: "encoder_prediction",
    model: request.model,
    task: request.task,
    input_ids: [101, 25, 103, 26, 102],
    token_type_ids: [0, 0, 0, 0, 0],
    usage: { prompt_tokens: 5, total_tokens: 5 },
    execution,
    predictions: [
      {
        position: 2,
        candidates: [
          { token_id: 31, token: "city", logit: 8, probability: 0.7, text: "cafe city." },
          { token_id: 32, token: "town", logit: 7, probability: 0.2, text: "cafe town." },
        ],
      },
    ],
  };
}
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("classification preserves checkpoint labels and independent multi-label scores", async () => {
  const request: OrvletTextPredictionRequest = {
    requestId: randomUUID(),
    model: input().model,
    task: "classify",
    text: "Classify this.",
  };
  const value = {
    ...wire(),
    task: "classify",
    classification_mode: "multi-label",
    predictions: [
      { index: 1, label: "second", logit: 3, probability: 0.9 },
      { index: 0, label: "first", logit: 2, probability: 0.8 },
    ],
  };
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        task: "classify",
        text: request.text,
      });
      return json(value);
    },
  });
  const result = await service.predictOrvletEngineText(request);
  assert.deepEqual(result.predictions, value.predictions);
  assert.equal(result.task, "classify");
  assert.equal(result.requestId, request.requestId);
});

test("classification rejects inconsistent probabilities, indices, labels, segments and empty paired input", async () => {
  const request: OrvletTextPredictionRequest = {
    requestId: randomUUID(),
    model: input().model,
    task: "classify",
    text: "Classify this.",
  };
  const predictions = [
    { index: 1, label: "second", logit: 3, probability: 0.9 },
    { index: 0, label: "first", logit: 2, probability: 0.8 },
  ];
  const base = { ...wire(), task: "classify", classification_mode: "multi-label", predictions };
  for (const patch of [
    { classification_mode: "single-label" },
    { classification_mode: "guessed" },
    { predictions: [predictions[0], { ...predictions[1], index: 2 }] },
    { predictions: [predictions[0], { ...predictions[1], label: "second" }] },
    { predictions: [...predictions].reverse() },
    { token_type_ids: [0, 0, 0, 1, 1] },
  ]) {
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json({ ...base, ...patch }),
    });
    await assert.rejects(service.predictOrvletEngineText(request), /do not match/);
  }
  let calls = 0;
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async () => {
      calls++;
      return json(base);
    },
  });
  await assert.rejects(
    service.predictOrvletEngineText({
      ...request,
      textPair: "   ",
    } as OrvletTextPredictionRequest),
  );
  assert.equal(calls, 0);
});
test("paired classification reaches the engine and requires a monotonic tokenizer partition", async () => {
  const request: OrvletTextPredictionRequest = {
    requestId: randomUUID(),
    model: input().model,
    task: "classify",
    text: "Someone walks.",
    textPair: "A person is moving.",
  };
  const value = {
    ...wire(),
    task: "classify",
    classification_mode: "single-label",
    token_type_ids: [0, 0, 0, 1, 1],
    predictions: [
      { index: 0, label: "entailment", logit: 2, probability: 0.8 },
      { index: 1, label: "contradiction", logit: 0.6, probability: 0.2 },
    ],
  };
  let segments = value.token_type_ids;
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (_url, init) => {
      assert.equal(JSON.parse(init?.body as string).text_pair, request.textPair);
      return json({ ...value, token_type_ids: segments });
    },
  });
  assert.equal((await service.predictOrvletEngineText(request)).task, "classify");
  for (const invalid of [
    [0, 0, 0, 0, 0],
    [0, 1, 0, 1, 1],
    [1, 1, 1, 1, 1],
  ]) {
    segments = invalid;
    await assert.rejects(service.predictOrvletEngineText(request), /do not match/);
  }
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

test("prediction facade fails closed without a local engine", async () => {
  const service = createOrvletEngineSettingsOperations();
  await assert.rejects(service.predictOrvletEngineText(input()), /desktop app on this Mac/);
  await assert.rejects(
    service.cancelOrvletEngineTextPrediction(randomUUID()),
    /desktop app on this Mac/,
  );
});
test("word prediction retains Unicode, raw logits, vocabulary probabilities and private owner authentication", async () => {
  const request = input();
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url, init) => {
      assert.equal(url, `${endpoint.baseUrl}/encoder/predict`);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${endpoint.token}`);
      assert.notEqual(headers.get("x-mtplx-request-id"), request.requestId);
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        task: request.task,
        text: request.text,
        top_k: 2,
      });
      return json(wire(request));
    },
  });
  const result = await service.predictOrvletEngineText(request);
  assert.equal(result.requestId, request.requestId);
  assert.deepEqual(result.predictions, wire(request).predictions);
  assert.ok(result.elapsedMs >= 0);
  assert.ok(!JSON.stringify(result).includes(endpoint.token));
});
test("sentence relationship uses the actual pair, two label probabilities and complete segment IDs", async () => {
  const request: OrvletTextPredictionRequest = {
    requestId: randomUUID(),
    model: input().model,
    task: "next-sentence",
    text: "First.",
    textPair: "Second.",
  };
  const value = {
    ...wire(),
    model: request.model,
    task: request.task,
    token_type_ids: [0, 0, 0, 1, 1],
    predictions: [
      { index: 0, label: "IsNext", logit: 8, probability: 0.8 },
      { index: 1, label: "NotNext", logit: 6, probability: 0.2 },
    ],
  };
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        task: request.task,
        text: request.text,
        text_pair: request.textPair,
      });
      return json(value);
    },
  });
  assert.deepEqual((await service.predictOrvletEngineText(request)).predictions, value.predictions);
});
test("foreign models, missing tokens, altered head ordering and invalid task semantics are refused", async () => {
  const request = input();
  const corruptions = [
    (value: ReturnType<typeof wire>) => {
      value.model = "bert-task:/tmp/other";
    },
    (value: ReturnType<typeof wire>) => {
      value.token_type_ids.pop();
    },
    (value: ReturnType<typeof wire>) => {
      value.token_type_ids[3] = 1;
    },
    (value: ReturnType<typeof wire>) => {
      value.usage.total_tokens++;
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions[0]!.position = 4;
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions.push(value.predictions[0]!);
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions[0]!.candidates.reverse();
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions[0]!.candidates[1]!.token_id = 31;
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions[0]!.candidates[1]!.probability = 1.1;
    },
    (value: ReturnType<typeof wire>) => {
      value.predictions[0]!.candidates.pop();
    },
  ];
  for (const corrupt of corruptions) {
    const value = wire(request);
    corrupt(value);
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json(value),
    });
    await assert.rejects(service.predictOrvletEngineText(request), /predictions that do not match/);
  }
});
test("invalid masks, byte limits, selectors and word counts are refused before resolving the engine", async () => {
  let resolutions = 0;
  const service = createOrvletEngineRelevanceOperations({
    ...engine,
    endpoint: async () => {
      resolutions++;
      return endpoint;
    },
  });
  const request = input();
  for (const patch of [
    { model: "chat" },
    { text: "No mask" },
    { text: "[MASK] ".repeat(9) },
    { text: "é".repeat(32_769) + "[MASK]" },
    { topK: true },
    { topK: 1.5 },
    { topK: 0 },
    { textPair: "wrong task" },
  ]) {
    await assert.rejects(
      service.predictOrvletEngineText({ ...request, ...patch } as OrvletTextPredictionRequest),
    );
  }
  assert.equal(resolutions, 0);
});
test("Stop before endpoint resolution prevents prediction and task kind fences another cancellation method", async () => {
  const held = deferred<typeof endpoint>();
  const service = createOrvletEngineRelevanceOperations(
    { ...engine, endpoint: () => held.promise },
    {
      fetch: async () => {
        assert.fail("cancelled prediction sent");
      },
    },
  );
  const request = input();
  const running = service.predictOrvletEngineText(request),
    refused = assert.rejects(running, /Prediction stopped/);
  assert.equal(await service.cancelOrvletEngineDocumentRanking(request.requestId), false);
  assert.equal(await service.cancelOrvletEngineTextPrediction(request.requestId), true);
  held.resolve(endpoint);
  await refused;
});
test("generation drift refuses stale predictions", async () => {
  const service = createOrvletEngineRelevanceOperations(
    { ...engine, state: async () => ({ process: "running", generation: 2 }) },
    { fetch: async () => json(wire()) },
  );
  await assert.rejects(service.predictOrvletEngineText(input()), /restarted during prediction/);
});
test("ranking and prediction share one sixteen-request correlation bound", async () => {
  const held = deferred<typeof endpoint>();
  const service = createOrvletEngineRelevanceOperations({
    ...engine,
    endpoint: () => held.promise,
  });
  const runs: Promise<void>[] = [],
    ids: string[] = [];
  for (let index = 0; index < 16; index++) {
    const request = input();
    ids.push(request.requestId);
    runs.push(
      assert.rejects(
        index % 2
          ? service.rankOrvletEngineDocuments({
              requestId: request.requestId,
              model: "bert-reranker:/tmp/a",
              query: "q",
              documents: ["d"],
            })
          : service.predictOrvletEngineText(request),
        /stopped/,
      ),
    );
  }
  await assert.rejects(service.predictOrvletEngineText(input()), /16 outstanding encoder requests/);
  for (let index = 0; index < ids.length; index++)
    await (index % 2
      ? service.cancelOrvletEngineDocumentRanking(ids[index]!)
      : service.cancelOrvletEngineTextPrediction(ids[index]!));
  held.resolve(endpoint);
  await Promise.all(runs);
});
test("checkpoint choice and clearing retain unrelated settings through the canonical schema", () => {
  const original = appSettingsSchema.parse({ uiFontSize: 16, orvletBertTaskModel: input().model });
  assert.equal(original.orvletBertTaskModel, input().model);
  const cleared = appSettingsSchema.parse({
    ...original,
    ...appSettingsPatchSchema.parse({ orvletBertTaskModel: "" }),
  });
  assert.equal(cleared.orvletBertTaskModel, undefined);
  assert.equal(cleared.uiFontSize, original.uiFontSize);
  assert.equal(
    appSettingsPatchSchema.safeParse({ orvletBertTaskModel: "bert-task:/tmp/a\nb" }).success,
    false,
  );
});

test("ELECTRA preserves every token in order with independent replacement scores", async () => {
  const request: OrvletTextPredictionRequest = {
    requestId: randomUUID(),
    model: input().model,
    task: "detect-replaced",
    text: "A word.",
  };
  const value = {
    ...wire(),
    task: "detect-replaced",
    predictions: wire().input_ids.map((id, position, ids) => ({
      position,
      token_id: id,
      token: `token-${id}`,
      special: position === 0 || position === ids.length - 1,
      logit: 2,
      probability: 0.880797,
    })),
  };
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        task: request.task,
        text: request.text,
      });
      return json(value);
    },
  });
  const result = await service.predictOrvletEngineText(request);
  assert.deepEqual(result.predictions, value.predictions);
  for (const mutate of [
    (v: typeof value) => {
      v.predictions.pop();
    },
    (v: typeof value) => {
      v.predictions.reverse();
    },
    (v: typeof value) => {
      v.predictions[1]!.token_id = 99;
    },
    (v: typeof value) => {
      v.predictions[0]!.special = false;
    },
    (v: typeof value) => {
      v.predictions[1]!.probability = 1.5;
    },
    (v: typeof value) => {
      v.token_type_ids[2] = 1;
    },
  ]) {
    const invalid = structuredClone(value);
    mutate(invalid);
    const failing = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json(invalid),
    });
    await assert.rejects(failing.predictOrvletEngineText({ ...request, requestId: randomUUID() }));
  }
  await assert.rejects(
    service.predictOrvletEngineText({
      ...request,
      textPair: "pair",
    } as OrvletTextPredictionRequest),
  );
});

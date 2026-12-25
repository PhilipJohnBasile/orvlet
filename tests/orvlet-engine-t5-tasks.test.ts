import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createOrvletEngineRelevanceOperations } from "../packages/services/src/model-provider/orvletEngineRelevance.ts";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import {
  orvletT5GenerationRequestSchema,
  orvletT5GenerationWireSchema,
  validateT5Generation,
  type OrvletT5GenerationRequest,
} from "../packages/shared/src/orvlet-engine-t5-tasks.ts";

const endpoint = { baseUrl: "http://127.0.0.1:44321/v1", token: "a".repeat(64), generation: 1 };
const engine = {
  endpoint: async () => endpoint,
  state: async () => ({ process: "running" as const, generation: 1 }),
};
const input = (): OrvletT5GenerationRequest => ({
  requestId: randomUUID(),
  model: "t5-task:/tmp/original-t5",
  text: "Café\n 日本語",
});
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
function wire(request = input()) {
  return {
    object: "seq2seq.generation",
    model: request.model,
    task: request.task ?? null,
    text: "A result.",
    token_ids: [0, 31, 1],
    finish_reason: "eos",
    usage: { input_tokens: 5, output_tokens: 2 },
    generation_policy: {
      max_length: 21,
      min_length: 0,
      num_beams: 1,
      early_stopping: false,
      length_penalty: 1,
      no_repeat_ngram_size: 0,
      decoder_start_token_id: 0,
      eos_token_id: 1,
      pad_token_id: 0,
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("default and named tasks preserve raw text and send only the exact original native body", async () => {
  for (const task of [undefined, "translation_en_to_de"]) {
    const request = {
      ...input(),
      ...(task ? { task } : {}),
      text: "translate English to German: Café\n 日本語",
    };
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async (url, init) => {
        assert.equal(url, `${endpoint.baseUrl}/seq2seq/generate`);
        assert.equal(init?.redirect, "error");
        assert.equal(
          ((init?.headers ?? {}) as Record<string, string>).Authorization,
          `Bearer ${endpoint.token}`,
        );
        assert.notEqual(
          ((init?.headers ?? {}) as Record<string, string>)["x-mtplx-request-id"],
          request.requestId,
        );
        assert.deepEqual(JSON.parse(init?.body as string), {
          model: request.model,
          text: request.text,
          ...(task ? { task } : {}),
        });
        return json(wire(request));
      },
    });
    const result = await service.generateOrvletEngineT5Text(request);
    assert.equal(result.requestId, request.requestId);
    assert.equal(result.task, task ?? null);
    assert.deepEqual(result.token_ids, [0, 31, 1]);
    assert.ok(result.elapsedMs >= 0);
  }
});

test("unsupported fields, wrong selectors and actual UTF-8 limits refuse before any endpoint use", async () => {
  let called = 0;
  const service = createOrvletEngineRelevanceOperations({
    ...engine,
    endpoint: async () => {
      called++;
      return endpoint;
    },
  });
  for (const patch of [
    { temperature: null },
    { stream: false },
    { max_new_tokens: 50 },
    { model: "t5-task:relative" },
    { model: "bert-task:/tmp/original" },
    { model: "t5-task:/tmp/a\nb" },
    { model: `t5-task:/${"界".repeat(667)}` },
    { text: " " },
    { text: "界".repeat(10_923) },
    { task: null },
    { task: "" },
    { task: "界".repeat(43) },
    { task: "name\t" },
  ]) {
    assert.equal(
      orvletT5GenerationRequestSchema.safeParse({ ...input(), ...patch }).success,
      false,
    );
    await assert.rejects(
      service.generateOrvletEngineT5Text({ ...input(), ...patch } as OrvletT5GenerationRequest),
    );
  }
  assert.equal(called, 0);
});

test("native model, task, complete token accounting and effective policy failures never publish output", async () => {
  const request = { ...input(), task: "summarization" },
    value = wire(request);
  const patches = [
    { model: "t5-task:/tmp/other" },
    { task: null },
    { task: "translation" },
    { task: false },
    { object: "chat.completion" },
    { token_ids: [2, 31, 1] },
    { token_ids: [0, -1, 1] },
    { token_ids: [0, 32128, 1] },
    { token_ids: [0, 1, 31, 1] },
    { usage: { input_tokens: 513, output_tokens: 2 } },
    { usage: { input_tokens: 5, output_tokens: 1 } },
    { finish_reason: "length" },
    { finish_reason: "stopped" },
    { generation_policy: { ...value.generation_policy, num_beams: 2 } },
    { generation_policy: { ...value.generation_policy, min_length: 3 } },
    { generation_policy: { ...value.generation_policy, length_penalty: -1 } },
    { generation_policy: { ...value.generation_policy, temperature: 1 } },
    { generation_policy: { ...value.generation_policy, eos_token_id: 2 } },
  ];
  for (const patch of patches) {
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json({ ...value, ...patch }),
    });
    await assert.rejects(service.generateOrvletEngineT5Text(request), /does not match/);
  }
  assert.equal(
    orvletT5GenerationWireSchema.safeParse({
      ...value,
      generation_policy: { ...value.generation_policy, length_penalty: Infinity },
    }).success,
    false,
  );
  assert.equal(
    validateT5Generation(orvletT5GenerationWireSchema.parse(value), {
      ...request,
      task: undefined,
    }),
    false,
  );
});

test("empty original output and exact length finish remain valid without chat defaults", async () => {
  const request = input(),
    base = wire(request);
  for (const value of [
    { ...base, text: "", token_ids: [0, 1], usage: { input_tokens: 1, output_tokens: 1 } },
    {
      ...base,
      token_ids: [0, 31, 32],
      finish_reason: "length",
      generation_policy: { ...base.generation_policy, max_length: 3 },
    },
  ]) {
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json(value),
    });
    const result = await service.generateOrvletEngineT5Text(request);
    assert.equal(result.text, value.text);
    assert.equal(result.finish_reason, value.finish_reason);
  }
});

test("original default length publishes 20 output tokens plus the decoder start and rejects a stale cap", async () => {
  const request = input();
  const value = {
    ...wire(request),
    token_ids: [0, ...Array<number>(20).fill(31)],
    finish_reason: "length",
    usage: { input_tokens: 5, output_tokens: 20 },
  };
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async () => json(value),
  });
  const result = await service.generateOrvletEngineT5Text(request);
  assert.equal(result.generation_policy.max_length, 21);
  assert.equal(result.token_ids.length, 21);
  assert.equal(result.usage.output_tokens, 20);
  for (const bad of [
    { ...value, generation_policy: { ...value.generation_policy, max_length: 20 } },
    {
      ...value,
      token_ids: value.token_ids.slice(0, 20),
      usage: { input_tokens: 5, output_tokens: 19 },
    },
    { ...value, usage: { input_tokens: 5, output_tokens: 21 } },
  ]) {
    await assert.rejects(
      createOrvletEngineRelevanceOperations(engine, {
        fetch: async () => json(bad),
      }).generateOrvletEngineT5Text(request),
      /does not match/,
    );
  }
});

test("remote or changed engine endpoints fail closed with no fallback or hidden retry", async () => {
  await assert.rejects(
    createOrvletEngineRelevanceOperations().generateOrvletEngineT5Text(input()),
    /desktop app on this Mac/,
  );
  await assert.rejects(
    createOrvletEngineRelevanceOperations().cancelOrvletEngineT5Generation(randomUUID()),
    /desktop app on this Mac/,
  );
  let called = 0;
  const remote = createOrvletEngineRelevanceOperations(
    { ...engine, endpoint: async () => ({ ...endpoint, baseUrl: "https://remote.test/v1" }) },
    {
      fetch: async () => {
        called++;
        return json({});
      },
    },
  );
  await assert.rejects(remote.generateOrvletEngineT5Text(input()), /owner-loopback/);
  assert.equal(called, 0);
  const request = input(),
    changed = createOrvletEngineRelevanceOperations(
      { ...engine, state: async () => ({ process: "running", generation: 2 }) },
      {
        fetch: async () => {
          called++;
          return json(wire(request));
        },
      },
    );
  await assert.rejects(changed.generateOrvletEngineT5Text(request), /restarted during generation/);
  assert.equal(called, 1);
});

test("T5 uses the same Host duplicate and 16-outstanding map as BERT prediction", async () => {
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url, init) => {
      if (String(url).includes("/mtplx/cancel/"))
        return json({
          ok: true,
          cancelled: true,
          active_requests: 0,
          request_id: String(url).split("/").at(-1),
        });
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    },
  });
  const requests = Array.from({ length: 16 }, () => input());
  const work = requests.map((request, i) =>
    (i < 8
      ? service.generateOrvletEngineT5Text(request)
      : service.predictOrvletEngineText({
          ...request,
          model: "bert-task:/tmp/bert",
          task: "fill-mask",
          text: "The [MASK].",
          topK: 2,
        })
    ).catch((error: unknown) => error),
  );
  await Promise.resolve();
  await assert.rejects(service.generateOrvletEngineT5Text(requests[8]!), /already running/);
  await assert.rejects(
    service.generateOrvletEngineT5Text(input()),
    /16 outstanding encoder requests/,
  );
  assert.equal(await service.cancelOrvletEngineTextPrediction(requests[0]!.requestId), false);
  await Promise.all(
    requests.map((request, i) =>
      i < 8
        ? service.cancelOrvletEngineT5Generation(request.requestId)
        : service.cancelOrvletEngineTextPrediction(request.requestId),
    ),
  );
  assert.equal((await Promise.all(work)).length, 16);
  assert.equal(await service.cancelOrvletEngineT5Generation(requests[0]!.requestId), false);
});

test("Stop binds the exact native header identity and preserves false acknowledgements", async () => {
  for (const confirmed of [true, false]) {
    const held = deferred<Response>(),
      request = input();
    let nativeId = "",
      cancels = 0;
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async (url, init) => {
        if (String(url).includes("/mtplx/cancel/")) {
          cancels++;
          assert.equal(String(url).split("/").at(-1), nativeId);
          return json({
            ok: confirmed,
            cancelled: confirmed,
            active_requests: 0,
            request_id: `chatcmpl-${nativeId}`,
          });
        }
        nativeId = ((init?.headers ?? {}) as Record<string, string>)["x-mtplx-request-id"]!;
        return held.promise;
      },
    });
    const running = service.generateOrvletEngineT5Text(request).catch((error: unknown) => error);
    await Promise.resolve();
    assert.equal(await service.cancelOrvletEngineT5Generation(request.requestId), confirmed);
    held.resolve(json(wire(request)));
    assert.match(String(await running), /stopped/);
    assert.equal(cancels, 1);
  }
});

test("changing only the T5 setting or clearing it preserves existing BERT and unrelated settings", () => {
  const saved = appSettingsSchema.parse({
    themePreference: "orvlet-dark",
    orvletBertTaskModel: "bert-task:/tmp/bert",
    orvletT5TaskModel: input().model,
  });
  assert.equal(saved.orvletT5TaskModel, input().model);
  const cleared = appSettingsSchema.parse({
    ...saved,
    ...appSettingsPatchSchema.parse({ orvletT5TaskModel: "" }),
  });
  assert.equal(cleared.orvletT5TaskModel, undefined);
  assert.equal(cleared.orvletBertTaskModel, saved.orvletBertTaskModel);
  assert.equal(cleared.themePreference, "orvlet-dark");
  assert.equal(
    appSettingsPatchSchema.safeParse({ orvletT5TaskModel: "t5-task:relative" }).success,
    false,
  );
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOrvletEngineRelevanceOperations } from "../packages/services/src/model-provider/orvletEngineRelevance.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";
import {
  appSettingsSchema,
  appSettingsPatchSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import type { OrvletRelevanceRequest } from "../packages/shared/src/orvlet-engine-relevance.ts";
import type { OrvletEngineEndpoint } from "../packages/shared/src/orvlet-engine.ts";

const endpoint = { baseUrl: "http://127.0.0.1:44321/v1", token: "a".repeat(64), generation: 1 };
const input = (): OrvletRelevanceRequest => ({
  requestId: randomUUID(),
  model: "bert-reranker:/tmp/checkpoint",
  query: "Café\n Berlin? ",
  documents: [" Berlin\nCafé", "Paris", "Paris"],
});
const engine = {
  endpoint: async () => endpoint,
  state: async () => ({ process: "running" as const, generation: 1 }),
};
function wire(request = input()) {
  return {
    object: "list",
    model: request.model,
    scoring: "bert-cross-encoder-logit",
    results: request.documents.map((text, index) => ({
      index,
      relevance_score: index === 0 ? 8.6 : -4.3,
      document: { text },
    })),
    usage: { prompt_tokens: 40, total_tokens: 40 },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("the public settings facade fails closed without the local engine", async () => {
  const service = createOrvletEngineSettingsOperations();
  await assert.rejects(service.rankOrvletEngineDocuments(input()), /desktop app on this Mac/);
  await assert.rejects(
    service.cancelOrvletEngineDocumentRanking(randomUUID()),
    /desktop app on this Mac/,
  );
});

test("ranking preserves complete Unicode and multiline text, raw logits, stable ties and private authentication", async () => {
  const request = input();
  let calls = 0;
  const service = createOrvletEngineRelevanceOperations(engine, {
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, `${endpoint.baseUrl}/rerank`);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${endpoint.token}`);
      assert.notEqual(headers.get("x-mtplx-request-id"), request.requestId);
      assert.match(headers.get("x-mtplx-request-id")!, /^[0-9a-f-]{36}$/);
      assert.deepEqual(JSON.parse(init?.body as string), {
        model: request.model,
        query: request.query,
        documents: request.documents,
        return_documents: true,
      });
      return json(wire(request));
    },
  });
  const result = await service.rankOrvletEngineDocuments(request);
  assert.equal(calls, 1);
  assert.equal(result.requestId, request.requestId);
  assert.deepEqual(
    result.results.map((item) => item.text),
    request.documents,
  );
  assert.deepEqual(
    result.results.map((item) => item.score),
    [8.6, -4.3, -4.3],
  );
  assert.equal(result.promptTokens, 40);
  assert.ok(result.elapsedMs >= 0);
  assert.ok(!JSON.stringify(result).includes(endpoint.token));
  assert.equal(await service.cancelOrvletEngineDocumentRanking(request.requestId), false);
});

test("foreign model, score semantics, missing/duplicate indices, changed text, wrong order and usage are refused", async () => {
  const request = input();
  const corruptions = [
    (value: ReturnType<typeof wire>) => {
      value.model = "bert-reranker:/tmp/another";
    },
    (value: ReturnType<typeof wire>) => {
      value.scoring = "bi-encoder-cosine";
    },
    (value: ReturnType<typeof wire>) => {
      value.results.pop();
    },
    (value: ReturnType<typeof wire>) => {
      value.results[1]!.index = 0;
    },
    (value: ReturnType<typeof wire>) => {
      value.results[1]!.document.text = "changed";
    },
    (value: ReturnType<typeof wire>) => {
      value.results.reverse();
    },
    (value: ReturnType<typeof wire>) => {
      [value.results[1], value.results[2]] = [value.results[2]!, value.results[1]!];
    },
    (value: ReturnType<typeof wire>) => {
      value.scoring = "bert-cross-encoder-sigmoid";
    },
    (value: ReturnType<typeof wire>) => {
      value.usage.total_tokens++;
    },
    (value: ReturnType<typeof wire>) => {
      value.usage.prompt_tokens = value.usage.total_tokens = 0;
    },
  ];
  for (const corrupt of corruptions) {
    const value = wire(request);
    corrupt(value);
    const service = createOrvletEngineRelevanceOperations(engine, {
      fetch: async () => json(value),
    });
    await assert.rejects(service.rankOrvletEngineDocuments(request), /rankings that do not match/);
  }
});

test("input byte limits and local task selection are checked before the engine starts", async () => {
  let resolutions = 0;
  const service = createOrvletEngineRelevanceOperations({
    ...engine,
    endpoint: async () => {
      resolutions++;
      return endpoint;
    },
  });
  const request = input();
  const invalid = [
    { ...request, model: "chat-model" },
    { ...request, model: "bert-reranker:/tmp/a\nb" },
    { ...request, query: " " },
    { ...request, documents: [" "] },
    { ...request, query: "é".repeat(32_769) },
    { ...request, documents: Array.from({ length: 65 }, () => "hi") },
    { ...request, documents: Array.from({ length: 20 }, () => "a".repeat(65_536)) },
  ];
  for (const value of invalid) await assert.rejects(service.rankOrvletEngineDocuments(value));
  assert.equal(resolutions, 0);
  const invalidEndpoint = createOrvletEngineRelevanceOperations(
    { ...engine, endpoint: async () => ({ ...endpoint, baseUrl: "https://public.example/v1" }) },
    {
      fetch: async () => {
        assert.fail("outside request");
      },
    },
  );
  await assert.rejects(invalidEndpoint.rankOrvletEngineDocuments(input()), /owner-loopback/);
});

test("cancelling before endpoint resolution prevents inference and never starts a second engine", async () => {
  const held = deferred<OrvletEngineEndpoint>();
  let requests = 0;
  const service = createOrvletEngineRelevanceOperations(
    { ...engine, endpoint: () => held.promise },
    {
      fetch: async () => {
        requests++;
        return json({});
      },
    },
  );
  const request = input();
  const running = service.rankOrvletEngineDocuments(request);
  const refused = assert.rejects(running, /Ranking stopped/);
  assert.equal(await service.cancelOrvletEngineDocumentRanking(request.requestId), true);
  held.resolve(endpoint);
  await refused;
  assert.equal(requests, 0);
});

test("each Host uses a private cancellation ID and Stop addresses its captured endpoint only", async () => {
  const held: { id: string; resolve: (response: Response) => void }[] = [];
  const controls: string[] = [];
  const request = input();
  let resolutions = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).includes("/mtplx/cancel/")) {
      controls.push(String(url));
      return json({
        ok: true,
        cancelled: true,
        active_requests: 1,
        request_id: `chatcmpl-${String(url).split("/").at(-1)}`,
      });
    }
    return await new Promise<Response>((resolve, reject) => {
      held.push({ id: new Headers(init?.headers).get("x-mtplx-request-id")!, resolve });
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  const port = {
    ...engine,
    endpoint: async () => {
      resolutions++;
      return endpoint;
    },
  };
  const one = createOrvletEngineRelevanceOperations(port, { fetch: fetchImpl });
  const two = createOrvletEngineRelevanceOperations(port, { fetch: fetchImpl });
  const first = one.rankOrvletEngineDocuments(request),
    second = two.rankOrvletEngineDocuments(request);
  const stopped = assert.rejects(first, /Ranking stopped/);
  while (held.length < 2) await delay(1);
  assert.notEqual(held[0]!.id, held[1]!.id);
  await assert.rejects(one.rankOrvletEngineDocuments(request), /already running/);
  assert.equal(await one.cancelOrvletEngineDocumentRanking(request.requestId), true);
  await stopped;
  assert.deepEqual(controls, [`${endpoint.baseUrl}/mtplx/cancel/${held[0]!.id}`]);
  assert.equal(resolutions, 2);
  held[1]!.resolve(json(wire(request)));
  assert.equal((await second).results.length, 3);
  assert.equal(await one.cancelOrvletEngineDocumentRanking(randomUUID()), false);
});

test("generation drift refuses an old answer and a later explicit action uses the new engine", async () => {
  const request = input();
  let generation = 1;
  let calls = 0;
  const service = createOrvletEngineRelevanceOperations(
    {
      endpoint: async () => ({ ...endpoint, generation }),
      state: async () => ({ process: "running", generation }),
    },
    {
      fetch: async () => {
        calls++;
        if (calls === 1) generation++;
        return json(wire(request));
      },
    },
  );
  await assert.rejects(service.rankOrvletEngineDocuments(request), /restarted/);
  assert.equal(
    (await service.rankOrvletEngineDocuments({ ...request, requestId: randomUUID() })).results
      .length,
    3,
  );
  assert.equal(calls, 2);
});

test("timeout aborts its response and requests native cleanup without retry", async () => {
  let controls = 0;
  const service = createOrvletEngineRelevanceOperations(engine, {
    timeoutMs: 20,
    fetch: async (url, init) => {
      if (String(url).includes("/mtplx/cancel/")) {
        controls++;
        return json({
          ok: false,
          cancelled: false,
          active_requests: 0,
          request_id: String(url).split("/").at(-1),
        });
      }
      return await new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
      );
    },
  });
  const keepAlive = delay(40);
  await assert.rejects(service.rankOrvletEngineDocuments(input()), /timed out/);
  await keepAlive;
  assert.equal(controls, 1);
});

test("checkpoint selection persists through the canonical schema and clearing preserves unrelated settings", () => {
  const patch = appSettingsPatchSchema.parse({ orvletRerankModel: input().model });
  const stored = appSettingsSchema.parse({
    ...patch,
    autoCompactThresholdPercent: 75,
    orvletImageModel: "image",
  });
  assert.equal(stored.orvletRerankModel, input().model);
  const clear = appSettingsPatchSchema.parse({ orvletRerankModel: "" });
  const cleared = appSettingsSchema.parse({ ...stored, ...clear });
  assert.equal(cleared.orvletRerankModel, undefined);
  assert.equal(cleared.orvletImageModel, "image");
  assert.equal(cleared.autoCompactThresholdPercent, 75);
  assert.equal(
    appSettingsPatchSchema.safeParse({ orvletRerankModel: "bert-reranker:relative" }).success,
    false,
  );
});

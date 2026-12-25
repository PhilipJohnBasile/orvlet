// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getEventListeners } from "node:events";
import test from "node:test";
import { OrvletSystemOneClient, OrvletSystemOneError, choice, noul, score } from "../src/index.ts";
import {
  decodeSystemOneResult,
  encodeSystemOneRequest,
  type SystemOneRequest,
  type SystemOneQuestions,
} from "../src/system-one.ts";

const request = {
  model: "local-test",
  state: { issue: "Checkout fails" },
  questions: {
    team: choice("Who should investigate?", { engineering: "Software faults", support: null }),
    urgent: noul("Is the outage active?"),
    impact: score("How severe?", ["minor", "blocking"]),
  },
};
const concentration = 1 + (0.8 * Math.log(0.8) + 0.2 * Math.log(0.2)) / Math.log(2);
const reply = () => ({
  model: "resolved-local-test",
  answers: {
    team: {
      type: "choice",
      choice: "engineering",
      probabilities: { engineering: 0.8, support: 0.2 },
      confidence: concentration,
    },
    urgent: { type: "noul", noul: 0.7 },
    impact: {
      type: "score",
      score: 0.8,
      legend: { "0": "minor", "1": "blocking" },
      probabilities: { "0": 0.2, "1": 0.8 },
      confidence: concentration,
    },
  },
  usage: { input_tokens: 123, output_tokens: 45 },
  orvlet: {
    method: "exhaustive_constrained_sequence",
    calibration: "uncalibrated",
    generations: 6,
  },
});
async function endpoint(
  t: test.TestContext,
  respond: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const server = createServer(respond);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
const rejects = (operation: () => unknown, code: string) =>
  assert.throws(operation, (e) => e instanceof OrvletSystemOneError && e.code === code);

test("named choice, yes/no and score builders retain typed keys and wire shapes", () => {
  const result = decodeSystemOneResult(reply(), request);
  const typedChoice: "engineering" | "support" = result.answers.team.choice;
  assert.equal(typedChoice, "engineering");
  assert.equal(result.answers.urgent.noul, 0.7);
  assert.equal(result.answers.impact.score, 0.8);
  assert.equal(result.orvlet?.calibration, "uncalibrated");
  assert.deepEqual(JSON.parse(encodeSystemOneRequest(request)), request);
});
test("inline image decisions preserve the wire snapshot and validate the context receipt", () => {
  const url = "data:image/png;base64," + Buffer.alloc(80 * 1024).toString("base64");
  const images = [url, { url: "data:image/jpeg;base64,AAAA", detail: "low" as const }];
  const imageRequest = { ...request, images };
  const body = encodeSystemOneRequest(imageRequest);
  assert.ok(Buffer.byteLength(body) > 64 * 1024);
  assert.deepEqual(JSON.parse(body), imageRequest);
  const response = { ...reply(), orvlet: { ...reply().orvlet, image_count: 2 } };
  assert.equal(decodeSystemOneResult(response, imageRequest).orvlet?.image_count, 2);
  rejects(() => decodeSystemOneResult(reply(), imageRequest), "invalid_response");
  rejects(() => decodeSystemOneResult({ ...response, orvlet: { ...response.orvlet, image_count: 1 } }, imageRequest), "invalid_response");
  rejects(() => encodeSystemOneRequest({ ...imageRequest, state: "x".repeat(64 * 1024) }), "invalid_request");
});
test("the 64 KiB bound charges image headers, details and container bytes", () => {
  const data = Buffer.alloc(80 * 1024).toString("base64");
  const images = [{ url: "data:image/png;base64," + data, detail: "low" as const }];
  const base = { ...request, state: "", images };
  const overhead = Buffer.byteLength(JSON.stringify(base), "utf8") - data.length;
  const exact = { ...base, state: "x".repeat(64 * 1024 - overhead) };
  const body = encodeSystemOneRequest(exact);
  assert.equal(Buffer.byteLength(body, "utf8") - data.length, 64 * 1024);
  rejects(() => encodeSystemOneRequest({ ...exact, state: exact.state + "x" }), "invalid_request");
});
test("unsupported image shapes and limits refuse before HTTP", () => {
  for (const images of [
    [], null, ["https://example.invalid/x.png"], ["file:///tmp/x.png"],
    ["data:image/svg+xml;base64,AAAA"], ["data:image/png;base64,AAA"],
    [{ url: "data:image/png;base64,AAAA", detail: "invalid" }],
    [{ url: "data:image/png;base64,AAAA", token: "unused" }],
    Array.from({ length: 17 }, () => "data:image/png;base64,AAAA"),
    ["data:image/png;base64," + Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64")],
    Array.from({ length: 3 }, () => "data:image/png;base64," + Buffer.alloc(9 * 1024 * 1024).toString("base64")),
  ]) rejects(() => encodeSystemOneRequest({ ...request, images } as unknown as SystemOneRequest<SystemOneQuestions>), "invalid_request");
  rejects(() => encodeSystemOneRequest({ ...request, images: ["data:image/png;base64,AAAA"], scoring: "batched_candidate_logits" }), "invalid_request");
});
test("invalid request shapes and UTF-8 byte limits fail before HTTP", () => {
  const bad = [
    { ...request, model: " " },
    { ...request, state: 7 },
    { ...request, questions: {} },
    {
      ...request,
      questions: { bad: { type: "choice", instructions: "x", criteria: { one: null } } },
    },
    {
      ...request,
      questions: { bad: { type: "noul", instructions: "x", criteria: { yes: "yes" } } },
    },
    { ...request, questions: { bad: { type: "score", instructions: "x", criteria: ["one", 2] } } },
    { ...request, stream: true },
    { ...request, state: "é".repeat(33000) },
    { ...request, questions: JSON.parse('{"__proto__":{"type":"noul","instructions":"x"}}') },
    {
      ...request,
      questions: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), noul("x")])),
    },
  ];
  for (const r of bad)
    rejects(
      () => encodeSystemOneRequest(r as SystemOneRequest<SystemOneQuestions>),
      "invalid_request",
    );
  let deep: unknown = "leaf";
  for (let i = 0; i < 65; i++) deep = [deep];
  rejects(
    () =>
      encodeSystemOneRequest({ ...request, state: deep } as SystemOneRequest<SystemOneQuestions>),
    "invalid_request",
  );
});
test("response validation rejects unknown labels, wrong argmax and malformed evidence", () => {
  for (const mutate of [
    (r: ReturnType<typeof reply>) => {
      r.answers.team.choice = "support";
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.team.probabilities.support = -0.2;
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.team.probabilities.support = 0.8;
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.urgent.noul = 1.01;
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.impact.score = 1;
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.impact.legend["0"] = "wrong";
    },
    (r: ReturnType<typeof reply>) => {
      r.answers.team.confidence = 0.8;
    },
    (r: ReturnType<typeof reply>) => {
      r.usage.output_tokens = 1.1;
    },
  ]) {
    const r = reply();
    mutate(r);
    rejects(() => decodeSystemOneResult(r, request), "invalid_response");
  }
  const r = reply();
  delete (r.answers as Record<string, unknown>).urgent;
  rejects(() => decodeSystemOneResult(r, request), "invalid_response");
});
test("compatible endpoints without Orvlet metadata make no calibration claim", () => {
  const r = reply();
  delete (r as { orvlet?: unknown }).orvlet;
  r.answers.team.confidence = 0.95;
  assert.equal(decodeSystemOneResult(r, request).orvlet, undefined);
});
test("choice ties select the first requested label", () => {
  const r = reply();
  r.answers.team.probabilities = { engineering: 0.5, support: 0.5 };
  r.answers.team.confidence = 0;
  assert.equal(decodeSystemOneResult(r, request).answers.team.choice, "engineering");
  r.answers.team.choice = "support";
  rejects(() => decodeSystemOneResult(r, request), "invalid_response");
});
test("HTTP client sends one explicit model request and token, validates the result", async (t) => {
  let calls = 0;
  const url = await endpoint(t, (req, res) => {
    calls++;
    assert.equal(req.url, "/v1/systemone");
    assert.equal(req.headers.authorization, "Bearer test-token");
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      assert.deepEqual(JSON.parse(body), request);
      res.end(JSON.stringify(reply()));
    });
  });
  const client = new OrvletSystemOneClient({ url, token: "test-token" });
  assert.equal((await client.evaluate(request)).answers.team.choice, "engineering");
  assert.equal(calls, 1);
});
test("request snapshot is not changed by caller mutation during inference", async (t) => {
  const changed = structuredClone(request);
  const url = await endpoint(t, (_req, res) => {
    changed.questions.team.criteria = {
      other: "wrong",
      support: null,
    } as typeof changed.questions.team.criteria;
    res.end(JSON.stringify(reply()));
  });
  assert.equal(
    (await new OrvletSystemOneClient({ url }).evaluate(changed)).answers.team.choice,
    "engineering",
  );
});
test("endpoint policy refuses plaintext remote, embedded secrets and redirected calls", async (t) => {
  for (const url of [
    "http://example.com",
    "https://user:pass@example.com",
    "https://example.com/?key=x",
    "https://example.com/path",
    "https://example.com/#token",
  ]) {
    rejects(() => new OrvletSystemOneClient({ url }), "invalid_endpoint");
  }
  let targetCalls = 0;
  const target = await endpoint(t, (_req, res) => {
    targetCalls++;
    res.end(JSON.stringify(reply()));
  });
  const url = await endpoint(t, (_req, res) => {
    res.writeHead(302, { location: target });
    res.end();
  });
  await assert.rejects(
    new OrvletSystemOneClient({ url, token: "secret" }).evaluate(request),
    (e) => e instanceof OrvletSystemOneError && e.code === "redirect_refused",
  );
  assert.equal(targetCalls, 0);
});
test("failed endpoint receives no retry and private provider text is not echoed", async (t) => {
  let calls = 0;
  const url = await endpoint(t, (_req, res) => {
    calls++;
    res.writeHead(503);
    res.end(JSON.stringify({ error: "private request text" }));
  });
  await assert.rejects(
    new OrvletSystemOneClient({ url }).evaluate(request),
    (e) => e instanceof OrvletSystemOneError && e.status === 503 && !e.message.includes("private"),
  );
  assert.equal(calls, 1);
});
test("oversized and truncated replies fail without returning partial decisions", async (t) => {
  const large = await endpoint(t, (_req, res) => {
    res.end(" ".repeat(256 * 1024 + 1));
  });
  await assert.rejects(
    new OrvletSystemOneClient({ url: large }).evaluate(request),
    (e) => e instanceof OrvletSystemOneError && e.code === "response_too_large",
  );
  const truncated = await endpoint(t, (_req, res) => {
    res.end('{"answers":');
  });
  await assert.rejects(
    new OrvletSystemOneClient({ url: truncated }).evaluate(request),
    (e) => e instanceof OrvletSystemOneError && e.code === "invalid_response",
  );
});
test("abort and timeout cancel pending calls; pre-abort sends no request", async (t) => {
  let calls = 0;
  const url = await endpoint(t, () => {
    calls++;
  });
  const client = new OrvletSystemOneClient({ url, timeoutMs: 30 });
  await assert.rejects(
    client.evaluate(request),
    (e) => e instanceof Error && e.name === "TimeoutError",
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    client.evaluate(request, { signal: controller.signal }),
    (e) => e instanceof Error && e.name === "AbortError",
  );
  assert.equal(calls, 1);
});
test("caller cancellation works without AbortSignal.any and removes forwarded listeners", async (t) => {
  const original = AbortSignal.any;
  Reflect.set(AbortSignal, "any", undefined);
  t.after(() => {
    Reflect.set(AbortSignal, "any", original);
  });
  let calls = 0;
  let notify!: () => void;
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const url = await endpoint(t, (_req, res) => {
    calls++;
    if (calls === 1) notify();
    else res.end(JSON.stringify(reply()));
  });
  const client = new OrvletSystemOneClient({ url });
  const controller = new AbortController();
  const rejected = assert.rejects(
    client.evaluate(request, { signal: controller.signal }),
    (e) => e instanceof Error && e.name === "AbortError",
  );
  await started;
  controller.abort();
  await rejected;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const success = new AbortController();
  await client.evaluate(request, { signal: success.signal });
  assert.equal(getEventListeners(success.signal, "abort").length, 0);
  assert.equal(calls, 2);
});

const batchedRequest = { ...request, scoring: "batched_candidate_logits" as const };
const batchedReply = () => ({
  ...reply(),
  usage: { input_tokens: 30, output_tokens: 0 },
  orvlet: {
    method: "batched_candidate_logits",
    calibration: "uncalibrated",
    generations: 0,
    prompt_revision: "orvlet-systemone-labels-v1",
    temperature: 1,
    compute_precision: "mlx_float32_floating_parameters",
    compute: {
      shared_prefill_tokens: 10,
      question_tokens: 18,
      padding_tokens: 2,
      forward_calls: 2,
      batch_rows: 3,
      candidate_logits: 6,
    },
  },
});
test("explicit native batching preserves compute and precision receipts", () => {
  assert.deepEqual(JSON.parse(encodeSystemOneRequest(batchedRequest)), batchedRequest);
  const decoded = decodeSystemOneResult(batchedReply(), batchedRequest);
  assert.equal(decoded.orvlet?.compute?.batch_rows, 3);
  assert.equal(decoded.orvlet?.compute_precision, "mlx_float32_floating_parameters");
  const gguf = batchedReply();
  gguf.orvlet.compute_precision = "gguf_native";
  assert.equal(
    decodeSystemOneResult(gguf, batchedRequest).orvlet?.compute_precision,
    "gguf_native",
  );
});
test("unsupported scoring modes fail before HTTP and batching cannot silently fall back", () => {
  rejects(
    () => encodeSystemOneRequest({ ...request, scoring: "automatic" } as never),
    "invalid_request",
  );
  rejects(() => decodeSystemOneResult(reply(), batchedRequest), "invalid_response");
  const missing = batchedReply();
  delete (missing as { orvlet?: unknown }).orvlet;
  rejects(() => decodeSystemOneResult(missing, batchedRequest), "invalid_response");
});
test("batch receipts reject inconsistent physical tokens, rows, candidates, precision and prompt", () => {
  const changes: Array<(r: ReturnType<typeof batchedReply>) => void> = [
    (r) => {
      r.orvlet.compute.question_tokens++;
    },
    (r) => {
      r.orvlet.compute.padding_tokens = -1;
    },
    (r) => {
      r.orvlet.compute.shared_prefill_tokens = 0.5;
    },
    (r) => {
      r.orvlet.compute.forward_calls = 0;
    },
    (r) => {
      r.orvlet.compute.batch_rows = 4;
    },
    (r) => {
      r.orvlet.compute.batch_rows = 0;
    },
    (r) => {
      r.orvlet.compute.candidate_logits = 7;
    },
    (r) => {
      r.orvlet.generations = 1;
    },
    (r) => {
      r.usage.output_tokens = 1;
    },
    (r) => {
      r.orvlet.temperature = 2;
    },
    (r) => {
      r.orvlet.prompt_revision = "unknown";
    },
    (r) => {
      r.orvlet.compute_precision = "unknown";
    },
    (r) => {
      delete (r.orvlet as { compute?: unknown }).compute;
    },
    (r) => {
      delete (r.orvlet as { compute_precision?: unknown }).compute_precision;
    },
    (r) => {
      r.orvlet.compute.candidate_logits = Number.MAX_SAFE_INTEGER + 1;
    },
    (r) => {
      r.answers.team.confidence = 0.8;
    },
  ];
  for (const mutate of changes) {
    const r = batchedReply();
    mutate(r);
    rejects(() => decodeSystemOneResult(r, batchedRequest), "invalid_response");
  }
});
test("provided compute counters are validated even for unknown compatible scoring methods", () => {
  const r = batchedReply();
  r.orvlet.method = "external_method";
  r.answers.team.confidence = 0.95;
  assert.equal(decodeSystemOneResult(r, request).orvlet?.method, "external_method");
  r.orvlet.compute.forward_calls = NaN;
  rejects(() => decodeSystemOneResult(r, request), "invalid_response");
});
test("HTTP batching sends the explicit mode once and refuses a generation-only response", async (t) => {
  let calls = 0;
  const url = await endpoint(t, (req, res) => {
    calls++;
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      assert.equal(JSON.parse(body).scoring, "batched_candidate_logits");
      res.end(JSON.stringify(calls === 1 ? batchedReply() : reply()));
    });
  });
  const client = new OrvletSystemOneClient({ url });
  assert.equal((await client.evaluate(batchedRequest)).usage.output_tokens, 0);
  await assert.rejects(
    client.evaluate(batchedRequest),
    (e) => e instanceof OrvletSystemOneError && e.code === "invalid_response",
  );
  assert.equal(calls, 2);
});

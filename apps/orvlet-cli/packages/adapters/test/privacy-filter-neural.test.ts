// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/privacy-filter-neural.test.ts
// The privacy filter's optional neural lane in the filter executor (specs/privacy-filter.md, "Neural
// detection"), with a scripted detector: spans are masked with the deterministic ones, each text is
// looked at once, a failing detector falls back to the deterministic detectors and reports it, a text
// that was not looked at is looked at again later (with the explicit opt-out requireDetection: false), the engine detector's request and chunking, and the
// provider policy.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext, type ModelInputMessage, type ModelPrivacyNeuralReport } from "@orvlet/contracts";
import { resolvePrivacyFilterPolicy } from "@orvlet/provider";
import type { NeuralSpan } from "@orvlet/shared/privacy-filter";
import { withPrivacyFilter } from "../src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../src/model/privacy-filter-store.ts";
import { createOrvletEngineNeuralDetector, type PrivacyNeuralDetector } from "../src/model/privacy-neural-detector.ts";
import type { ModelExecutionRequest, ModelExecutor } from "../src/model/model.ts";

function spansOf(text: string, value: string, category: NeuralSpan["category"] = "person"): NeuralSpan[] {
  const start = text.indexOf(value);
  return start < 0 ? [] : [{ start, end: start + value.length, value, category, score: 0.9, entity: "PERSON" }];
}

function setup(detector: PrivacyNeuralDetector) {
  const sent: string[] = [];
  const executor: ModelExecutor = {
    async generateText(request) {
      sent.push(JSON.stringify(request.messages));
      return { text: "Hello [PERSON_1]", finishReason: "stop", usage: {} };
    },
    async *streamText() {},
  };
  const reports: ModelPrivacyNeuralReport[] = [];
  const filter = withPrivacyFilter(executor, { categories: ["email"], terms: [], neural: { detector, requireDetection: false } }, new PrivacyFilterTaskStore());
  const call = (messages: ModelInputMessage[]) =>
    runWithModelInvocationContext({ privacyFilter: { sessionId: "s1", reportNeural: (report) => reports.push(report) } }, () =>
      filter.generateText({ messages, options: { maxOutputTokens: 64, reasoningLevel: "default" } } as ModelExecutionRequest),
    );
  return { sent, reports, call };
}

test("neural spans are masked with the deterministic ones and each text is looked at once", async () => {
  const seen: string[][] = [];
  const { sent, reports, call } = setup({
    async detect(texts) {
      seen.push([...texts]);
      return texts.map((text) => spansOf(text, "Dana Whitfield"));
    },
  });
  const first = { role: "user" as const, content: "Mail Dana Whitfield at dana@example.com" };
  const answer = await call([first]);
  assert.equal(sent[0], JSON.stringify([{ role: "user", content: "Mail [PERSON_1] at [EMAIL_1]" }]));
  assert.equal(answer.text, "Hello Dana Whitfield");
  await call([first, { role: "user", content: "And Dana Whitfield again" }]);
  assert.deepEqual(seen, [["Mail Dana Whitfield at dana@example.com"], ["And Dana Whitfield again"]], "a text already looked at is not sent to the model again");
  assert.match(sent[1]!, /And \[PERSON_1\] again/u);
  assert.deepEqual(reports.map((report) => report.status), ["ran", "ran"]);
});

test("a failing detector falls back to the deterministic detectors, reports it, and retries the text later", async () => {
  let fail = true;
  const { sent, reports, call } = setup({
    async detect(texts) {
      if (fail) throw new Error("The Orvlet Engine is not available to this task.");
      return texts.map((text) => spansOf(text, "Dana Whitfield"));
    },
  });
  const message = { role: "user" as const, content: "Mail Dana Whitfield at dana@example.com" };
  await call([message]);
  assert.equal(sent[0], JSON.stringify([{ role: "user", content: "Mail Dana Whitfield at [EMAIL_1]" }]), "deterministic masking still applies");
  assert.deepEqual(reports[0], { status: "unavailable", reason: "The Orvlet Engine is not available to this task." });
  fail = false;
  await call([message]);
  assert.equal(sent[1], JSON.stringify([{ role: "user", content: "Mail [PERSON_1] at [EMAIL_1]" }]), "the text was not cached as checked");
  assert.equal(reports[1]?.status, "ran");
});

test("the engine detector sends token-classify requests and cuts long text into windows", async () => {
  const bodies: Array<{ model: string; task: string; text: string }> = [];
  const detector = createOrvletEngineNeuralDetector({
    checkpoint: "/models/pii",
    categories: ["person"],
    minScore: 0.5,
    chunkChars: 40,
    resolveEndpoint: async () => ({ baseUrl: "http://127.0.0.1:9/v1", headers: { authorization: "Bearer k" } }),
    transport: async (url, init) => {
      assert.equal(String(url), "http://127.0.0.1:9/v1/encoder/predict");
      assert.equal((init!.headers as Record<string, string>).authorization, "Bearer k");
      const body = JSON.parse(String(init?.body)) as { model: string; task: string; text: string };
      bodies.push(body);
      const words = body.text.trim().split(/\s+/u).filter(Boolean);
      const tokens = ["[CLS]", ...words.map((word) => word.toLowerCase()), "[SEP]"];
      const labels = tokens.map((token) => (token === "dana" ? "B-PERSON" : token === "whitfield" ? "I-PERSON" : "O"));
      return new Response(JSON.stringify({
        task: "token-classify",
        input_ids: tokens.map((_, index) => index),
        predictions: tokens.map((token, position) => ({ position, token, special: token.startsWith("["), label: labels[position], probability: 0.9 })),
      }));
    },
  });
  const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa Dana Whitfield";
  const [spans] = await detector.detect([text]);
  assert.ok(bodies.length >= 2, "the text was cut into windows");
  assert.ok(bodies.every((body) => body.model === "bert-task:/models/pii" && body.task === "token-classify"));
  assert.deepEqual(spans?.map((span) => [span.value, text.slice(span.start, span.end)]), [["Dana Whitfield", "Dana Whitfield"]]);
  await assert.rejects(
    createOrvletEngineNeuralDetector({ checkpoint: "/m", categories: ["person"], minScore: 0.5, resolveEndpoint: async () => undefined }).detect(["x"]),
    /not available to this task/u,
  );
});

test("the provider policy offers the lane only when turned on with a folder, with default categories", () => {
  const api = (neural: unknown) => ({ baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, categories: ["email"], neural } as never });
  assert.equal(resolvePrivacyFilterPolicy(api(undefined)).neural, undefined);
  assert.equal(resolvePrivacyFilterPolicy(api({ enabled: false, checkpoint: "/m" })).neural, undefined);
  assert.deepEqual(resolvePrivacyFilterPolicy(api({ enabled: true, checkpoint: "/m" })).neural, {
    checkpoint: "/m",
    categories: ["person", "location", "organization"],
    minScore: 0.6,
    requireDetection: true,
  }, "an existing lane without requireDetection fails closed");
  assert.equal(resolvePrivacyFilterPolicy(api({ enabled: true, checkpoint: "/m", requireDetection: null })).neural?.requireDetection, true);
  assert.equal(resolvePrivacyFilterPolicy(api({ enabled: true, checkpoint: "/m", requireDetection: false })).neural?.requireDetection, false, "only an explicit false opts out");
  const only = resolvePrivacyFilterPolicy({ baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, categories: [], neural: { enabled: true, checkpoint: "/m", categories: ["id_number"], minScore: 0.8 } } as never });
  assert.equal(only.active, true, "the lane alone keeps the filter active");
  assert.deepEqual(only.neural?.categories, ["id_number"]);
  assert.equal(resolvePrivacyFilterPolicy({ baseUrl: "http://127.0.0.1:1234/v1", privacyFilter: { enabled: true, neural: { enabled: true, checkpoint: "/m" } } as never }).active, false, "a local endpoint is never filtered");
});

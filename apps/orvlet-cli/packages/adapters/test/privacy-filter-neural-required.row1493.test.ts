// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/privacy-filter-neural-required.row1493.test.ts
// specs/privacy-filter.md, "Failure: don't send": by default (requireDetection absent or true) the filter
// executor refuses a request whose neural lane cannot run, before the provider transport sees anything,
// with a non-retryable English error; the lane reports unavailable; a later request tries the classifier
// again; only the explicit opt-out requireDetection: false keeps the deterministic fallback.
import assert from "node:assert/strict";
import test from "node:test";
import { ModelProtocolError, runWithModelInvocationContext, type ModelInputMessage, type ModelPrivacyNeuralReport } from "@orvlet/contracts";
import { withPrivacyFilter } from "../src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../src/model/privacy-filter-store.ts";
import type { PrivacyNeuralDetector } from "../src/model/privacy-neural-detector.ts";
import type { ModelExecutionRequest, ModelExecutor } from "../src/model/model.ts";

function setup(detector: PrivacyNeuralDetector, requireDetection: boolean | undefined) {
  const sent: string[] = [];
  const executor: ModelExecutor = {
    async generateText(request) {
      sent.push(JSON.stringify(request.messages));
      return { text: "ok", finishReason: "stop", usage: {} };
    },
    streamText(request) {
      sent.push(JSON.stringify(request.messages));
      return (async function* () {})();
    },
  };
  const reports: ModelPrivacyNeuralReport[] = [];
  const filter = withPrivacyFilter(executor, { categories: ["email"], terms: [], neural: { detector, ...(requireDetection === undefined ? {} : { requireDetection }) } }, new PrivacyFilterTaskStore());
  const run = <T>(fn: () => Promise<T>) =>
    runWithModelInvocationContext({ privacyFilter: { sessionId: "s1", reportNeural: (report) => reports.push(report) } }, fn);
  const request = (messages: ModelInputMessage[]) => ({ messages, options: { maxOutputTokens: 64, reasoningLevel: "default" } }) as ModelExecutionRequest;
  return {
    sent,
    reports,
    generate: (messages: ModelInputMessage[]) => run(() => filter.generateText(request(messages))),
    stream: (messages: ModelInputMessage[]) =>
      run(async () => {
        for await (const _event of filter.streamText(request(messages))) {
          // drain
        }
      }),
  };
}

const MESSAGE = { role: "user" as const, content: "Mail Dana Whitfield at dana@example.com" };

for (const [label, requireDetection] of [["by default (no requireDetection)", undefined], ["with requireDetection: true", true]] as const) {
test(`${label} a request whose lane cannot run is refused and nothing is sent`, async () => {
  let fail = true;
  const { sent, reports, generate, stream } = setup(
    {
      async detect(texts) {
        if (fail) throw new Error("The Orvlet Engine is not available: did not start");
        return texts.map((text) => {
          const start = text.indexOf("Dana Whitfield");
          return start < 0 ? [] : [{ start, end: start + 14, value: "Dana Whitfield", category: "person" as const, score: 0.9, entity: "PERSON" }];
        });
      },
    },
    requireDetection,
  );
  for (const call of [generate, stream]) {
    await assert.rejects(call([MESSAGE]), (error: unknown) => {
      assert.ok(error instanceof ModelProtocolError);
      assert.match(error.message, /^Privacy filter: names, places and other identifiers could not be checked on this Mac \(The Orvlet Engine is not available: did not start\), so nothing was sent\./u);
      assert.match(error.message, /turn off "Don't send if names can't be detected"/u);
      assert.equal(error.context?.retryable, false, "not retried");
      return true;
    });
  }
  assert.deepEqual(sent, [], "the provider transport saw nothing");
  assert.deepEqual(reports.map((report) => report.status), ["unavailable", "unavailable"]);
  fail = false;
  await generate([MESSAGE]);
  assert.deepEqual(sent, [JSON.stringify([{ role: "user", content: "Mail [PERSON_1] at [EMAIL_1]" }])], "the text was not cached as checked; the next request ran the lane");
});
}

test("only requireDetection: false keeps the deterministic fallback", async () => {
  const { sent, reports, generate } = setup({ async detect() { throw new Error("down"); } }, false);
  await generate([MESSAGE]);
  assert.deepEqual(sent, [JSON.stringify([{ role: "user", content: "Mail Dana Whitfield at [EMAIL_1]" }])]);
  assert.deepEqual(reports, [{ status: "unavailable", reason: "down" }]);
});

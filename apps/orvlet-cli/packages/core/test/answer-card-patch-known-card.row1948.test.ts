// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/answer-card-patch-known-card.row1948.test.ts
// Row 1948 (specs/intelligent-answers.md, "Revision"): a patch to a card this session showed is checked against that
// card in the handler, so a path that does not exist reaches the model as a refusal and not as "shown".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { answerCardToolEntry, forgetShownAnswerCards } from "../src/tool/handlers/answer-card.ts";

const [shopping] = readFileSync(new URL("../../../../../tests/fixtures/answer-tools.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const run = (input: unknown, sessionId = "s1") => answerCardToolEntry.handler(input as never, { workspaceRoot: undefined, sessionId } as never) as Promise<unknown>;
const patch = (ops: unknown[], card = String(shopping!.id)) => ({ patch: { card, ops } });

test("a patch to a shown card with a path that does not exist is refused with the field path", async () => {
  forgetShownAnswerCards();
  await run({ card: shopping });
  await assert.rejects(run(patch([{ op: "replace", path: "root.nothing.deeper", value: "x" }])), /The patch was not applied: ops\.0\.path: no field "nothing" at root/u);
});

test("a patch that fits the shown card is accepted and later patches see its result", async () => {
  forgetShownAnswerCards();
  await run({ card: shopping });
  assert.deepEqual(await run(patch([{ op: "replace", path: "title", value: "Revised title" }])), { status: "shown", type: "patch", id: shopping!.id });
  await assert.rejects(run(patch([{ op: "replace", path: "id", value: "other" }])), /cannot change "id"/u);
});

test("a card this process did not show, or another session's card, is checked for shape only", async () => {
  forgetShownAnswerCards();
  await run({ card: shopping }, "s1");
  const unknownPath = patch([{ op: "replace", path: "root.nothing.deeper", value: "x" }]);
  assert.deepEqual(await run(unknownPath, "s2"), { status: "shown", type: "patch", id: shopping!.id });
  assert.deepEqual(await run(patch([{ op: "replace", path: "title", value: "x" }], "from-a-fence")), { status: "shown", type: "patch", id: "from-a-fence" });
});

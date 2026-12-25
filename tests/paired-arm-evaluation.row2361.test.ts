// Run with: pnpm exec tsx --test tests/paired-arm-evaluation.row2361.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { evaluatePairedArms, evaluatePairedArmsByHash, renderPairedArmReport, sha256Hex, taskPromptSha256, type ArmTaskRunner } from "../packages/shared/src/paired-arm-evaluation.ts";

const runner: ArmTaskRunner = async (task, arm) => {
  // Task "drift" gives the route arm a different first prompt: it must be excluded, not compared.
  const prompt = task === "drift" && arm === "route" ? "different bytes" : `prompt for ${task}`;
  const passed =
    task === "fixed-by-route" ? arm === "route" || arm === "full" :
    task === "broken-by-full" ? arm !== "full" :
    task === "always" ? true :
    false;
  return { firstPrompt: prompt, passed };
};

test("arms are compared pairwise on byte-comparable tasks only, with hashes and no prompt text", async () => {
  const report = await evaluatePairedArms(["fixed-by-route", "broken-by-full", "always", "never", "drift"], runner);
  assert.deepEqual(report.excluded, ["drift"]);
  const by = Object.fromEntries(report.differences.map((entry) => [entry.arm, entry]));
  assert.deepEqual([by.shadow!.wins, by.shadow!.losses, by.shadow!.ties, by.shadow!.delta], [0, 0, 4, 0]);
  assert.deepEqual([by.route!.wins, by.route!.losses, by.route!.ties, by.route!.delta], [1, 0, 3, 1]);
  assert.deepEqual([by.full!.wins, by.full!.losses, by.full!.ties, by.full!.delta], [1, 1, 2, 0]);
  assert.equal(report.tasks[0]!.promptSha256.static, sha256Hex("prompt for fixed-by-route"));
  assert.ok(!JSON.stringify(report).includes("prompt for"), "no prompt text in the report");
  assert.match(renderPairedArmReport(report), /route vs static: 1 better, 0 worse, 3 equal/u);
  await assert.rejects(evaluatePairedArms(["a", "a"], runner), /unique/u);
});

test("a hash-only runner produces the same report without holding prompt text", async () => {
  const report = await evaluatePairedArmsByHash(["fixed-by-route", "drift"], async (task, arm) => ({
    firstPromptSha256: sha256Hex(task === "drift" && arm === "route" ? "different bytes" : `prompt for ${task}`),
    passed: task === "fixed-by-route" && (arm === "route" || arm === "full"),
  }));
  assert.deepEqual(report.excluded, ["drift"]);
  const route = report.differences.find((entry) => entry.arm === "route")!;
  assert.deepEqual([route.wins, route.losses, route.ties, route.delta], [1, 0, 0, 1]);
  assert.equal(report.tasks[0]!.promptSha256.static, sha256Hex("prompt for fixed-by-route"));
  assert.doesNotMatch(JSON.stringify(report), /prompt for/u);
});

test("the task prompt hash ignores the warm-up turn and a differently worded assistant reply", async () => {
  const tools = [{ type: "function", function: { name: "Read", description: "Read a file", parameters: { type: "object" } } }];
  const shared = { model: "local/large-model", tools };
  const staticPrompt = taskPromptSha256({ ...shared, messages: [
    { role: "system", content: "date 2026-11-09" },
    { role: "user", content: "<system-reminder>tools</system-reminder>" },
    { role: "user", content: "Reply with the single word OK." },
    { role: "assistant", content: "OK" },
    { role: "user", content: "task bytes" },
  ] });
  const shadowPrompt = taskPromptSha256({ ...shared, messages: [
    { role: "user", content: "<system-reminder>tools</system-reminder>" },
    { role: "user", content: "Reply with the single word OK." },
    { role: "assistant", content: "Done." },
    { role: "user", content: "task bytes" },
  ] });
  assert.equal(staticPrompt, shadowPrompt, "warm-up wording is not part of the task prompt");
  assert.notEqual(staticPrompt, taskPromptSha256({ ...shared, messages: [{ role: "user", content: "other task" }] }));
  assert.notEqual(staticPrompt, taskPromptSha256({ ...shared, model: "local/small-model", messages: [{ role: "user", content: "task bytes" }] }));
  assert.notEqual(staticPrompt, taskPromptSha256({ model: "local/large-model", tools: [], messages: [{ role: "user", content: "task bytes" }] }));
});

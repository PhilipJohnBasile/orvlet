import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTitleRequest, parseGeneratedTitle, regenerateTaskTitle, resolveTitleInstructions, isRegeneratingTitle, type TitleRegenerationDeps } from "../src/v4/taskTitleRegeneration.js";

test("row 3144: instructions resolve project first, bounded, and reach the system prompt", () => {
  assert.equal(resolveTitleInstructions({ device: " Keep it short ", project: "" }), "Keep it short");
  assert.equal(resolveTitleInstructions({ device: "global", project: "Start with the ticket id" }), "Start with the ticket id");
  assert.equal(resolveTitleInstructions({ device: "x".repeat(900) }).length, 500);
  const request = buildTitleRequest({ digest: "user: fix login", instructions: "Start with the ticket id" });
  assert.match(request.system, /title instructions/u);
  assert.match(request.system, /Start with the ticket id/u);
  assert.doesNotMatch(buildTitleRequest({ digest: "d", instructions: "" }).system, /title instructions/u);
});

test("row 3144: the answer becomes one clean title", () => {
  assert.equal(parseGeneratedTitle('{"title":"Fix login redirect"}'), "Fix login redirect");
  assert.equal(parseGeneratedTitle('"ABC-12 Fix login."\nExtra words'), "ABC-12 Fix login");
  assert.equal(parseGeneratedTitle("Title: Tidy the build"), "Tidy the build");
  assert.equal(parseGeneratedTitle("   "), null);
  assert.ok((parseGeneratedTitle("w".repeat(200)) ?? "").length <= 80);
});

test("row 3144: regenerating reads the task, asks its model with the instructions, renames, and refuses a second run", async () => {
  const calls: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const deps: TitleRegenerationDeps = {
    async readSession() {
      return {
        session: { title: "Old title" },
        settings: { model: { current: { providerId: "p", modelId: "m" } as never } },
        messages: [{ info: { id: "1", role: "user" }, parts: [{ type: "text", text: "Please fix the login bug" }] }] as never,
      };
    },
    async generateWorkspaceText(params) {
      calls.push(params.messages[0]!.content);
      await gate;
      return { text: "ABC-1 Fix login bug" };
    },
    async renameTask(taskId, title) {
      calls.push(`rename:${taskId}:${title}`);
    },
    notify: (message) => calls.push(`notify:${message}`),
  };
  const target = { workspacePath: "/w", sessionId: "t1", taskKey: "/w:t1" };
  const first = regenerateTaskTitle(deps, target, "Start with the ticket id");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(isRegeneratingTitle("/w:t1"), true);
  assert.equal(await regenerateTaskTitle(deps, target, ""), "refused");
  release();
  assert.equal(await first, "renamed");
  assert.equal(isRegeneratingTitle("/w:t1"), false);
  assert.match(calls[0]!, /Start with the ticket id/u);
  assert.ok(calls.includes("rename:t1:ABC-1 Fix login bug"));
});

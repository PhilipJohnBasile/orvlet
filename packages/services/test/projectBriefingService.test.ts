import assert from "node:assert/strict";
import test from "node:test";
import { createProjectBriefingService, type ProjectBriefingPorts } from "../src/project-briefing/projectBriefingService.js";

test("briefings separate identical remote paths, use only requested models, and preserve facts after a summary failure", async () => {
  const saved = new Map<string, number>();
  const scopes: unknown[] = [];
  const generations: unknown[] = [];
  const ports: ProjectBriefingPorts = {
    git: async () => ({ code: 1, stdout: "" }),
    store: { lastBriefingAt: async (key) => saved.get(key), recordBriefing: async (key, at) => { saved.set(key, at); } },
    tasks: { list: async (scope) => { scopes.push(scope); return []; }, messages: async () => [] },
    generateText: async (request) => { generations.push(request); throw new Error("model unavailable"); },
    now: () => 1_900_000_000_000,
  };
  const service = createProjectBriefingService(ports);
  const alpha = { workspacePath: "/same", workspaceIdentity: "remote:alpha:/same" };
  const beta = { workspacePath: "/same", workspaceIdentity: "remote:beta:/same" };
  const first = await service.build(alpha);
  assert.equal(first.facts.sinceSource, "default");
  assert.equal(generations.length, 0);
  assert.equal((await service.build(alpha)).facts.sinceSource, "last-briefing");
  const next = await service.build({ ...beta, selection: { providerId: "chosen", modelId: "model" } });
  assert.equal(next.facts.sinceSource, "default");
  assert.equal(next.summaryError, "The selected model could not summarize this briefing.");
  assert.match(next.markdown, /Catch me up/);
  assert.equal(generations.length, 1);
  assert.equal(saved.size, 2);
  assert.deepEqual(scopes, [alpha, alpha, beta]);
  await assert.rejects(service.build({ workspacePath: "" }), /project folder/);
});

for (const operation of ["read", "write"] as const) {
  test(`briefing history ${operation} errors are surfaced`, async () => {
    let writes = 0;
    const service = createProjectBriefingService({
      git: async () => ({ code: 1, stdout: "" }),
      store: {
        lastBriefingAt: async () => { if (operation === "read") throw new Error("history unreadable"); return undefined; },
        recordBriefing: async () => { writes += 1; throw new Error("history unwritable"); },
      },
      tasks: { list: async () => [], messages: async () => [] },
      generateText: async () => { throw new Error("not requested"); },
      now: () => 1_900_000_000_000,
    });
    await assert.rejects(service.build({ workspacePath: "/same" }), /history un/);
    assert.equal(writes, operation === "read" ? 0 : 1);
  });
}

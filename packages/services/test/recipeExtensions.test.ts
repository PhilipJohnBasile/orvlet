// Run with: pnpm exec tsx --test packages/services/test/recipeExtensions.test.ts
// specs/recipes.md "Extensions", "Tools" and "Sub-recipes": validation; the task of a run is created
// with the recipe's MCP servers and tool list; a project recipe that starts servers needs a trusted
// folder; sub-recipes run after the parent passes or completes, one after another or at once, and a
// changed, missing or nested sub-recipe is refused.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { validateRecipeDefinition, type OrvletStreamEvent, type RecipeRunSnapshot } from "@orvlet/shared";
import { createRecipeService } from "../src/recipes/recipeService.js";
import type { RecipeTaskPort } from "../src/recipes/recipeRunManager.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";

function fakeTasks() {
  const created: Array<Record<string, unknown> & { taskId: string }> = [];
  const sent: Array<{ taskId: string; traceId: string; content: string }> = [];
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const port = {
    async createTask(params: Record<string, unknown>) {
      const taskId = `task-${created.length + 1}`;
      created.push({ ...params, taskId });
      return { taskId } as never;
    },
    async sendPrompt(params: { taskId: string; traceId: string; content: string }) {
      sent.push({ taskId: params.taskId, traceId: params.traceId, content: params.content });
    },
    async deleteTask() {},
    onDynamicTaskEvent() {
      return new Emitter<OrvletStreamEvent>().event;
    },
    onDynamicTaskTerminalOutcome(taskId: string) {
      let emitter = outcomes.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        outcomes.set(taskId, emitter);
      }
      return emitter.event;
    },
  } as unknown as RecipeTaskPort;
  const finish = (taskId: string, outcome: OrvletTaskTerminalOutcome["outcome"] = "succeeded") =>
    outcomes.get(taskId)?.fire({ taskId, inputId: sent.filter((entry) => entry.taskId === taskId).at(-1)?.traceId, outcome } as OrvletTaskTerminalOutcome);
  return { port, created, sent, finish };
}

async function setup(t: test.TestContext, files: Record<string, string>, trusted = true) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-recipe-ext-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const home = join(root, "home");
  await mkdir(join(project, ".orvlet", "recipes"), { recursive: true });
  await mkdir(join(home, ".orvlet", "recipes"), { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(project, ".orvlet", "recipes", `${name}.yaml`), text);
  const tasks = fakeTasks();
  const service = createRecipeService({
    tasks: tasks.port,
    agent: {} as never,
    sandboxSettings: { get: async () => ({}) as never },
    folderTrust: { isAutomationAllowed: async () => trusted },
    home,
  });
  t.after(() => service.disposeAll());
  const ref = { workspacePath: project };
  const listing = await service.listRecipes(ref);
  const hash = (id: string) => listing.recipes.find((entry) => entry.id === id)!.contentHash;
  return { service, tasks, ref, listing, hash };
}

async function runOf(
  service: { listRuns(ref?: { workspacePath: string }): Promise<RecipeRunSnapshot[]> },
  ref: { workspacePath: string },
  runId: string,
  predicate: (run: RecipeRunSnapshot) => boolean,
): Promise<RecipeRunSnapshot> {
  let last: RecipeRunSnapshot | undefined;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    last = (await service.listRuns(ref)).find((run) => run.runId === runId);
    if (last && predicate(last)) return last;
    await new Promise((done) => setTimeout(done, 2));
  }
  throw new Error(`run did not settle: ${JSON.stringify(last)}`);
}

async function waitFor<T>(read: () => T | undefined, what: string): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const value = read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 2));
  }
  throw new Error(`timed out: ${what}`);
}

const WITH_SERVERS = `version: 1
title: Docs lookup
prompt: Look up the answer in the docs.
extensions:
  - name: docs
    command: node
    args: [docs-server.mjs, --read-only]
    env:
      DOCS_ROOT: ./docs
  - name: search
    url: https://mcp.example.test/mcp
    transport: sse
tools: [Read, Grep, mcp__docs__search]
`;

test("extensions, tools and sub-recipes are validated", () => {
  const base = { version: 1, title: "T", prompt: "P" };
  assert.equal(validateRecipeDefinition({ ...base, extensions: [{ name: "a", command: "node" }], tools: ["Read"] }).ok, true);
  const cases: Array<[unknown, RegExp]> = [
    [{ ...base, extensions: [{ name: "a", command: "node" }, { name: "A", url: "https://x.test" }] }, /extensions\[1\]\.name: "A" is declared twice/],
    [{ ...base, parameters: [{ key: "p", type: "string" }], prompt: "{{p}}", extensions: [{ name: "a", command: "node", args: ["{{p}}"] }] }, /parameters cannot be used in an extension/],
    [{ ...base, extensions: [{ name: "a", url: "file:///etc/passwd" }] }, /must be an http or https URL/],
    [{ ...base, extensions: [{ name: "a", url: "https://x.test", headers: { Authorization: "x" } }] }, /extensions/],
    [{ ...base, extensions: [{ name: "bad name", command: "node" }] }, /extensions/],
    [{ ...base, subRecipes: { recipes: [{ recipe: "lint" }] } }, /subRecipes\.recipes\[0\]\.recipe/],
    [{ ...base, subRecipes: { recipes: [{ recipe: "project:a" }, { recipe: "project:a" }] } }, /is listed twice/],
  ];
  for (const [value, pattern] of cases) {
    const result = validateRecipeDefinition(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.match(result.ok ? "" : result.issues.join("\n"), pattern);
  }
});

test("a run's task is created with the recipe's MCP servers and tool list", async (t) => {
  const { service, tasks, ref, hash } = await setup(t, { docs: WITH_SERVERS });
  const run = await service.startRun({ ...ref, recipeId: "project:docs", contentHash: hash("project:docs"), values: {} });
  assert.deepEqual(run.extensions, ["docs", "search"]);
  assert.deepEqual(tasks.created[0]!.extraMcpServers, [
    { name: "docs", command: "node", args: ["docs-server.mjs", "--read-only"], env: [{ name: "DOCS_ROOT", value: "./docs" }] },
    { name: "search", type: "sse", url: "https://mcp.example.test/mcp", headers: [] },
  ]);
  assert.deepEqual(tasks.created[0]!.toolAllowlist, ["Read", "Grep", "mcp__docs__search"]);
  // Automations send only the prompt, so such a recipe is not scheduled.
  await assert.rejects(
    service.scheduleRecipe({ ...ref, recipeId: "project:docs", contentHash: hash("project:docs"), values: {}, cron: "0 9 * * 1" }),
    /cannot be scheduled yet/,
  );
});

test("a project recipe that starts MCP servers needs a trusted folder", async (t) => {
  const { service, tasks, ref, hash } = await setup(t, { docs: WITH_SERVERS }, false);
  await assert.rejects(
    service.startRun({ ...ref, recipeId: "project:docs", contentHash: hash("project:docs"), values: {} }),
    /Trust this folder before running project:docs: it starts MCP servers\./,
  );
  assert.equal(tasks.created.length, 0);
});

const PARENT = (mode: "sequential" | "parallel") => `version: 1
title: Release
prompt: Prepare the release.
subRecipes:
  mode: ${mode}
  recipes:
    - recipe: project:notes
      values:
        version: "2.1"
    - recipe: project:lint
`;
const NOTES = `version: 1
title: Release notes
prompt: Write notes for {{version}}.
parameters:
  - key: version
    type: string
    required: true
`;
const LINT = `version: 1
title: Lint
prompt: Fix lint errors.
`;

test("sequential sub-recipes start one after another after the parent completes", async (t) => {
  const { service, tasks, ref, hash } = await setup(t, { release: PARENT("sequential"), notes: NOTES, lint: LINT });
  const hashes = { "project:notes": hash("project:notes"), "project:lint": hash("project:lint") };
  const parent = await service.startRun({ ...ref, recipeId: "project:release", contentHash: hash("project:release"), values: {}, subRecipeHashes: hashes });
  assert.deepEqual(parent.subRuns?.map((run) => run.status), ["pending", "pending"]);
  assert.equal(tasks.created.length, 1);
  tasks.finish("task-1");
  await waitFor(() => (tasks.created.length === 2 ? true : undefined), "the first sub-recipe");
  assert.equal(tasks.sent.find((entry) => entry.taskId === "task-2")?.content, "Write notes for 2.1.");
  assert.equal(tasks.created.length, 2, "the second waits for the first");
  tasks.finish("task-2");
  await waitFor(() => (tasks.created.length === 3 ? true : undefined), "the second sub-recipe");
  assert.equal(tasks.sent.find((entry) => entry.taskId === "task-3")?.content, "Fix lint errors.");
  tasks.finish("task-3");
  const top = await runOf(service, ref, parent.runId, (run) => run.subRuns?.every((entry) => entry.status === "completed") === true);
  assert.equal(top.status, "completed");
  const children = (await service.listRuns(ref)).filter((run) => run.parentRunId === parent.runId);
  assert.deepEqual(children.map((run) => run.recipeId).sort(), ["project:lint", "project:notes"]);
  assert.deepEqual(top.subRuns?.map((entry) => entry.runId).sort(), children.map((run) => run.runId).sort());
});

test("parallel sub-recipes start together; a failed parent skips them", async (t) => {
  const { service, tasks, ref, hash } = await setup(t, { release: PARENT("parallel"), notes: NOTES, lint: LINT });
  const hashes = { "project:notes": hash("project:notes"), "project:lint": hash("project:lint") };
  await service.startRun({ ...ref, recipeId: "project:release", contentHash: hash("project:release"), values: {}, subRecipeHashes: hashes });
  tasks.finish("task-1");
  await waitFor(() => (tasks.created.length === 3 ? true : undefined), "both sub-recipes");

  const failing = await service.startRun({ ...ref, recipeId: "project:release", contentHash: hash("project:release"), values: {}, subRecipeHashes: hashes });
  tasks.finish("task-4", "failed");
  const snapshot = await runOf(service, ref, failing.runId, (run) => run.status === "agent-failed");
  assert.deepEqual(snapshot.subRuns?.map((run) => run.status), ["skipped", "skipped"]);
  assert.equal(tasks.created.length, 4, "no sub-recipe task after a failed parent");
});

test("a changed, unlisted or nested sub-recipe is refused before anything starts", async (t) => {
  const nested = `version: 1\ntitle: Nested\nprompt: P\nsubRecipes:\n  recipes:\n    - recipe: project:lint\n`;
  const { service, tasks, ref, hash } = await setup(t, { release: PARENT("sequential"), notes: NOTES, lint: nested });
  await assert.rejects(
    service.startRun({ ...ref, recipeId: "project:release", contentHash: hash("project:release"), values: {} }),
    /project:notes changed since you opened this recipe/,
  );
  await assert.rejects(
    service.startRun({
      ...ref,
      recipeId: "project:release",
      contentHash: hash("project:release"),
      values: {},
      subRecipeHashes: { "project:notes": hash("project:notes"), "project:lint": hash("project:lint") },
    }),
    /project:lint has sub-recipes of its own/,
  );
  await assert.rejects(
    service.startRun({
      ...ref,
      recipeId: "project:release",
      contentHash: hash("project:release"),
      values: {},
      subRecipeHashes: { "project:notes": "0".repeat(64), "project:lint": hash("project:lint") },
    }),
    /project:notes changed since you opened this recipe/,
  );
  assert.equal(tasks.created.length, 0);
});

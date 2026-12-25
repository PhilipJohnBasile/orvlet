// Row 1511, v292 (specs/memory-review-corrections.md, "Scope and retention"): revoking shared access.
// The built CLI's headless server (`orvlet serve`) is Orvlet's surface where another identity (a
// paired device) can run tasks in a project. Its runs see the project's memory index (names and
// summaries) but are offered no memory tools. After `orvlet serve devices revoke` the device's token
// is refused for every call, so nothing more reaches it; the owner's own access is unchanged.
// Run: pnpm exec tsx --test tests/memory-shared-access-row1511.test.ts (after building the CLI).
import assert from "node:assert/strict";
import test from "node:test";
import { NodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { resolveProjectMemoryRoot } from "../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { FileMemoryStore } from "../apps/orvlet-cli/packages/core/src/memory/store.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { api, cliBundleAvailable, createTestHome, ownerToken, runCli, startServe, startTestModel, waitFor } from "./support/headlessServer.ts";

test("v292: a paired device's runs see the memory index (no memory tools); revoking the device refuses every call", { skip: !cliBundleAvailable, timeout: 180_000 }, async (t) => {
  const model = await startTestModel(t, []);
  const home = await createTestHome(model.port, "orvlet-1511-share-");
  t.after(() => home.cleanup());
  // A synthetic project memory, written through the store.
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(home.home, ".orvlet", "cli"), workspacePath: home.workspace });
  await mkdir(memoryRoot, { recursive: true });
  await new FileMemoryStore({ fileSystem: new NodeFileSystemAdapter(), rootDir: memoryRoot }).retain({
    name: "badge-color",
    description: "Colour of the user's security badge",
    content: "The badge colour is teal.",
    type: "project",
  });
  const added = await runCli(["serve", "devices", "add", "--name", "shared-phone", "--role", "start"], { env: home.env, cwd: home.workspace });
  assert.equal(added.code, 0, added.stderr);
  const phone = added.stdout.trim().split("\n").at(-1)!;
  const serve = await startServe([], home.env, home.workspace);
  t.after(() => serve.stop());
  const owner = await ownerToken(home.home);

  // The paired device starts a run that recalls the project's memory.
  model.script.push({ toolCall: { id: "r1", name: "MemoryRecall", arguments: { query: "badge colour teal" } } }, { text: ["Recalled."] });
  const before = model.turnRequests.length;
  const started = await api(serve, phone, "POST", "/v1/agents/default/run", { prompt: "What colour is my badge?", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await waitFor(() => (model.turnRequests.length >= before + 2 ? true : undefined), 90_000, "the device's run");
  const recalledText = JSON.stringify(model.turnRequests.at(-1));
  // The device's run receives the project's memory index (names and summaries) in its context.
  const memoryReachedDevice = /\(badge-color\.md\) — Colour of the user's security badge/u.test(recalledText);
  const last = model.turnRequests.at(-1) as { tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role?: string; content?: unknown }> };
  const offered = (last.tools ?? []).map((tool) => tool.function?.name).filter((name) => name?.startsWith("Memory"));
  const toolResult = JSON.stringify((last.messages ?? []).filter((message) => message.role === "tool").at(-1)?.content ?? "").slice(0, 300);
  // Headless server runs see the project's memory index but are offered no memory tools, so a
  // memory's full text is not recalled to them.
  assert.deepEqual(offered, [], "no memory tool is offered to a paired device's run");
  assert.equal(memoryReachedDevice, true, "the memory index reaches the paired device's run while it is paired");
  assert.doesNotMatch(recalledText, /badge colour is teal/u, "the memory's text is not recalled");

  // Revoke the device: every call with its token is refused; nothing more can reach it.
  const revoked = await runCli(["serve", "devices", "revoke", "shared-phone"], { env: home.env, cwd: home.workspace });
  assert.equal(revoked.code, 0, revoked.stderr);
  const turnsAtRevoke = model.turnRequests.length;
  assert.equal((await api(serve, phone, "GET", "/v1/runs")).status, 401);
  assert.equal((await api(serve, phone, "GET", `/v1/runs/${started.body.run.id}/events`)).status, 401, "its earlier run's events are refused");
  assert.equal((await api(serve, phone, "POST", "/v1/agents/default/run", { prompt: "What colour is my badge?", cwd: home.workspace })).status, 401);
  assert.equal(model.turnRequests.length, turnsAtRevoke, "no new run (and no memory) after revocation");
  // The owner's access is unchanged.
  assert.equal((await api(serve, owner, "GET", "/v1/runs")).status, 200);
  console.log(JSON.stringify({ memoryToolsOffered: offered, deviceRunToolResult: toolResult, afterRevoke: "401 for list, events and new runs; no model request" }));
});

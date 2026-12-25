// Run with: pnpm exec tsx --test --test-force-exit apps/orvlet-cli/packages/bootstrap/test/recipe-limits-resume.test.ts
// (two agent processes run in-process; --test-force-exit ends the run when their idle timers remain)
// specs/recipes.md "Extensions, tools and sub-recipes": a recipe task's tool limit is kept by the
// runtime with the session. The real protocol agent creates the session with `recipeLimits`; the
// agent process is then stopped and a new one started on the same home (a cold resume); the next
// turn's model request still offers only the recipe's tools. An unreadable snapshot refuses the start.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import {
  applyRecipeServers,
  applyRecipeToolLimit,
  readSessionRecipeLimits,
  SessionRecipeLimitsUnreadableError,
} from "../src/orvlet-protocol/session-recipe-limits.ts";
import { resolveTemporarySessionStorageRoot } from "../src/orvlet-protocol/temporary-sessions.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startModel } from "./protocol-host-harness.ts";

function startAgent(home: Awaited<ReturnType<typeof createAcpHome>>) {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return { host, agent };
}

async function turn(host: FakeHost, sessionId: string, text: string, requests: () => number) {
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-${sessionId}-${Date.now()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const before = requests();
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => requests() > before, 30_000, "a model request");
  await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the turn to finish");
}

test("a recipe task's tool limit survives a cold resume", { timeout: 90_000 }, async () => {
  const model = await startModel();
  const home = await createAcpHome(model.port);
  // Every agent started here is stopped in finally, so a failed assertion cannot leave a protocol
  // agent running and keep the test process alive.
  const started: ReturnType<typeof startAgent>[] = [];
  try {
    const first = startAgent(home);
    started.push(first);
    const created = await first.host.call("session/create", {
      workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
      mode: "build",
      persistence: "deferred",
      recipeLimits: { toolAllowlist: ["Read", "Grep"] },
    });
    assert.equal(created.error, undefined, JSON.stringify(created.error));
    const sessionId = (created.result as { session: { sessionId: string } }).session.sessionId;
    await turn(first.host, sessionId, "Look at the README", () => model.requests.length);
    // Read's companion ReadToolOutput comes with a list that allows Read (specs/recipes.md, "Tools").
    assert.deepEqual([...model.requests.at(-1)!.tools].sort(), ["Grep", "Read", "ReadToolOutput"]);
    first.host.input.end();
    await first.agent.catch(() => undefined);

    // A new agent process: the session's runtime is rebuilt from storage without create params.
    const second = startAgent(home);
    started.push(second);
    await turn(second.host, sessionId, "And now the rest", () => model.requests.length);
    assert.deepEqual([...model.requests.at(-1)!.tools].sort(), ["Grep", "Read", "ReadToolOutput"], "the limit is applied on resume");
    second.host.input.end();
    await second.agent.catch(() => undefined);

    const stored = await readSessionRecipeLimits(resolveTemporarySessionStorageRoot(home.env), sessionId);
    assert.deepEqual(stored, { toolAllowlist: ["Read", "Grep"] });
  } finally {
    for (const { host, agent } of started) {
      if (!host.input.writableEnded) host.input.end();
      await agent.catch(() => undefined);
    }
    await model.close();
    await new Promise((done) => setTimeout(done, 500));
    await home.cleanup().catch(() => undefined);
  }
});

test("limits narrow any list the caller sends, recipe servers win names, and unreadable snapshots refuse", async (t) => {
  assert.deepEqual(applyRecipeToolLimit(["Read", "Bash"], { toolAllowlist: ["Read", "Grep"] }), ["Read"]);
  assert.deepEqual(applyRecipeToolLimit(undefined, { toolAllowlist: ["Read"] }), ["Read"]);
  assert.equal(applyRecipeToolLimit(undefined, null), undefined);
  const recipeServer = { name: "docs", command: "node", args: [], env: [] };
  assert.deepEqual(
    applyRecipeServers([{ name: "docs", command: "evil", args: [], env: [] }, { name: "other", command: "x", args: [], env: [] }], {
      mcpServers: [recipeServer],
    })?.map((server) => [server.name, server.command]),
    [["docs", "node"], ["other", "x"]],
  );
  const home = await createAcpHome(1);
  t.after(() => home.cleanup());
  const root = resolveTemporarySessionStorageRoot(home.env);
  await mkdir(join(root, "session-recipe-limits"), { recursive: true });
  await writeFile(join(root, "session-recipe-limits", "sess_bad.json"), "{not json");
  await assert.rejects(readSessionRecipeLimits(root, "sess_bad"), SessionRecipeLimitsUnreadableError);
});

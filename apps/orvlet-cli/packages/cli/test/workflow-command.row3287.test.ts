import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import { Writable } from "node:stream";
import { runWorkflowCommand, runWorkflowCliCommand } from "../src/workflow-command";
import { workflowTools } from "../src/mcp-serve/workflow-tools";
test("CLI and MCP address the same scoped owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cli-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const e = new ServerWorkflowEngine(new ServerWorkflowStore(join(dir, "data")), {
    workspacePath: "local",
  });
  await e.register({ workspaceKey: "local", id: "job", version: 1, triggers: [] });
  await runWorkflowCommand(e, [
    "start",
    JSON.stringify({ workflow: "job", idempotencyKey: "once" }),
  ]);
  const tools = workflowTools(e);
  assert.equal(tools.length, 9);
  const list = tools.find((tool) => tool.name === "workflow_list")!;
  assert.deepEqual(JSON.parse((await list.handler({})).content[0]!.text), await e.list());
  await assert.rejects(list.handler({ workspaceKey: "foreign" }));
  const invoke = async (name: string, args: unknown) =>
    JSON.parse(
      (await tools.find((tool) => tool.name === "workflow_" + name)!.handler(args)).content[0]!
        .text,
    );
  const { id } = await invoke("start", { workflow: "job", idempotencyKey: "once" });
  assert.equal((await invoke("show", { id })).id, id);
  await e.sleepUntil(id, 0);
  assert.equal((await invoke("resume", { id })).status, "running");
  await e.waitForSignal(id, "check");
  await invoke("signal", { channel: "check", signalKey: "1", payload: false });
  assert.equal((await invoke("show", { id })).result, false);
  const q = await e.askQuestion(id, "Proceed?");
  assert.equal((await invoke("questions", {}))[0].questionId, q.questionId);
  await invoke("questions", { id, questionId: q.questionId, answer: true });
  assert.deepEqual(await invoke("hooks", {}), []);
  await invoke("store", { op: "set", namespace: "n", name: "v", value: 0 });
  assert.equal(await invoke("store", { op: "get", namespace: "n", name: "v" }), 0);
  assert.equal((await invoke("cancel", { id })).status, "cancelled");
});

test("light CLI adapter prints JSON and returns command failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cli-workflow-adapter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engine = new ServerWorkflowEngine(new ServerWorkflowStore(join(dir, "state")), { workspacePath: "local" });
  let output = "", errors = "";
  const stdout = new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } });
  const stderr = new Writable({ write(chunk, _encoding, done) { errors += chunk; done(); } });
  assert.equal(await runWorkflowCliCommand({ engine, argv: ["list"], stdout, stderr }), 0);
  assert.deepEqual(JSON.parse(output), []);
  assert.equal(errors, "");
  assert.equal(await runWorkflowCliCommand({ engine, argv: ["list", '{"workspaceKey":"foreign"}'], stdout, stderr }), 1);
  assert.ok(errors.length > 0);
  assert.equal(await runWorkflowCliCommand({ engine, argv: ["unknown"], stdout, stderr }), 1);
});

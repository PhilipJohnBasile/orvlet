import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExternalAgentForApp } from "../src/app/external-agent-binding.ts";

test("production factory resolves built-in Kiro ACP and carries reported controls and compaction", async t => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-kiro-factory-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin"); await mkdir(bin);
  const log = join(home, "wire.jsonl");
  const source = await readFile(new URL("../../adapters/test/fixtures/fake-kiro-acp.row3111.mjs", import.meta.url), "utf8");
  const executable = join(bin, "kiro-cli");
  await writeFile(executable, `#!${process.execPath}\n${source.replaceAll("process.env.KIRO_TEST_LOG", JSON.stringify(log)).replaceAll('process.env.KIRO_TEST_EXTENSIONS === "true"', "true")}`);
  await chmod(executable, 0o700);
  const port = await resolveExternalAgentForApp({ request: { agentId: "kiro", useWorktree: false }, resume: false, sessionId: "kiro-factory" as never, sessionStore: {} as never, workspacePath: home, workspaceIdentity: "remote:kiro-test", env: { HOME: home, PATH: bin }, clientVersion: "test" });
  assert.ok(port); t.after(() => port.close());
  const options = await port.discoverSessionOptions!();
  assert.deepEqual(options.options.map(o => o.id), ["mode", "model", "effortLevel", "autopilot"]);
  assert.deepEqual(port.capabilities!().approvals.taskModes, ["build", "yolo"]);
  await port.setSessionOption!("mode", "reviewer");
  const result = await port.runTurn({ mode: "build", prompt: [{ type: "text", text: "finish" }], cwd: home, signal: new AbortController().signal, handlers: { onNotice() {}, onUpdate() {}, requestPermission: async () => "reject" } });
  assert.equal(result.stopReason, "end_turn");
  assert.equal((await port.compactContext!()).supported, true);
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.some(call => call.method === "_kiro/session/compact"), true);
  assert.equal(calls.some(call => call.method === "session/prompt"), true);
});

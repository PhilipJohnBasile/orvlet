// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-citation-check.test.ts
// Citation check (specs/citation-check.md) through the real Orvlet protocol agent: a scripted model
// on 127.0.0.1 answers with references, and `session/checkCitations` checks them against the
// isolated workspace's files.
import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startModel, type Model } from "./protocol-host-harness.ts";

let model: Model;
let home: AcpHome;
let host: FakeHost;
let agent: Promise<void>;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  await mkdir(join(home.workspace, "src"), { recursive: true });
  await writeFile(join(home.workspace, "src", "app.ts"), "import x from 'y';\n\nexport function handle() {\n  return x;\n}\n");
  host = new FakeHost();
  agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
});

after(async () => {
  host.input.end();
  await agent.catch(() => undefined);
  await model.close();
  await home.cleanup();
});

test("session/checkCitations marks the answer's references verified, changed or not found", { timeout: 60_000 }, async () => {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `test-${sessionId}`, clientMode: "desktop-continuous" });
  const answer = "The handler is at src/app.ts:3 (`export function handle() {`), the import at src/app.ts:40, and the helper in src/missing.ts:2.";
  model.script.push({ kind: "deltas", parts: [answer] });
  const before = model.requests.length;
  await host.command("sendText", sessionId, { text: "Where is the handler?" });
  await host.waitFor(() => model.requests.length > before, 30_000, "the model request");
  await host.waitFor(
    () => host.rows(sessionId).some((row) => row.kind === "assistantText" && String(row.text).includes("src/missing.ts")),
    30_000,
    "the answer",
  );
  await host.waitFor(() => host.control(sessionId)?.canStop === false, 30_000, "the turn to finish");

  const workspace = { workspacePath: home.workspace, workspaceKey: home.workspace };
  const response = await host.call("session/checkCitations", { workspace, sessionId, answerText: answer });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const result = response.result as { citations: Array<{ kind: string; path?: string; line?: number; status: string; detail: string }>; counts: Record<string, number> };
  assert.deepEqual(
    result.citations.map((item) => [item.kind, item.path, item.line, item.status]),
    [
      ["reference", "src/app.ts", 3, "verified"],
      ["reference", "src/app.ts", 40, "changed"],
      ["reference", "src/missing.ts", 2, "not-found"],
    ],
  );
  assert.deepEqual(result.counts, { verified: 1, changed: 1, notFound: 1 });

  // Another workspace key (same path, a remote identity) is refused.
  const refused = await host.call("session/checkCitations", {
    workspace: { workspacePath: home.workspace, workspaceIdentity: `remote:ssh:box:${home.workspace}`, workspaceKey: `remote:ssh:box:${home.workspace}` },
    sessionId,
  });
  assert.match(String((refused.error as { message?: string } | undefined)?.message), /does not belong to this project/u);
});

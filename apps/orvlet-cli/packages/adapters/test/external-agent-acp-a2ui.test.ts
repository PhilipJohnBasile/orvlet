// A2UI surfaces from ACP agents (specs/a2ui-surfaces.md): an embedded A2UI resource in an agent
// message becomes an `a2ui` fence in the answer text; other resources read as before.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-acp-a2ui.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExternalAgentUpdate } from "@orvlet/contracts";
import { readA2uiDocument } from "@orvlet/shared/a2ui";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import { agentMessageChunkText } from "../src/external-agent/acp-wire.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

test("agent message resources with an A2UI MIME type become an a2ui fence longer than any backtick run", () => {
  const text = agentMessageChunkText({ type: "resource", resource: { mimeType: "application/a2ui+json", text: '[{"x":"```"}]' } });
  assert.equal(text, '\n````a2ui\n[{"x":"```"}]\n````\n');
  assert.equal(agentMessageChunkText({ type: "resource", resource: { mimeType: "text/plain", text: "plain" } }), "plain");
  assert.equal(agentMessageChunkText({ type: "text", text: "hi" }), "hi");
  assert.match(agentMessageChunkText({ type: "resource", resource: { mimeType: "application/json+a2ui", text: "x".repeat(300 * 1024) } }), /omitted/u);
});

test("a real ACP turn carries the surface into the answer text", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-acp-a2ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const connection = await AcpAgentConnection.start({
    agentId: "fake",
    title: "Fake Agent",
    command: process.execPath,
    args: [FAKE_AGENT],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FAKE_ACP_A2UI: "1" },
    installHint: "Install the fake agent.",
    clientVersion: "test",
  });
  t.after(() => connection.close());
  const sessionId = await connection.newSession(dir);
  const updates: ExternalAgentUpdate[] = [];
  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "hello" }],
    handlers: { onUpdate: (update) => updates.push(update), onNotice: () => {}, requestPermission: async () => "allow_once" },
    signal: new AbortController().signal,
  });
  const answer = updates.map((update) => (update.type === "text" ? update.text : "")).join("");
  const fence = /````a2ui\n([\s\S]*?)\n````/u.exec(answer);
  assert.ok(fence, answer);
  const document = readA2uiDocument(fence[1]!);
  assert.deepEqual(document.notes, []);
  assert.equal(document.surfaces[0]?.components.get("root")?.props.text, "Use ```code``` here");
});

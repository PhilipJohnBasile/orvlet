// Run with the built CLI. Settings and chat belong to separate stdio processes for the same workspace.
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";

const packages = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages");
const cli = join(packages, "cli/dist/orvlet.cjs");
const peer = join(packages, "bootstrap/test/fixtures/mcp-gated-stdio.mjs");

async function waitUntil(check: () => Promise<boolean>, reason: string) {
  const until = Date.now() + 7_000;
  while (!await check()) {
    assert.ok(Date.now() < until, reason);
    await delay(30);
  }
}

test("chat answers before a simultaneous Settings MCP connection finishes in the same workspace", { timeout: 60_000 }, async (t) => {
  await access(cli);
  const answer = "Chat did not wait for Settings.";
  const model = await startFakeModel([{ text: [answer] }], { skipMemoryExtraction: true });
  t.after(() => model.close());
  const home = await createAcpHome(model.port, undefined, {
    modelProperties: { promptProfile: "full" },
    modelOptionSpecs: { reasoningLevel: { values: ["default"] } },
  });
  const gate = join(home.home, "settings");
  const workspacePath = home.workspace;
  const selection = { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } };
  setDataBaseDir(home.home);
  const service = createOrvletAgentService({
    presentationSurface: "desktop",
    modelSelectionReadinessSource: {
      getView: async () => ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
    },
    commandResolver: () => ({
      command: process.execPath,
      args: [cli, "app-server", "--stdio"],
      cwd: workspacePath,
      env: {
        ...home.env,
        ORVLET_LOCAL_RUNTIME_DETECTION: "off",
        ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
        ORVLET_DISABLE_ORVLET_ENGINE: "1",
        ORVLET_MANAGED_REQUIREMENTS_FILE: join(home.home, "absent.json"),
      },
    }),
  });
  let settled = false;
  const listing = service.listMcpServerStatuses({
    workspacePath, mode: "connect", timeoutRetry: false,
    mcpServers: [{ name: "settings", command: process.execPath, env: [], args: [peer, gate] }],
  }).then((result) => ({ result }), (error: unknown) => ({ error })).finally(() => { settled = true; });
  try {
    await waitUntil(async () => {
      try {
        return (await readFile(gate + ".log", "utf8")).includes("pending");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return false;
      }
    }, "Settings did not start the MCP handshake");
    const ack = await service.sendConversationCommandV4({
      workspacePath,
      envelope: {
        commandId: "row3322-create", clientId: "row3322", sessionId: null, type: "createSession",
        payload: {
          workspaceId: workspacePath,
          firstInput: { text: "Answer the first chat request.", modelSelection: selection },
          config: { modelSelection: selection, thought: "default", mode: "build" },
        },
        issuedAt: Date.now(),
      },
    } as never);
    assert.equal(ack.status, "accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await waitUntil(async () => {
      const { messages } = await service.readSession({ workspacePath, sessionId });
      return messages.some(({ info, parts }) => info.role === "assistant" &&
        parts.some((part) => part.type === "text" && part.text.includes(answer)));
    }, "A pending Settings connection held up the first chat response");
    assert.equal(settled, false);
    assert.equal(await readFile(gate + ".log", "utf8"), "pending\n");
    assert.equal(model.turnRequests.length, 1);
    assert.doesNotMatch(JSON.stringify(model.turnRequests[0]!.tools), /mcp__settings__/u);
    await writeFile(gate, "go");
    const reply = await listing;
    if ("error" in reply) throw reply.error;
    assert.equal(reply.result.statuses.settings?.status, "connected");
  } finally {
    await writeFile(gate, "go");
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await home.cleanup();
  }
});

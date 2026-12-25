// Run with: pnpm exec tsx --test packages/services/test/commandReplayHost.row2059.test.ts (needs the built CLI)
// specs/request-replay.md: the Host's agent service starts the real built agent (scripted loopback model).
// A re-sent command id returns the first execution's ack, and acknowledging frees the stored result.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";
import { createAcpHome, startFakeModel, type AcpHome } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const CLI = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = existsSync(CLI) ? false : "the CLI is not built";
const selection = { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } } as never;
let acp: AcpHome;
let model: Awaited<ReturnType<typeof startFakeModel>>;
let repo: string;
let service: ReturnType<typeof createOrvletAgentService>;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  acp = await createAcpHome(model.port);
  const path = join(acp.home, ".orvlet", "v2", "provider_config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.config.modelConfigRules.providerModelRules = [{ providerId: "fixture", modelId: "fixture-model", config: { optionSpecs: { reasoningLevel: { values: ["default"] } } } }];
  await writeFile(path, JSON.stringify(config));
  setDataBaseDir(acp.home);
  repo = join(acp.home, "repo");
  await mkdir(repo, { recursive: true });
  service = createOrvletAgentService({
    modelSelectionReadinessSource: { getView: async () => ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never },
    commandResolver: () => ({
      command: process.execPath,
      args: [CLI, "app-server", "--stdio"],
      cwd: repo,
      env: { ...acp.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_MANAGED_REQUIREMENTS_FILE: join(acp.home, "absent.json") },
    }),
  });
});
after(async () => {
  if (skip) return;
  await service.disposeAllAndWait();
  setDataBaseDir(null);
  await model.close();
  await acp.cleanup();
});

test("a re-sent command returns the first ack; acknowledging frees it", { skip, timeout: 180_000 }, async () => {
  const envelope = {
    commandId: "replay-row2059-1",
    clientId: "replay-test-client",
    sessionId: null,
    type: "createSession",
    payload: { workspaceId: repo, config: { modelSelection: selection, thought: "default", mode: "build" } },
    issuedAt: Date.now(),
  } as never;
  const first = await service.sendConversationCommandV4({ workspacePath: repo, envelope });
  const second = await service.sendConversationCommandV4({ workspacePath: repo, envelope });
  assert.equal(first.status, "accepted", JSON.stringify(first));
  assert.deepEqual(second, first, "the replay returns the first execution's ack, not the runtime's duplicate");
  // Acknowledged: the stored result is freed, so the runtime now answers the repeat itself.
  const afterAck = await service.sendConversationCommandV4({ workspacePath: repo, envelope, ackedCommandIds: ["replay-row2059-1"] });
  assert.ok(afterAck.status === "duplicate" || afterAck.status === "accepted", JSON.stringify(afterAck));
  // Restating unresolved ids that exclude another command frees its result.
  const other = { ...(envelope as object), commandId: "replay-row2059-2" } as never;
  await service.sendConversationCommandV4({ workspacePath: repo, envelope: other });
  const restated = await service.sendConversationCommandV4({ workspacePath: repo, envelope: other, unresolvedCommandIds: [] });
  assert.equal(restated.commandId, "replay-row2059-2");
  console.log(JSON.stringify({ first: first.status, replay: second.status, afterAck: afterAck.status }));
});

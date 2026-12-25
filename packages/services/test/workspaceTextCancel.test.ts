// Run from packages/services with: pnpm exec tsx --test test/workspaceTextCancel.test.ts (needs the built CLI)
// specs/inline-prompt-editing.md, "Stop": a cancel by operation id that arrives before the request
// is sent (while the agent starts or the config syncs), or even before the request itself, ends it
// without a model request.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, type AcpHome } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";

const CLI = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = !existsSync(CLI) ? "needs the built CLI" : false;

let home: AcpHome;
let workspace: string;
let service: ReturnType<typeof createOrvletAgentService>;
let model: Server;
/** Requests that reached the model server (a cancelled request must add none). */
let modelRequests = 0;

before(async () => {
  if (skip) return;
  model = createServer((request, response) => {
    modelRequests += 1;
    request.resume();
    response.writeHead(500).end();
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  home = await createAcpHome((model.address() as { port: number }).port);
  workspace = home.workspace;
  setDataBaseDir(home.home);
  service = createOrvletAgentService({
    // The fixture provider is ready (the Host's readiness gate is not what this test is about).
    modelSelectionReadinessSource: {
      getView: async () =>
        ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
    },
    commandResolver: () => ({
      command: process.execPath,
      args: [CLI, "app-server", "--stdio"],
      cwd: workspace,
      env: { ...home.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off" },
    }),
  });
});

after(async () => {
  if (skip) return;
  await service.disposeAllAndWait();
  setDataBaseDir(null);
  model.closeAllConnections();
  model.close();
  await home.cleanup();
});

function request(operationId: string) {
  return service.generateWorkspaceText({
    workspacePath: workspace,
    selection: { providerId: "fixture", modelId: "fixture-model" } as never,
    messages: [{ role: "user", content: "Rewrite this" }],
    querySource: "inline_prompt_edit",
    operationId,
    streamDeltas: true,
  } as never);
}

test("a cancel while the agent starts ends the request before it is sent", { skip, timeout: 120_000 }, async () => {
  const running = request("op-during-start");
  // Sent right away: the agent is still starting, so the request has not been sent yet.
  const cancelled = service.cancelWorkspaceText({ workspacePath: workspace, operationId: "op-during-start" } as never);
  await assert.rejects(running, (error: Error) => error.name === "AbortError", "the request ends as cancelled");
  await cancelled;
  assert.equal(modelRequests, 0, "no model request");
});

test("a cancel that arrives before the request ends it as soon as it starts", { skip, timeout: 120_000 }, async () => {
  await service.cancelWorkspaceText({ workspacePath: workspace, operationId: "op-early" } as never);
  await assert.rejects(request("op-early"), (error: Error) => error.name === "AbortError");
  assert.equal(modelRequests, 0, "no model request");
});

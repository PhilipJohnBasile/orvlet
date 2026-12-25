// Run with: pnpm exec tsx --test tests/agent-cron-tools.test.ts
// Agent-created scheduled tasks (specs/scheduled-tasks.md): the model's CronCreate, CronList,
// CronUpdate and CronDelete tools run through the real tool executor, the agent's protocol
// automation port, the Host's automation request handler and the Host AutomationService with its
// SQLite store in a temporary folder. Only the stdio transport between agent and Host is replaced by
// a direct call; the user's approval answer comes from the broker (CronCreate and CronDelete ask).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  type OrvletProtocolRequest,
} from "../packages/shared/src/index.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { handleAutomationProtocolRequest } from "../packages/services/src/orvlet-agent/automationProtocolRequests.ts";
import { resolveAutomationProtocolFieldSupport } from "../packages/services/src/orvlet-agent/automationProtocolCompatibility.ts";
import { createProtocolAutomationPort } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/automation-port.ts";
import { ProtocolRequestError } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-types.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import {
  cronCreateToolEntry,
  cronDeleteToolEntry,
  cronListToolEntry,
  cronUpdateToolEntry,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/cron.ts";

const SESSION = "sess_cron_tools" as SessionId;

async function harness() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cron-tools-")));
  const workspace = { workspacePath: join(root, "project") };
  const repo = new AutomationRepo(join(root, "tasks-index.sqlite"));
  const automationService = new AutomationService(repo);
  const protocolRequests: string[] = [];
  let nextId = 1;
  // The Host side of one agent process: the same handler wireClient uses, answering on this "client".
  const requestClient = (method: string, params: unknown, schema: { parse(value: unknown): unknown }) =>
    new Promise((resolve, reject) => {
      protocolRequests.push(method);
      const request = { id: nextId++, method, params } as unknown as OrvletProtocolRequest;
      void handleAutomationProtocolRequest(request, {
        workspace,
        automationService,
        taskIndexRepo: { getTaskMeta: async () => null, syncTaskMeta: async () => undefined },
        resolveFieldSupport: (client) => resolveAutomationProtocolFieldSupport(client),
        client: {
          respond: async (_id, result) => resolve(schema.parse(result)),
          respondError: async (_id, error) => reject(new ProtocolRequestError(error.code, error.message, error.data)),
          // The agent answers the Host's capability probe the way its protocol server does.
          request: (async (probe: string) => {
            if (probe !== orvletProtocolMethods.runtimeCapabilities) throw new Error(`unexpected ${probe}`);
            return { automationBudget: true, automationEventTrigger: true };
          }) as never,
        },
      });
    });
  const port = createProtocolAutomationPort({ sessions: new Map(), requestClient } as never);
  const registry = createToolRegistry();
  for (const entry of [cronCreateToolEntry, cronListToolEntry, cronUpdateToolEntry, cronDeleteToolEntry]) {
    registry.register(entry);
  }
  const asked: PermissionBrokerRequest[] = [];
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        asked.push(request);
        return { decision: "allow", reason: "Approved once" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: SESSION,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    automationPort: port,
    workingDirectory: workspace.workspacePath,
    workspaceRoot: workspace.workspacePath,
    mode: "build",
  });
  let call = 0;
  const runRaw = (name: string, input: unknown) => executor.execute({ id: `call_${(call += 1)}`, name, input });
  const run = async (name: string, input: unknown) => {
    const result = await runRaw(name, input);
    assert.equal(result.success, true, JSON.stringify(result));
    return result.output as Record<string, unknown>;
  };
  return {
    repo,
    workspace,
    asked,
    protocolRequests,
    run,
    runRaw,
    cleanup: async () => {
      repo.close?.();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("CronCreate, CronList, CronUpdate and CronDelete change the Host's stored automations", async () => {
  const h = await harness();
  try {
    const created = await h.run("CronCreate", {
      title: "Morning summary",
      cron: "0 9 * * 1-5",
      prompt: "Summarize yesterday's commits.",
    });
    const automation = created.automation as { automationId: string; cronExpr: string; recurring: boolean; nextRunAt: number | null };
    assert.match(String(created.message), /^Created automation /u);
    assert.equal(automation.cronExpr, "0 9 * * 1-5");
    assert.equal(automation.recurring, true);
    assert.ok(typeof automation.nextRunAt === "number" && automation.nextRunAt > Date.now());
    // The binding check ran first (the session does not already belong to a schedule).
    assert.deepEqual(h.protocolRequests.slice(0, 2), [
      orvletProtocolMethods.automationCheckTaskBinding,
      orvletProtocolMethods.automationCreate,
    ]);

    // Stored by the Host for this workspace and bound to the creating session.
    const stored = await h.repo.get(automation.automationId);
    assert.equal(stored?.title, "Morning summary");
    assert.equal(stored?.prompt, "Summarize yesterday's commits.");
    assert.equal(stored?.workspacePath, h.workspace.workspacePath);
    assert.equal(stored?.targetTaskId, SESSION);

    const listed = await h.run("CronList", {});
    assert.deepEqual(
      (listed.automations as Array<{ automationId: string }>).map((entry) => entry.automationId),
      [automation.automationId],
    );

    const updated = await h.run("CronUpdate", { id: automation.automationId, cron: "30 17 * * *", title: "Evening summary" });
    assert.equal((updated.automation as { cronExpr: string }).cronExpr, "30 17 * * *");
    assert.equal((await h.repo.get(automation.automationId))?.title, "Evening summary");
    assert.equal((await h.repo.get(automation.automationId))?.cronExpr, "30 17 * * *");

    const deleted = await h.run("CronDelete", { id: automation.automationId });
    assert.equal(deleted.deleted, true);
    assert.equal(await h.repo.get(automation.automationId), null);
    assert.deepEqual((await h.run("CronList", {})).automations, []);

    // Every change asked the user; listing did not.
    assert.deepEqual(h.asked.map((request) => request.toolName), ["CronCreate", "CronUpdate", "CronDelete"]);
  } finally {
    await h.cleanup();
  }
});

test("a relative delay becomes a one-shot schedule, and a second CronCreate in a bound session is refused", async () => {
  const h = await harness();
  try {
    const before = Date.now();
    const created = await h.run("CronCreate", { title: "Reminder", delayMinutes: 10, prompt: "Check the build." });
    const automation = created.automation as { automationId: string; recurring: boolean; nextRunAt: number };
    assert.equal(automation.recurring, false);
    assert.ok(automation.nextRunAt >= before + 9 * 60_000 && automation.nextRunAt <= Date.now() + 11 * 60_000);

    // The session now belongs to a scheduled task: the Host binding check refuses another one,
    // and the model sees why.
    const refused = await h.runRaw("CronCreate", { title: "Another", cron: "0 8 * * *", prompt: "Nope." });
    assert.equal(refused.success, false);
    assert.match(JSON.stringify(refused), /already belongs to a scheduled task/u);
    assert.equal(((await h.run("CronList", {})).automations as unknown[]).length, 1);
  } finally {
    await h.cleanup();
  }
});

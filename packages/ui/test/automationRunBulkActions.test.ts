// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/automationRunBulkActions.test.ts
// Scheduled run history bulk actions (ledger row 1911; specs/scheduled-tasks.md, "Run history: Mark all as
// read and Archive all"): the Automations store sends one call per action, scoped to the task's own
// workspace, and reloads that task's history afterwards. Real store, a recording agent service.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletAutomation, OrvletAutomationRun } from "@orvlet/shared";
import { useAutomationManagementStore } from "../src/store/automationManagementStore.ts";

function automation(overrides: Partial<OrvletAutomation> = {}): OrvletAutomation {
  return {
    automationId: "automation-1",
    title: "Nightly",
    cronExpr: "0 3 * * *",
    prompt: "check",
    workspaceKey: "ssh:alpha:/srv/app",
    workspacePath: "/srv/app",
    workspaceIdentity: "ssh:alpha:/srv/app",
    locationKind: "remote",
    recurring: true,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function run(runId: string, extra: Partial<OrvletAutomationRun> = {}): OrvletAutomationRun {
  return { runId, automationId: "automation-1", workspaceKey: "ssh:alpha:/srv/app", trigger: "schedule", dispatchStatus: "dispatched", outcome: "succeeded", attempts: 1, createdAt: 1, updatedAt: 2, ...extra };
}

function fakeService(initialRuns: OrvletAutomationRun[]) {
  let runs = initialRuns;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const service = {
    calls,
    listAllAutomations: async () => [automation()],
    listAutomationRuns: async (params: Record<string, unknown>) => {
      calls.push({ method: "listAutomationRuns", params });
      return runs;
    },
    markAutomationRunsRead: async (params: Record<string, unknown>) => {
      calls.push({ method: "markAutomationRunsRead", params });
      const unread = runs.filter((r) => r.readAt === undefined);
      runs = runs.map((r) => ({ ...r, readAt: r.readAt ?? 5 }));
      return unread.length;
    },
    archiveAutomationRuns: async (params: Record<string, unknown>) => {
      calls.push({ method: "archiveAutomationRuns", params });
      const eligible = runs.filter((r) => r.archivedAt === undefined && r.outcome !== "running");
      runs = runs.map((r) => (r.outcome === "running" ? r : { ...r, archivedAt: r.archivedAt ?? 6, readAt: r.readAt ?? 6 }));
      return eligible.length;
    },
    unarchiveAutomationRuns: async (params: Record<string, unknown>) => {
      calls.push({ method: "unarchiveAutomationRuns", params });
      const archived = runs.filter((r) => r.archivedAt !== undefined);
      runs = runs.map(({ archivedAt: _archivedAt, ...rest }) => rest);
      return archived.length;
    },
  };
  return service;
}

test("row 1911: Mark all as read, Archive all and Restore call the service once, for the task's own workspace, and reload its history", async () => {
  const service = fakeService([run("a"), run("b"), run("c", { outcome: "running" })]);
  const store = useAutomationManagementStore;
  await store.getState().initialize({ workspacePath: "/elsewhere", agentService: service as never });
  await store.getState().loadRuns("automation-1", service as never, true);

  const changed = await store.getState().markRunsRead("automation-1", service as never);
  assert.equal(changed, 3, "the service reports how many runs changed");
  let markCalls = service.calls.filter((c) => c.method === "markAutomationRunsRead");
  assert.equal(markCalls.length, 1, "one call, not one per run");
  assert.deepEqual(markCalls[0]?.params, { automationId: "automation-1", workspacePath: "/srv/app", workspaceIdentity: "ssh:alpha:/srv/app" }, "the task's workspace and identity, not the page's project");
  assert.ok(store.getState().runsCache["automation-1"]?.runs?.every((r) => r.readAt !== undefined), "the history was reloaded");

  const archived = await store.getState().archiveRuns("automation-1", service as never);
  assert.equal(archived, 2, "the run still going is not archived");
  assert.deepEqual(store.getState().runsCache["automation-1"]?.runs?.filter((r) => r.archivedAt !== undefined).map((r) => r.runId), ["a", "b"]);
  assert.equal(service.calls.filter((c) => c.method === "archiveAutomationRuns").length, 1);

  assert.equal(await store.getState().unarchiveRuns("automation-1", service as never), 2);
  assert.ok(store.getState().runsCache["automation-1"]?.runs?.every((r) => r.archivedAt === undefined));
  assert.equal(store.getState().operationId, null);
  assert.equal(store.getState().error, null);
});

test("row 1911: a failing bulk action reports the error and changes nothing else", async () => {
  const service = fakeService([run("a")]);
  service.archiveAutomationRuns = async () => {
    throw new Error("database is locked");
  };
  const store = useAutomationManagementStore;
  await store.getState().initialize({ workspacePath: "/srv/app", workspaceIdentity: "ssh:alpha:/srv/app", agentService: service as never });
  await store.getState().loadRuns("automation-1", service as never, true);
  assert.equal(await store.getState().archiveRuns("automation-1", service as never), 0);
  assert.equal(store.getState().error, "database is locked");
  assert.equal(store.getState().operationId, null);
  assert.equal(store.getState().runsCache["automation-1"]?.runs?.length, 1);
});

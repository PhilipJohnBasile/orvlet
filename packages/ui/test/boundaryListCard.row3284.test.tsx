import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BoundaryListContractInput } from "@orvlet/shared/boundary-list-contract";
import {
  BoundaryListCard,
  type BoundaryKillSwitchUiReport,
} from "../src/safety/BoundaryListCard.js";

after(() => testDom.window.close());

async function flush(fn?: () => void) {
  await act(async () => {
    fn?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function initialPolicy(): BoundaryListContractInput {
  return {
    subjectKind: "scheduled-automation",
    subjectId: "auto-pr-audit",
    subjectTitle: "Scheduled PR audit",
    workspacePath: "/Users/dev/orvlet",
    sandbox: {
      mode: "workspace-write",
      network: "allowlist",
      autoApprove: false,
      allowedDomains: ["api.github.com"],
      denyRead: ["~/.ssh"],
      outsideWrites: "block",
      deletions: "ask",
    },
    sandboxEnforcement: "seatbelt",
    offlineMode: false,
    permissionMode: "ask",
    permissionRules: {
      deny: [{ toolName: "Bash", ruleContent: "rm -rf:*" }],
    },
    enabledAppleConnectors: ["messages"],
    mcpServers: [
      {
        name: "issues-mcp",
        enabled: true,
        transport: "stdio",
        endpointOrCommand: "issues-server",
        sandboxed: true,
        allowedTools: ["list_issues"],
      },
    ],
  };
}

test("BoundaryListCard refreshes live on policy changes, exports Markdown/JSON, and runs confirmed atomic kill switch", async () => {
  const exportedMarkdown: string[] = [];
  const exportedJson: string[] = [];
  let killCalls = 0;

  function Harness() {
    const [policy, setPolicy] = useState<BoundaryListContractInput>(initialPolicy);
    return (
      <div>
        <button
          type="button"
          data-testid="mutate-policy-offline"
          onClick={() =>
            setPolicy((prev) => ({
              ...prev,
              offlineMode: true,
              sandbox: { ...prev.sandbox, mode: "read-only" },
            }))
          }
        >
          Mutate policy
        </button>
        <BoundaryListCard
          policyInput={policy}
          activeTurnCount={2}
          activeScheduleCount={3}
          onExportMarkdown={(md) => {
            exportedMarkdown.push(md);
          }}
          onExportJson={(json) => {
            exportedJson.push(json);
          }}
          onTriggerKillSwitch={async (contract): Promise<BoundaryKillSwitchUiReport> => {
            killCalls += 1;
            return {
              status: "completed",
              triggeredAt: "2026-11-21T03:30:00.000Z",
              workspaceKey: contract.workspaceKey,
              abortedTurnIds: ["turn-a", "turn-b"],
              pausedScheduleIds: ["auto-1", "auto-2", "auto-3"],
              errors: [],
            };
          }}
        />
      </div>
    );
  }

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  await flush(() => {
    root.render(<Harness />);
  });

  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = testDom.window.document.querySelector<T>(`[data-testid="${id}"]`);
    assert.ok(el, `missing data-testid=${id}`);
    return el;
  };

  try {
    // DESIGN.md: zero native <select>.
    assert.equal(container.querySelectorAll("select").length, 0);

    const initialFingerprint = byTestId("boundary-fingerprint").textContent ?? "";
    assert.match(byTestId("boundary-readable-scopes").textContent ?? "", /\/Users\/dev\/orvlet/);
    assert.match(byTestId("boundary-writable-scopes").textContent ?? "", /\/Users\/dev\/orvlet/);
    assert.match(byTestId("boundary-network-destinations").textContent ?? "", /api\.github\.com/);
    assert.match(byTestId("boundary-irreversible-gates").textContent ?? "", /messages_send/);
    assert.match(byTestId("boundary-connectors-mcp").textContent ?? "", /issues-mcp/);

    // Mutate policy live -> fingerprint, sandbox badge, writable scope, and network destinations update immediately.
    await flush(() => byTestId<HTMLButtonElement>("mutate-policy-offline").click());
    const nextFingerprint = byTestId("boundary-fingerprint").textContent ?? "";
    assert.notEqual(nextFingerprint, initialFingerprint);
    assert.match(byTestId("boundary-sandbox-badge").textContent ?? "", /read-only/);
    assert.ok(byTestId("boundary-offline-badge"));
    assert.match(byTestId("boundary-writable-scopes").textContent ?? "", /Temporary directories only/);
    assert.match(byTestId("boundary-network-destinations").textContent ?? "", /Blocked by Work offline/);

    // Export Markdown & JSON.
    await flush(() => byTestId<HTMLButtonElement>("boundary-export-markdown").click());
    await flush(() => byTestId<HTMLButtonElement>("boundary-export-json").click());
    assert.equal(exportedMarkdown.length, 1);
    assert.equal(exportedJson.length, 1);
    assert.match(exportedMarkdown[0]!, /Scheduled PR audit/);
    assert.equal(JSON.parse(exportedJson[0]!).network.offlineMode, true);

    // Trigger confirmed one-click Kill Switch.
    await flush(() => byTestId<HTMLButtonElement>("boundary-kill-switch-trigger").click());
    assert.match(
      byTestId("boundary-kill-switch-dialog").textContent ?? "",
      /aborts 2 active turns and pauses 3 active scheduled triggers/u,
    );
    await flush(() => byTestId<HTMLButtonElement>("boundary-kill-switch-confirm").click());
    assert.equal(killCalls, 1);
    assert.match(
      byTestId("boundary-kill-switch-result").textContent ?? "",
      /Kill switch completed: aborted 2 turns, paused 3 schedules\./u,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("settings kill switch cancels active runner jobs of a paused schedule and reports only acknowledged runs", async t => {
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { AgentBoundaryListSection } = await import("../src/settings/AgentBoundaryListSection.js");
  const root = createRoot(document.getElementById("root")!);
  t.after(() => act(async () => root.unmount()));
  const calls: unknown[] = [];
  const scope = { workspacePath: "/same", workspaceIdentity: "ssh:fixture" };
  const services = {
    orvletTaskService: { listTasks: async () => [] },
    orvletAgentService: {
      listAutomations: async () => [{ automationId: "paused", enabled: false }],
      listAutomationRuns: async () => [
        { runId: "active", outcome: "running", runnerIdentity: "runner" },
        { runId: "settled", outcome: "completed", runnerIdentity: "runner" },
        { runId: "raced", outcome: "running", runnerIdentity: "runner" },
      ],
      cancelAutomationRun: async (request: { runId: string }) => {
        calls.push(request);
        return request.runId === "active";
      },
    },
  };
  await flush(() => root.render(<ServiceProvider services={services as never}>
    <AgentBoundaryListSection {...scope} sandboxPolicy={initialPolicy().sandbox} enforcement="seatbelt" />
  </ServiceProvider>));
  for (const id of ["boundary-kill-switch-trigger", "boundary-kill-switch-confirm"]) {
    await flush(() => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  }
  assert.deepEqual(calls, [{ ...scope, runId: "active" }, { ...scope, runId: "raced" }]);
  const receipt = document.querySelector('[data-testid="boundary-kill-switch-result"]')!.textContent!;
  assert.match(receipt, /Cancellation requested for active/);
  assert.doesNotMatch(receipt, /raced|settled/);
});

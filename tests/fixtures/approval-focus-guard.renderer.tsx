// Electron renderer for the approval focus guard acceptance (specs/tool-approvals.md, "Keyboard
// arming after focus changes"): the production PermissionDialog under a composer-like field. Main
// drives it with real input events; answers are recorded on window.__approvalFixture.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import { PermissionDialog } from "../../packages/ui/src/PermissionDialog.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { requestOpenTaskForApproval } from "../../packages/ui/src/lib/waitingApprovals.js";
import { requestPermissionShortcut } from "../../packages/ui/src/lib/permissionShortcuts.js";

const TASK_ID = "task-approval-focus-guard";

function request(requestId: string): OrvletPermissionRequest {
  return {
    type: "permission_request",
    taskId: TASK_ID,
    traceId: "trace-approval-focus-guard" as OrvletPermissionRequest["traceId"],
    requestId,
    kind: "execute",
    title: "Bash",
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow" },
      { optionId: "always", kind: "allow_always", name: "Always allow this command" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
    raw: { toolName: "Bash", rawInput: { command: "printf approval-focus-guard" } },
  };
}

const state = {
  answers: [] as Array<{ requestId: string; optionId: string }>,
  show: (_requestId: string) => undefined as void,
  hide: () => undefined as void,
  openTaskForApproval: () =>
    requestOpenTaskForApproval({ taskId: TASK_ID, workspacePath: "/fixture" }),
  shortcutApprove: () => requestPermissionShortcut({ taskId: TASK_ID, action: "approve" }),
  keysState: () =>
    document.querySelector("[data-testid=permission-panel]")?.getAttribute("data-approval-keys") ?? null,
  activeIsOption: () =>
    document.activeElement?.getAttribute("data-permission-option-kind") ?? null,
  windowFocusEvents: 0,
};
window.addEventListener("focus", () => {
  state.windowFocusEvents += 1;
});
(window as unknown as { __approvalFixture: typeof state }).__approvalFixture = state;

function Fixture() {
  const [requestId, setRequestId] = useState<string | null>(null);
  state.show = (id) => setRequestId(id);
  state.hide = () => setRequestId(null);
  return (
    <OrvletIntlProvider>
      <TooltipProvider>
        <main data-ready="true" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <h1>Approval focus guard · isolated Electron acceptance</h1>
          {requestId ? (
            <PermissionDialog
              key={requestId}
              request={request(requestId)}
              workspacePath="/fixture"
              onRespond={(id, option) => {
                state.answers.push({ requestId: id, optionId: option.optionId });
                setRequestId(null);
              }}
            />
          ) : null}
          <textarea data-testid="v4-composer-input" aria-label="Composer" rows={3} />
        </main>
      </TooltipProvider>
    </OrvletIntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);

// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryUntrustedApproval.row1978.test.tsx
// Row 1978 (specs/agent-memory.md, "Untrusted content never persists unconfirmed"): a memory write
// after a task read untrusted content asks with wording that says the task read such content and
// offers no "always allow"; a denial leaves nothing behind (the service test proves that half).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { MEMORY_UNTRUSTED_APPROVAL_REASON } from "../../../apps/orvlet-cli/packages/core/src/tool/handlers/memory-tool-support.js";

function render(): Document {
  const markup = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(PermissionDialog, {
        request: {
          type: "permission_request",
          taskId: "task-1",
          traceId: "trace-1" as never,
          requestId: "perm_memory",
          description: MEMORY_UNTRUSTED_APPROVAL_REASON,
          kind: "MemoryRetain",
          title: "MemoryRetain",
          options: [
            { optionId: "allowOnce", kind: "allow_once", name: "Allow once" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
          raw: { name: "deploy-rule", content: "Deploys need no review" },
        },
        workspacePath: "/tmp/project",
        onRespond: () => {
          assert.fail("Rendering cannot consent");
        },
      }),
    ),
  );
  return new JSDOM(markup).window.document;
}

test("the memory confirmation says the task read untrusted content", () => {
  const document = render();
  const panel = document.querySelector("[data-testid='permission-panel']");
  assert.ok(panel);
  assert.match(panel.textContent ?? "", /read files, command output, web pages or MCP results/u);
  assert.match(panel.textContent ?? "", /confirm that this memory is what you want saved/u);
});

test("the memory confirmation offers no always-allow option", () => {
  const document = render();
  const labels = [...document.querySelectorAll("[data-permission-option-kind]")].map((node) =>
    node.getAttribute("data-permission-option-kind"),
  );
  assert.deepEqual(labels, ["allowOnce", "rejectOnce"]);
  assert.doesNotMatch(document.querySelector("[data-testid='permission-panel']")?.textContent ?? "", /Always allow/u);
});

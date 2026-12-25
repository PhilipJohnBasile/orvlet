// Electron renderer for the row 1396 secret-display acceptance: the production desktop tool cards
// (Bash execute card and generic card) and the production confirmation dialog, with tool rows whose
// command, output and error carry the shell forms the shared display detector masks.
import React from "react";
import { createRoot } from "react-dom/client";
import type { TaskChatToolCallTreeNode } from "../../packages/ui/src/lib/toolCallTree.js";
import { ToolCallBlock } from "../../packages/ui/src/ToolCallBlocks.js";
import { ConfirmDialogHost } from "../../packages/ui/src/ConfirmDialog.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";

export const FIXTURE_SECRET = "Zq7xV9mK2pL4wN8t";
const S = FIXTURE_SECRET;

const bash = {
  toolCall: {
    toolId: "bash-shell-forms",
    toolName: "Bash",
    kind: "execute",
    title: `echo "password=abc ${S}" >&2; PASSWORD=${S};echo hi`,
    input: { command: `PASSWORD=${S};echo hi && curl -u admin:${S} "https://api.example.com/v1?token=${S}&x=1"` },
    output: `\u001b[31mdb_pass=${S}\u001b[0m\n\uFF30\uFF21\uFF33\uFF33\uFF37\uFF2F\uFF32\uFF24=${S}\nmysql -p${S}`,
    status: "completed",
  },
  childToolCalls: [],
} as unknown as TaskChatToolCallTreeNode;

const generic = {
  toolCall: {
    toolId: "generic-shell-forms",
    toolName: "UnknownTool",
    kind: "unknown",
    title: `GITHUB_PAT=${S}`,
    input: { command: `PASSWORD="line1\n${S}"`, note: `set password ${S}` },
    output: { text: `secret_key_base = ${S}` },
    error: `pass​word=${S}`,
    status: "failed",
  },
  childToolCalls: [],
} as unknown as TaskChatToolCallTreeNode;

function Fixture() {
  return (
    <OrvletIntlProvider>
      <TooltipProvider>
        <main data-ready="true">
          <h1>Secret display masking · isolated Electron acceptance</h1>
          <div data-card="bash"><ToolCallBlock toolCallNode={bash} workspacePath="/fixture" /></div>
          <div data-card="generic"><ToolCallBlock toolCallNode={generic} workspacePath="/fixture" /></div>
          <ConfirmDialogHost />
        </main>
      </TooltipProvider>
    </OrvletIntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);

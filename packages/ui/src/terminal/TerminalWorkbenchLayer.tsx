/**
 * The workbench around one terminal session (specs/terminal-workbench.md): the Blocks panel, the
 * assist bar and the command editor, and the requests other parts send to this terminal
 * (toolbar buttons, keys, the context menu).
 */
import { useEffect, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import type { TerminalWorkbenchRequest } from "@/terminal/terminalInstanceRegistry.js";
import { TerminalAgentComposer } from "@/terminal/TerminalAgentComposer.js";
import { TerminalAssistBar } from "@/terminal/TerminalAssistBar.js";
import { TerminalBlocksPanel } from "@/terminal/TerminalBlocksPanel.js";
import { TerminalCommandEditor } from "@/terminal/TerminalCommandEditor.js";
import { addTerminalSelectionToChat, askOrvletAboutBlock, saveBlockBookmark, type TerminalWorkspaceTarget } from "@/terminal/terminalWorkbenchActions.js";
import { isLocalTerminalWorkspace, useTerminalEntry, useTerminalWorkbenchService } from "@/terminal/useTerminalWorkbench.js";
import { useTerminalAgentStatus } from "@/terminal/useTerminalAgentStatus.js";

export function TerminalWorkbenchLayer({ sessionId, workspacePath, workspaceKey }: { sessionId: string; workspacePath?: string; workspaceKey?: string }) {
  const entry = useTerminalEntry(sessionId);
  const service = useTerminalWorkbenchService();
  const [blocksOpen, setBlocksOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [commandModeSignal, setCommandModeSignal] = useState(0);
  const [agentInputOpen, setAgentInputOpen] = useState(false);
  // This layer is mounted for every retained terminal session, including inactive tabs, so it
  // must never acknowledge a finished pane: only the visible active tab's hook does that
  // (specs/herd.md, "Status"). Without this, an OSC 7501 `done` report is acked to idle by the
  // pane's own layer before the cockpit can show Finished (row 2490).
  const agent = useTerminalAgentStatus(entry?.services, sessionId, isLocalTerminalWorkspace(workspaceKey || workspacePath || entry?.workspaceKey || ""), { acknowledge: false }).get(sessionId);
  const key = workspaceKey || workspacePath || entry?.workspaceKey || "";
  const target: TerminalWorkspaceTarget = {
    workspacePath: workspacePath || entry?.cwd || "",
    ...(key && key !== workspacePath ? { workspaceIdentity: key } : {}),
  };
  const isLocal = isLocalTerminalWorkspace(key);

  useEffect(() => {
    if (!entry) return;
    const handle = (request: TerminalWorkbenchRequest) => {
      switch (request.kind) {
        case "blocks":
          setBlocksOpen((open) => !open);
          return;
        case "editor":
          setEditorOpen((open) => !open);
          return;
        case "commandMode":
          setCommandModeSignal((value) => value + 1);
          return;
        case "agentInput":
          setAgentInputOpen((open) => !open);
          return;
        case "askBlock": {
          const block = entry.tracker.getBlock(request.blockId);
          if (!block) return;
          const where = askOrvletAboutBlock(target, block, entry.tracker);
          toast(where === "composer" ? "Added to the conversation. Review it and send." : "Added to the new task draft. Review it and send.");
          return;
        }
        case "addSelection": {
          const where = addTerminalSelectionToChat(target, { tabTitle: entry.label, terminalId: entry.terminalId, selection: request.text });
          if (where === "empty") return;
          toast(where === "composer" ? "Added the selection to the conversation. Review it and send." : "Added the selection to the new task draft. Review it and send.");
          return;
        }
        case "bookmarkBlock": {
          const block = entry.tracker.getBlock(request.blockId);
          if (!block) return;
          if (!service) {
            toast("Not available in this window.");
            return;
          }
          const action = block.bookmarkId
            ? service.removeBookmark({ workspaceKey: key, id: block.bookmarkId }).then(() => entry.tracker.setBookmark(block.id, undefined))
            : saveBlockBookmark({ service, workspaceKey: key, tracker: entry.tracker, block }).then(() => undefined);
          void action.catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)));
          return;
        }
      }
    };
    entry.requestListeners.add(handle);
    return () => {
      entry.requestListeners.delete(handle);
    };
  });

  if (!entry) return null;
  return (
    <>
      <TerminalAssistBar entry={entry} target={target} service={service} isLocal={isLocal} commandModeSignal={commandModeSignal} />
      {agentInputOpen && agent?.agent ? (
        <TerminalAgentComposer entry={entry} agent={agent} onClose={() => setAgentInputOpen(false)} />
      ) : null}
      {editorOpen ? <TerminalCommandEditor entry={entry} onClose={() => setEditorOpen(false)} /> : null}
      {blocksOpen ? (
        <TerminalBlocksPanel entry={entry} target={target} workspaceKey={key} service={service} onClose={() => setBlocksOpen(false)} />
      ) : null}
    </>
  );
}

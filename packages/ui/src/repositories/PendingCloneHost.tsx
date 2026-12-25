// One per window (row 3037, specs/repository-clone-and-discovery.md "Background clone"): reads the status of the
// background clones the Local Host runs, opens a finished clone as a project, tells the person when one fails (with
// Retry) and delivers the first prompt that was held, only once the clone has finished and the project is open.
import { useEffect, useMemo, useRef } from "react";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { requestOpenWorkspacePath } from "@/lib/workspaceOpenRequests.js";
import { retryBackgroundClone } from "@/repositories/backgroundClone.js";
import { usePendingCloneStore, type PendingClone } from "@/store/pendingCloneStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const POLL_MS = 500;

/** Sends the held prompt as the first input of a new task in the opened project. Runs once per entry. */
function HeldPromptWorker({ entry }: { entry: PendingClone }) {
  const { sendCommand } = useV4Conversation();
  const sentRef = useRef(false);
  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    const store = usePendingCloneStore.getState();
    store.patch(entry.entryId, { delivery: "sending" });
    const envelope = createCommandEnvelope({
      type: "createSession",
      sessionId: null,
      payload: { workspaceId: workspaceKeyOf({ workspacePath: entry.destination }), firstInput: { text: entry.heldPrompt, mode: "build", planEnabled: false } },
    });
    pendingCommandRegistry.record(envelope);
    void sendCommand(envelope)
      .then((ack) => {
        pendingCommandRegistry.applyAck(envelope, ack);
        if (ack.status === "accepted" && ack.result?.type === "createSession") {
          usePendingCloneStore.getState().patch(entry.entryId, { delivery: "sent", taskId: ack.result.sessionId });
          return;
        }
        usePendingCloneStore.getState().patch(entry.entryId, { delivery: "failed", deliveryError: "Orvlet could not start the task. Check the project's default model." });
      })
      .catch((error: unknown) => {
        logger.warn("[clone] held prompt could not be sent", { error });
        usePendingCloneStore.getState().patch(entry.entryId, { delivery: "failed", deliveryError: "Orvlet could not start the task." });
      });
  }, [entry.destination, entry.entryId, entry.heldPrompt, sendCommand]);
  return null;
}

export function PendingCloneHost() {
  const { gitService } = useBaseWorkspaceServices();
  const entries = usePendingCloneStore((state) => state.entries);
  const tabs = useTabStore((state) => state.tabs);
  const openedPaths = useMemo(() => tabs.filter(isWorkspaceTab).map((tab) => tab.workspacePath), [tabs]);
  const latest = useRef({ gitService });
  latest.current = { gitService };
  const running = entries.filter((entry) => entry.state === "running" && entry.cloneId);
  const runningKey = running.map((entry) => `${entry.entryId}:${entry.cloneId}`).join(",");

  // Read each running clone's status; a finished one is handled exactly once (its state leaves "running").
  useEffect(() => {
    if (!runningKey) return undefined;
    const timer = window.setInterval(() => {
      for (const entry of usePendingCloneStore.getState().entries.filter((candidate) => candidate.state === "running" && candidate.cloneId)) {
        void latest.current.gitService.getCloneStatus({ cloneId: entry.cloneId! }).then((status) => {
          const current = usePendingCloneStore.getState().entries.find((candidate) => candidate.entryId === entry.entryId);
          if (!status || !current || current.cloneId !== entry.cloneId || current.state !== "running") return;
          const store = usePendingCloneStore.getState();
          if (status.state === "running") {
            store.patch(entry.entryId, { phase: status.phase, percent: status.percent, fellBackToHttps: status.fellBackToHttps === true });
            return;
          }
          if (status.state === "succeeded") {
            store.patch(entry.entryId, { state: "succeeded", phase: "done", percent: 100, fellBackToHttps: status.fellBackToHttps === true, opened: true });
            requestOpenWorkspacePath(status.destination);
            toast(`Cloned ${entry.name}`);
            return;
          }
          store.patch(entry.entryId, { state: status.state, error: status.error ?? (status.state === "cancelled" ? "The clone was cancelled." : "The clone failed.") });
          if (status.state === "failed") {
            toast(`Cloning ${entry.name} failed: ${status.error ?? "unknown error"}`, {
              variant: "warning",
              actionLabel: "Retry",
              onAction: () => {
                const failed = usePendingCloneStore.getState().entries.find((candidate) => candidate.entryId === entry.entryId);
                if (failed) void retryBackgroundClone(latest.current.gitService, failed);
              },
              dedupeKey: `clone-failed:${entry.entryId}`,
            });
          }
        });
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [runningKey]);

  return (
    <>
      {entries
        .filter((entry) => entry.state === "succeeded" && entry.opened && entry.heldPrompt.trim() !== "" && entry.delivery === "holding" && openedPaths.includes(entry.destination))
        .map((entry) => (
          <V4PaneConversationProvider key={`held:${entry.entryId}`} scope={{ workspacePath: entry.destination }}>
            <HeldPromptWorker entry={entry} />
          </V4PaneConversationProvider>
        ))}
    </>
  );
}

import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { IPlatformService } from "@orvlet/shared";
import {
  buildSelectedTextAiActionPrompt,
  validateSelectedTextAiActionResult,
  resolveSelectedTextActionModel,
} from "@orvlet/shared/selected-text-ai-actions";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isWorkspaceTab, type TabStoreState } from "@/store/tabStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import {
  canReplaceSelection,
  replaceUnavailableMessage,
  SelectedTextAiActionSession,
  type SelectedTextAiActionView,
} from "@/root/selectedTextAiActionSession.js";

interface WorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

type SelectedTextAiActionWorkspaceState = Pick<
  TabStoreState,
  "activeTabId" | "activeWorkspaceIdentity" | "activeWorkspacePath" | "tabs"
>;

const SELECTION_PREVIEW_CHARS = 280;

export function selectSelectedTextAiActionWorkspace(
  state: SelectedTextAiActionWorkspaceState,
): WorkspaceTarget | null {
  const path = state.activeWorkspacePath?.trim();
  if (!path) return null;
  const active = state.activeTabId ? state.tabs.find((tab) => tab.id === state.activeTabId) : null;
  const workspaceTab = active && isWorkspaceTab(active) ? active : null;
  const identity = state.activeWorkspaceIdentity?.trim() || undefined;
  return {
    workspacePath: path,
    ...(identity ? { workspaceIdentity: identity } : {}),
    ...(workspaceTab?.remoteSessionId ? { remoteSessionId: workspaceTab.remoteSessionId } : {}),
  };
}

function describeView(view: SelectedTextAiActionView | null, replaceOffered: boolean): string {
  switch (view?.phase) {
    case "notReplaced":
      return view.notice ?? "Nothing was replaced.";
    case "replacing":
      return "Checking that the selection is unchanged…";
    case "review":
      return replaceOffered
        ? "Review the result. The selection in the other app changes only if you choose Replace selection while it is still selected."
        : replaceUnavailableMessage(view.request.replaceTarget);
    case "waiting":
      return "Waiting for the active workspace to be ready…";
    default:
      return "The active workspace's model is processing the selection. Nothing is replaced until you review the result.";
  }
}

/**
 * Runs a saved action for a Services selection (specs/selected-text-ai-actions-v153-row-1409.md):
 * the active workspace's model generates the text, then the user reviews it and explicitly chooses
 * Replace selection; anything else leaves the other app's selection unchanged.
 */
export function SelectedTextAiActionIntake({
  platform,
  enabled,
}: {
  platform: IPlatformService;
  enabled: boolean;
}) {
  const workspace = useTabStore(useShallow(selectSelectedTextAiActionWorkspace));
  const resolution = useWorkspaceServicesResolution(
    workspace?.workspacePath,
    workspace?.remoteSessionId,
    workspace?.workspaceIdentity,
  );
  const latest = useRef({ platform, enabled, workspace, resolution });
  latest.current = { platform, enabled, workspace, resolution };
  const [view, setView] = useState<SelectedTextAiActionView | null>(null);
  const sessionRef = useRef<SelectedTextAiActionSession | null>(null);

  useEffect(() => {
    sessionRef.current?.readinessChanged();
  }, [workspace, resolution.rpcReady]);

  useEffect(() => {
    if (!enabled || !platform.onSelectedTextAiActionRequested) return;
    const session = new SelectedTextAiActionSession({
      complete: (completion) => latest.current.platform.completeSelectedTextAiAction?.(completion),
      isEnabled: () => latest.current.enabled,
      isReady: () => latest.current.workspace !== null && latest.current.resolution.rpcReady,
      notify: (message, variant) => toast(message, { variant, durationMs: 8000 }),
      onChange: setView,
      generate: async (request, signal) => {
        const target = latest.current.workspace;
        const services = latest.current.resolution.services;
        if (!target) throw new Error("No workspace is open.");
        const cancel = () =>
          void services.orvletAgentService
            .cancelWorkspaceText({ ...target, operationId: request.requestId })
            .catch(() => undefined);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const modelView = await services.modelSelectionService.getView();
          signal.throwIfAborted();
          const choice = resolveSelectedTextActionModel(
            request.action,
            modelView.preferredSelection,
            (candidate) => modelView.providers.some((provider) => provider.providerId === candidate.providerId && provider.models.some((model) => model.modelId === candidate.modelId)),
          );
          if (!choice) throw new Error("No model is selected for this workspace.");
          if (choice.pinnedUnavailable) toast("This action's model is no longer available; the workspace's model was used.", { variant: "info", durationMs: 6000 });
          const selection = choice.selection;
          const generated = await services.orvletAgentService.generateWorkspaceText({
            ...target,
            selection,
            prompt: buildSelectedTextAiActionPrompt(request.action, request.selectedText),
            querySource: "selected_text_ai_action",
            maxOutputTokens: 2048,
            requestTimeoutMs: 165_000,
            operationId: request.requestId,
            tools: [],
          });
          return validateSelectedTextAiActionResult(generated.text);
        } catch (error) {
          if (!signal.aborted) {
            logger.warn("[selected-text-ai] action generation failed", {
              errorName: error instanceof Error ? error.name : "unknown",
            });
          }
          throw error;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      },
    });
    sessionRef.current = session;
    const unsubscribeRequest = platform.onSelectedTextAiActionRequested((request) => session.receive(request));
    const unsubscribeCancel = platform.onSelectedTextAiActionCancelled?.((requestId) =>
      session.cancelledByMain(requestId),
    );
    const unsubscribeOutcome = platform.onSelectedTextAiActionReplaceOutcome?.((outcome) =>
      session.replaceOutcome(outcome),
    );
    return () => {
      unsubscribeRequest();
      unsubscribeCancel?.();
      unsubscribeOutcome?.();
      session.dispose();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, [enabled, platform]);

  const requestId = view?.request.requestId;
  const selectedText = view?.request.selectedText ?? "";
  const showsResult = view?.phase === "review" || view?.phase === "replacing" || view?.phase === "notReplaced";
  const replaceOffered = view ? canReplaceSelection(view.request) : false;
  const copyResult = () => {
    const result = view?.result;
    if (result === undefined) return;
    void (latest.current.platform.writeClipboardText?.(result) ?? navigator.clipboard.writeText(result)).then(
      () => toast("Result copied.", { variant: "info", durationMs: 4000 }),
      () => toast("The result could not be copied.", { variant: "warning", durationMs: 8000 }),
    );
  };
  const preview =
    selectedText.length > SELECTION_PREVIEW_CHARS
      ? `${selectedText.slice(0, SELECTION_PREVIEW_CHARS)}…`
      : selectedText;
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(open) => {
        if (!open && requestId) sessionRef.current?.decline(requestId);
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-testid="selected-text-ai-action-dialog"
        data-phase={view?.phase ?? ""}
      >
        <DialogHeader>
          <DialogTitle className="text-ui-lg">{view?.request.action.name ?? "Selected-text action"}</DialogTitle>
          <DialogDescription className="text-ui-sm">
            {describeView(view, replaceOffered)}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <p className="text-ui-xs text-foreground-subtle">
            Selected text ({selectedText.length.toLocaleString("en-US")} characters)
          </p>
          <pre
            className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 px-3 py-2 text-ui-sm text-foreground-subtle"
            data-testid="selected-text-ai-action-selection"
          >
            {preview}
          </pre>
          {showsResult ? (
            <>
              <p className="text-ui-xs text-foreground-subtle">Result</p>
              <pre
                className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border px-3 py-2 text-ui-sm text-foreground"
                data-testid="selected-text-ai-action-result"
              >
                {view.result}
              </pre>
            </>
          ) : (
            <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Spinner className="size-4" />
              {view?.phase === "waiting" ? "Waiting for the workspace…" : "Generating…"}
            </div>
          )}
        </div>
        <DialogFooter>
          {view?.phase === "review" && replaceOffered ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="selected-text-ai-action-decline"
                onClick={() => requestId && sessionRef.current?.decline(requestId)}
              >
                Don't replace
              </Button>
              <Button
                type="button"
                data-testid="selected-text-ai-action-replace"
                onClick={() => requestId && sessionRef.current?.replace(requestId)}
              >
                Replace selection
              </Button>
            </>
          ) : (view?.phase === "review" && !replaceOffered) || view?.phase === "notReplaced" ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="selected-text-ai-action-close"
                onClick={() => requestId && sessionRef.current?.decline(requestId)}
              >
                Close
              </Button>
              <Button type="button" data-testid="selected-text-ai-action-copy" onClick={copyResult}>
                Copy result
              </Button>
            </>
          ) : view?.phase === "replacing" ? (
            <Button type="button" disabled data-testid="selected-text-ai-action-replacing">
              <Spinner className="size-4" />
              Replacing…
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              data-testid="selected-text-ai-action-cancel"
              onClick={() => requestId && sessionRef.current?.decline(requestId)}
            >
              Cancel
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

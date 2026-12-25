// First-use folder trust prompt (specs/tool-approvals.md, "Folder trust"). Shown for the active
// project tab when its host is migrated and the folder was never decided.
import { useState } from "react";
import {
  TID_FOLDER_TRUST_ACCEPT,
  TID_FOLDER_TRUST_DECLINE,
  TID_FOLDER_TRUST_PROMPT,
} from "@orvlet/shared";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useFolderTrust } from "@/hooks/useFolderTrust.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

/** Keys the user closed without answering, so the prompt does not reopen while the tab stays. */
const dismissedThisRun = new Set<string>();

export function FolderTrustPrompt() {
  const { intl } = useOrvletIntl();
  const settings = useOptionalSettingsSnapshot();
  const onboardingDialogOpen = useOrvletStoreWithDefault((state) => state.onboardingDialogOpen, false);
  const active = useTabStore(
    useShallow((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
      if (!tab || !isWorkspaceTab(tab) || tab.workspacePurpose === "conversation") return null;
      if (tab.availability === "unavailable-local-directory") return null;
      return {
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        remoteSessionId: tab.remoteSessionId,
        remoteTarget: tab.remoteTarget,
      };
    }),
  );
  const { view, unavailable, decide } = useFolderTrust(active ?? {}, settings);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [, setDismissVersion] = useState(0);

  const key = view?.key ?? null;
  const open =
    !onboardingDialogOpen &&
    Boolean(active) &&
    !unavailable &&
    view !== null &&
    !view.error &&
    view.migrated &&
    view.state === "unknown" &&
    key !== null &&
    !dismissedThisRun.has(key);
  if (!open || !active) return null;

  const isStarterFolder = active.workspacePath.endsWith("/Application Support/OrvletMac/Workspace");
  const remoteHost =
    active.remoteTarget?.kind === "ssh"
      ? active.remoteTarget.host
      : active.remoteSessionId
        ? active.workspaceIdentity?.trim() || undefined
        : undefined;
  const scopeLabel = remoteHost
    ? `Remote workspace · ${remoteHost}`
    : isStarterFolder
      ? "Orvlet starter workspace on this Mac"
      : null;

  const answer = (decision: "trusted" | "untrusted") => {
    setBusy(true);
    setSaveError(null);
    decide(decision, "prompt")
      .catch((error: unknown) => {
        logger.warn("[folder-trust] could not save the decision", error);
        setSaveError("Couldn't save your workspace choice. Try again.");
      })
      .finally(() => setBusy(false));
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && key) {
          dismissedThisRun.add(key);
          setDismissVersion((value) => value + 1);
        }
      }}
    >
      <DialogContent
        data-testid={TID_FOLDER_TRUST_PROMPT}
        className="w-[min(520px,calc(100vw-2rem))] max-w-none"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle className="text-ui-lg font-medium">Trust this workspace?</DialogTitle>
          {scopeLabel ? (
            <p className="text-ui-sm font-medium text-foreground-subtle">{scopeLabel}</p>
          ) : null}
          <p className="mt-1 rounded-lg border border-border bg-panel px-3 py-2 font-mono text-ui-sm break-words text-foreground select-all">
            {active.workspacePath}
          </p>
          <DialogDescription asChild>
            <dl className="space-y-3 pt-1 text-ui-base leading-relaxed text-foreground-subtle">
              <div className="space-y-0.5">
                <dt className="font-medium text-foreground">{intl.formatMessage({ id: "settings.trust.accept" })}</dt>
                <dd>{intl.formatMessage({ id: "settings.trust.promptBodyTrusted" })}</dd>
              </div>
              <div className="space-y-0.5">
                <dt className="font-medium text-foreground">{intl.formatMessage({ id: "settings.trust.decline" })}</dt>
                <dd>{intl.formatMessage({ id: "settings.trust.promptBodyUntrusted" })}</dd>
              </div>
            </dl>
          </DialogDescription>
          {saveError ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {saveError}
            </p>
          ) : null}
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="secondary"
            size="lg"
            disabled={busy}
            data-testid={TID_FOLDER_TRUST_DECLINE}
            onClick={() => answer("untrusted")}
          >
            {intl.formatMessage({ id: "settings.trust.decline" })}
          </Button>
          <Button
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid={TID_FOLDER_TRUST_ACCEPT}
            onClick={() => answer("trusted")}
          >
            {intl.formatMessage({ id: "settings.trust.accept" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

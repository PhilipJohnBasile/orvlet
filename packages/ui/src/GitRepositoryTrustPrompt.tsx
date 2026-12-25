// Repository trust prompt for user Git actions (specs/git-hardening.md, "Prompt"). Shown when a Host
// rejects a Git action with GIT_REPOSITORY_TRUST_REQUIRED; lists every configuration key and hook the
// repository would run, then saves the user's choice on that Host and lets the action continue.
import { useState } from "react";
import type { GitRepositoryTrustDecisionValue, GitRepositoryTrustItemView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useGitRepositoryTrustStore } from "@/store/gitRepositoryTrustStore.js";

export const TID_GIT_REPOSITORY_TRUST_PROMPT = "git-repository-trust-prompt";
export const TID_GIT_REPOSITORY_TRUST_ACCEPT = "git-repository-trust-accept";
export const TID_GIT_REPOSITORY_TRUST_DECLINE = "git-repository-trust-decline";

function itemKey(item: GitRepositoryTrustItemView): string {
  return item.kind === "config" ? `config:${item.scope}:${item.key}:${item.value ?? ""}` : `${item.kind}:${item.path}`;
}

export function GitRepositoryTrustPrompt() {
  const { intl } = useOrvletIntl();
  const pending = useGitRepositoryTrustStore((state) => state.pending);
  const settle = useGitRepositoryTrustStore((state) => state.settle);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (!pending) return null;

  const answer = (decision: GitRepositoryTrustDecisionValue) => {
    setBusy(true);
    setFailure(null);
    pending
      .save(decision)
      .then(() => settle(decision))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[git-trust] could not save the decision", error);
        setFailure(intl.formatMessage({ id: "git.trust.saveFailed" }, { message }));
      })
      .finally(() => setBusy(false));
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) {
          setFailure(null);
          settle(null);
        }
      }}
    >
      <DialogContent data-testid={TID_GIT_REPOSITORY_TRUST_PROMPT} className="w-[min(640px,calc(100vw-2rem))] max-w-none">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "git.trust.title" })}</DialogTitle>
          <DialogDescription className="break-words">
            {intl.formatMessage(
              { id: "git.trust.body" },
              { path: pending.data.workspaceIdentity?.trim() || pending.data.workspacePath },
            )}
          </DialogDescription>
        </DialogHeader>
        <ul
          aria-label={intl.formatMessage({ id: "git.trust.itemsLabel" })}
          className="max-h-64 overflow-y-auto rounded-md border px-3 py-2 font-mono text-ui-sm"
        >
          {pending.data.items.map((item) => (
            <li key={itemKey(item)} className="break-all py-0.5">
              {item.kind === "config"
                ? intl.formatMessage(
                    { id: "git.trust.configItem" },
                    { key: item.key, value: item.value ?? "true", scope: item.scope },
                  )
                : item.kind === "hook"
                  ? intl.formatMessage({ id: "git.trust.hookItem" }, { name: item.name, path: item.path })
                  : intl.formatMessage({ id: "git.trust.fileItem" }, { path: item.path })}
            </li>
          ))}
        </ul>
        {failure ? <p className="text-ui-sm text-destructive">{failure}</p> : null}
        <DialogFooter>
          <Button
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid={TID_GIT_REPOSITORY_TRUST_DECLINE}
            onClick={() => answer("declined")}
          >
            {intl.formatMessage({ id: "git.trust.decline" })}
          </Button>
          <Button
            size="lg"
            disabled={busy}
            data-testid={TID_GIT_REPOSITORY_TRUST_ACCEPT}
            onClick={() => answer("trusted")}
          >
            {intl.formatMessage({ id: "git.trust.accept" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

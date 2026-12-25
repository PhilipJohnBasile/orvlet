// Settings → Advanced → Learned shortcuts (specs/learned-shortcut-replay.md): the recorded requests
// of the open local project, their resolved steps and the scope each replay offers again. The panel
// is the same one a matched replay shows; here it is the review mode and replay starts from the
// composer, never from this page.
import { useCallback, useEffect, useState } from "react";
import type { LearnedShortcutPanelEntry } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ShortcutReplayPanel } from "@/shortcuts/ShortcutReplayPanel.js";

export function LearnedShortcutsSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}): React.JSX.Element | null {
  const service = useOptionalBaseWorkspaceServices()?.learnedShortcutService ?? null;
  const { intl } = useOrvletIntl();
  const [entries, setEntries] = useState<LearnedShortcutPanelEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const local = Boolean(workspacePath) && !workspaceIdentity?.trim();

  const load = useCallback(() => {
    if (!service || !workspacePath) return;
    void service
      .list({ workspacePath })
      .then((next) => setEntries(next))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, [service, workspacePath]);

  useEffect(load, [load]);

  if (!service) return null;
  if (!local || !workspacePath) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="learned-shortcuts-needs-project">
        Open a local project to see its learned shortcuts.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="learned-shortcuts-section">
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      {entries === null ? (
        <p className="text-ui-sm text-foreground-subtle">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="learned-shortcuts-empty">
          {intl.formatMessage({ id: "shortcutReplay.reviewEmpty" })}
        </p>
      ) : (
        entries.map((entry) => (
          <div key={entry.id} className="rounded-lg border border-border p-3" data-testid="learned-shortcut-entry" data-shortcut-id={entry.id}>
            <ShortcutReplayPanel
              mode="review"
              trigger={entry.trigger}
              steps={entry.steps.map((step) => ({
                number: step.number,
                tool: step.tool,
                detail: step.detail,
                approvalScope: step.approvalScope,
                status: "recorded" as const,
              }))}
              onApprove={() => undefined}
              onDeny={() => undefined}
            />
            <Button
              type="button"
              variant="outline"
              data-testid="learned-shortcut-forget"
              className="mt-2"
              onClick={() => {
                void service.forget({ workspacePath, id: entry.id }).then(() => load());
              }}
            >
              {intl.formatMessage({ id: "shortcutReplay.forget" })}
            </Button>
          </div>
        ))
      )}
    </div>
  );
}

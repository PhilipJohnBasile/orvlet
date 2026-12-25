/**
 * Composer chip for instructions applied every turn (specs/personalization.md). Shown when your
 * instructions or the project's will be sent with the next turn, or when the project's are skipped
 * because the folder is not trusted. Clicking opens Settings → Personalization. Local projects only.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { RepeatIcon } from "lucide-react";
import type { AlwaysInstructionsView } from "@orvlet/shared/always-instructions";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useBackgroundActivity, useBackgroundTicker } from "@/hooks/useBackgroundActivity.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

/**
 * Fallback re-read for edits made in an editor while this window stays focused. Focus, becoming
 * visible and a settings broadcast re-read at once; the fallback follows the background activity
 * refresh interval when that is longer and stops while hidden or paused.
 */
const MIN_REFRESH_MS = 30_000;

function sameView(left: AlwaysInstructionsView | null, right: AlwaysInstructionsView | null): boolean {
  return left === right || (left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right));
}

export function describeAlwaysInstructionsChip(view: AlwaysInstructionsView | null): {
  label: string;
  tooltip: string;
  warning: boolean;
} | null {
  if (!view) return null;
  const sources = [view.user.applied ? "Your instructions" : null, view.project?.applied ? "This project's instructions" : null].filter(
    (source): source is string => source !== null,
  );
  const skipped = view.project?.skippedReason;
  if (sources.length === 0 && !skipped) return null;
  if (skipped) {
    return {
      label: sources.length > 0 ? "Every turn: project skipped" : "Every turn: skipped",
      tooltip: `${sources.length > 0 ? `Sent with every turn: ${sources.join(" and ")}. ` : ""}This project's instructions are not used: ${skipped}`,
      warning: true,
    };
  }
  return { label: "Every turn", tooltip: `Sent with every turn: ${sources.join(" and ")}. Open settings.`, warning: false };
}

function AlwaysInstructionsChipImpl({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const service = useOptionalBaseWorkspaceServices()?.projectKnowledgeService ?? null;
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const platform = useOptionalPlatform();
  const background = useBackgroundActivity();
  const [view, setView] = useState<AlwaysInstructionsView | null>(null);
  const local = isLocalAuthoringTarget({ workspaceIdentity });
  const generation = useRef(0);

  const read = useCallback(() => {
    if (!service || !local) return;
    const current = generation.current;
    void service
      .getAlwaysInstructions({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((next) => {
        if (current === generation.current) setView((previous) => (sameView(previous, next) ? previous : next));
      })
      .catch(() => {
        if (current === generation.current) setView(null);
      });
  }, [local, service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    generation.current += 1;
    if (!service || !local) return undefined;
    read();
    // Becoming visible again re-reads through the ticker's resume.
    window.addEventListener("focus", read);
    const offSettings = platform?.onSettingsChanged?.(read);
    return () => {
      generation.current += 1;
      window.removeEventListener("focus", read);
      offSettings?.();
    };
  }, [local, platform, read, service]);

  useBackgroundTicker(
    read,
    service && local ? Math.max(MIN_REFRESH_MS, background.refreshMs ?? MIN_REFRESH_MS) : null,
  );

  const onClick = useCallback(() => {
    setPendingSettingsSectionIntent("personalization");
    openSettingsTab?.();
  }, [openSettingsTab]);

  const chip = local ? describeAlwaysInstructionsChip(view) : null;
  if (!chip) return null;
  return (
    <ControlHintTooltip title={chip.tooltip}>
      <Button
        type="button"
        variant="ghost"
        size="default"
        data-testid="always-instructions-chip"
        data-always-instructions={chip.warning ? "skipped" : "applied"}
        aria-label={chip.tooltip}
        onClick={onClick}
        className="h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base"
      >
        <RepeatIcon className={"size-4 shrink-0 " + (chip.warning ? "text-warning" : "")} aria-hidden />
        <span className="hidden whitespace-nowrap @xl/composer:inline-flex">{chip.label}</span>
      </Button>
    </ControlHintTooltip>
  );
}

export const AlwaysInstructionsChip = memo(AlwaysInstructionsChipImpl);

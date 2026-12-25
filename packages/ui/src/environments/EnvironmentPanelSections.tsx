// Environment panel sections: environment actions and the preview color scheme
// (specs/project-environments.md, "Interface" and "Color scheme").
import { useState } from "react";
import { Loader2, Moon, SquareTerminal, Sun, SunMoon } from "lucide-react";
import type { EnvironmentRunSnapshot, ProjectEnvironmentAction } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { ENVIRONMENT_ACTION_ICONS } from "@/environments/environmentActionIcons.js";
import {
  useEnvironmentBrowserBridgeStore,
  type PreviewColorScheme,
} from "@/environments/environmentBrowserBridge.js";
import { errorText } from "@/environments/environmentUiModel.js";
import { requestRunInTerminal } from "@/git-action-menu/gitAuthProblem.js";

const COLOR_SCHEME_OPTIONS: Array<{
  id: PreviewColorScheme | null;
  label: string;
  icon: typeof Sun;
}> = [
  { id: null, label: "System", icon: SunMoon },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
];

/** Color scheme of the last preview this workspace opened (specs/project-environments.md). */
export function PreviewColorSchemeRow({ workspaceKey }: { workspaceKey: string }) {
  const platform = useOptionalPlatform();
  const preview = useEnvironmentBrowserBridgeStore(
    (state) => state.lastOpenedByWorkspace[workspaceKey] ?? null,
  );
  const [pending, setPending] = useState<PreviewColorScheme | null | undefined>(undefined);
  const setColorScheme = platform?.browserViewSetColorScheme;
  if (!preview || !setColorScheme) return null;

  const choose = async (scheme: PreviewColorScheme | null) => {
    setPending(scheme);
    try {
      await setColorScheme.call(platform, { tabId: preview.tabId, scheme });
      useEnvironmentBrowserBridgeStore
        .getState()
        .setPreviewColorScheme(workspaceKey, preview.tabId, scheme);
    } catch (cause) {
      toast(`Preview colors: ${errorText(cause)}`, {
        variant: "warning",
        dedupeKey: "environments:preview-colors",
      });
    } finally {
      setPending(undefined);
    }
  };

  return (
    <div
      className="mt-1 flex min-w-0 items-center justify-between gap-2"
      data-testid="environment-preview-color-scheme"
    >
      <div className="min-w-0 truncate text-ui-sm text-foreground-subtle" title={preview.url}>
        Preview colors
      </div>
      <div className="flex items-center gap-0.5" role="group" aria-label="Preview colors">
        {COLOR_SCHEME_OPTIONS.map((option) => {
          const selected = preview.colorScheme === option.id;
          return (
            <Button
              key={option.label}
              size="icon-sm"
              variant="ghost"
              aria-label={`Preview in ${option.label} colors`}
              title={option.id ? `Preview in ${option.label} colors` : "Follow the system colors"}
              aria-pressed={selected}
              disabled={pending !== undefined}
              data-testid={`environment-preview-color-${option.label.toLowerCase()}`}
              className={cn(selected && "!bg-selected")}
              onClick={() => void choose(option.id)}
            >
              {pending === option.id ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <option.icon className="size-4" />
              )}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export function EnvironmentActionsSection({
  actions,
  runs,
  disabledReason,
  onRunAction,
}: {
  actions: ProjectEnvironmentAction[];
  runs: EnvironmentRunSnapshot[];
  disabledReason?: string;
  onRunAction: (action: ProjectEnvironmentAction) => void;
}) {
  return (
    <section className="min-w-0" data-testid="environment-panel-actions">
      <div className="mb-1 text-ui-sm font-medium text-foreground-subtle">Actions</div>
      <div className="flex min-w-0 flex-wrap gap-1">
        {actions.map((action) => {
          const Icon = ENVIRONMENT_ACTION_ICONS[action.icon ?? "run"];
          const running = runs.some(
            (run) => run.kind === "action" && run.targetId === action.id && run.status === "running",
          );
          return (
            <span key={action.id} className="inline-flex items-center gap-0.5">
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(disabledReason)}
                title={disabledReason ?? `Run: ${action.command}`}
                data-testid={`environment-panel-action-${action.id}`}
                onClick={() => onRunAction(action)}
              >
                {running ? <Loader2 className="size-3.5 animate-spin" /> : <Icon className="size-3.5" />}
                {action.name}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={Boolean(disabledReason)}
                title={disabledReason ?? `Run in a terminal tab: ${action.command}`}
                aria-label={`Run ${action.name} in a terminal tab`}
                data-testid={`environment-panel-action-terminal-${action.id}`}
                onClick={() => requestRunInTerminal(action.command)}
              >
                <SquareTerminal className="size-3.5" />
              </Button>
            </span>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Composer chip with the project's effective command sandbox (specs/command-sandbox.md). Hidden
 * while nothing is configured (the behavior before the feature); otherwise it shows the mode, or
 * "Not sandboxed on this system", and opens Settings → Command sandbox when clicked.
 */
import { memo, useCallback } from "react";
import { ShieldAlertIcon, ShieldCheckIcon, ShieldOffIcon } from "lucide-react";
import { isSandboxedCommandMode } from "@orvlet/shared/command-sandbox";
import { describeCommandSandboxStatus } from "@orvlet/shared/command-sandbox-labels";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { useCommandSandboxSettings } from "@/hooks/useCommandSandboxSettings.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

type ChipState = "sandboxed" | "unenforced" | "off" | "error";

function CommandSandboxStatusChipImpl(props: { workspacePath?: string; workspaceIdentity?: string }) {
  const services = useOptionalServices();
  if (!services) return null;
  return <CommandSandboxStatusChipMounted {...props} />;
}

function CommandSandboxStatusChipMounted({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
}) {
  const { view } = useCommandSandboxSettings({ workspacePath, workspaceIdentity });
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const onClick = useCallback(() => {
    setPendingSettingsSectionIntent("commandSandbox");
    openSettingsTab?.();
  }, [openSettingsTab]);

  if (!view) return null;
  const policy = view.effective.policy;
  if (!view.error && view.effective.source === "builtin") return null;
  const state: ChipState = view.error
    ? "error"
    : !isSandboxedCommandMode(policy.mode)
      ? "off"
      : view.enforcement === "none"
        ? "unenforced"
        : "sandboxed";
  const label =
    state === "error"
      ? "Sandbox settings invalid"
      : describeCommandSandboxStatus({ policy, enforcement: view.enforcement });
  const tooltip =
    state === "sandboxed"
      ? `${label}.${policy.autoApprove ? " Commands inside the sandbox run without asking; leaving it always asks." : ""} Open settings.`
      : state === "unenforced"
        ? "A sandbox is selected, but this system cannot enforce it; commands run without a sandbox. Open settings."
        : state === "error"
          ? "The command sandbox settings file is invalid, so commands run without a sandbox. Open settings."
          : "Commands run without a sandbox. Open settings.";
  const Icon = state === "sandboxed" ? ShieldCheckIcon : state === "off" ? ShieldOffIcon : ShieldAlertIcon;

  return (
    <ControlHintTooltip title={tooltip}>
      <Button
        type="button"
        variant="ghost"
        size="default"
        data-testid="command-sandbox-status-chip"
        data-command-sandbox-state={state}
        // Collapses before the permission mode label (specs/composer-controls.md, "Collapse order").
        data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.commandSandboxStatus}
        aria-label={label}
        onClick={onClick}
        className="group/sandbox h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base"
      >
        <Icon
          className={"size-4 shrink-0 " + (state === "unenforced" || state === "error" ? "text-warning" : "")}
          aria-hidden
        />
        <span className="hidden whitespace-nowrap @xl/composer:inline-flex group-data-[composer-compact=true]/sandbox:hidden">
          {label}
        </span>
      </Button>
    </ControlHintTooltip>
  );
}

export const CommandSandboxStatusChip = memo(CommandSandboxStatusChipImpl);

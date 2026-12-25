/**
 * Permission profile control of the composer (specs/permission-profiles.md).
 *
 * - New-task draft: a "Permissions: <name>" menu with Project settings, the built-in profiles and
 *   the user's profiles from the command sandbox settings of the Host that runs the workspace. A
 *   profile that allows more than the project's settings, or asks for Full access, opens the
 *   confirmation first. The choice is sent with the task's createSession.
 * - Existing task: a read-only chip with the task's profile, or nothing when it has none.
 */
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { memo, useCallback, useMemo, useState } from "react";
import { ChevronDownIcon, ShieldIcon } from "lucide-react";
import { TID_V4_COMPOSER_INPUT } from "@orvlet/shared";
import { listPermissionProfiles } from "@orvlet/shared/permission-profiles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import {
  PermissionProfileConfirmDialog,
  type PermissionProfileConfirmation,
} from "@/components/PermissionProfileConfirmDialog.js";
import { useCommandSandboxSettings } from "@/hooks/useCommandSandboxSettings.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { useDraftPermissionProfileStore } from "@/store/draftPermissionProfileStore.js";
import { resolvePermissionProfileChoice } from "@/v4/composer/permissionProfileChoice.js";
import { composerModeLabel } from "@/v4/composer/useApplyAgentProfile.js";

const PROJECT_SETTINGS = "__project__";

interface V4ComposerPermissionProfilePickerProps {
  workspacePath: string;
  workspaceIdentity?: string;
  /** null for the new-task draft. */
  sessionId: string | null;
  /** The task's profile from the conversation snapshot (`config.permissionProfile`). */
  sessionPermissionProfile?: { id: string; name: string };
  disabled: boolean;
  draftMode?: string;
  onSwitchMode: (mode: string) => void;
}

function V4ComposerPermissionProfilePickerImpl(props: V4ComposerPermissionProfilePickerProps) {
  if (props.sessionId !== null) {
    if (!props.sessionPermissionProfile) return null;
    return (
      <ControlHintTooltip title="Permission profile of this task. It was chosen when the task started.">
        <span
          data-testid="v4-composer-permission-profile-chip"
          aria-label={`Permission profile: ${props.sessionPermissionProfile.name}`}
          className="flex h-7 items-center gap-1 rounded-lg px-1.5 text-ui-base text-foreground-subtle"
        >
          <ShieldIcon className="size-4 shrink-0" aria-hidden />
          <span className="hidden whitespace-nowrap @xl/composer:inline">
            Permissions: {props.sessionPermissionProfile.name}
          </span>
        </span>
      </ControlHintTooltip>
    );
  }
  return <DraftPermissionProfileMenu {...props} />;
}

interface PendingChoice extends PermissionProfileConfirmation {
  id: string;
  mode?: "build" | "edit" | "yolo";
}

function DraftPermissionProfileMenu({
  workspacePath,
  workspaceIdentity,
  disabled,
  draftMode,
  onSwitchMode,
}: V4ComposerPermissionProfilePickerProps) {
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const sandbox = useCommandSandboxSettings({ workspacePath, workspaceIdentity });
  const chosen = useDraftPermissionProfileStore((state) => state.byWorkspaceKey[workspaceKey]);
  const choose = useDraftPermissionProfileStore((state) => state.choose);
  const reset = useDraftPermissionProfileStore((state) => state.reset);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PendingChoice | null>(null);
  const view = sandbox.view;
  const profiles = useMemo(() => listPermissionProfiles(view?.error ? undefined : view?.settings), [view]);

  const switchMode = useCallback(
    (mode: "build" | "edit" | "yolo" | undefined) => {
      if (!mode || mode === (draftMode ?? "build")) return;
      onSwitchMode(mode);
      toast(`Mode: ${composerModeLabel(mode)}`);
    },
    [draftMode, onSwitchMode],
  );

  const onChoose = useCallback(
    (value: string) => {
      if (value === PROJECT_SETTINGS) {
        reset(workspaceKey);
        return;
      }
      const entry = profiles.find((candidate) => candidate.id === value);
      if (!entry || !view) return;
      const decision = resolvePermissionProfileChoice({
        id: entry.id,
        profile: entry.profile,
        projectPolicy: view.effective.policy,
        currentMode: draftMode,
      });
      if (decision.kind === "apply") {
        choose(workspaceKey, { profileId: entry.id, profileName: entry.profile.name });
        switchMode(decision.mode);
        return;
      }
      setPending({
        id: entry.id,
        profileName: entry.profile.name,
        fullAccess: decision.fullAccess,
        widening: decision.widening,
        target: "task",
        ...(decision.mode ? { mode: decision.mode } : {}),
      });
    },
    [choose, draftMode, profiles, reset, switchMode, view, workspaceKey],
  );

  if (sandbox.unavailable) return null;
  const selectedName = chosen?.profileName ?? "Project settings";
  const builtIns = profiles.filter((entry) => entry.builtIn);
  const user = profiles.filter((entry) => !entry.builtIn);

  const renderItem = (entry: (typeof profiles)[number]) => (
    <DropdownMenuRadioItem
      key={entry.id}
      value={entry.id}
      data-testid={`v4-composer-permission-profile-item-${entry.id}`}
      className="min-h-13 items-start gap-3 py-2"
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate">{entry.profile.name}</span>
        {entry.profile.description ? (
          <span className="line-clamp-2 text-ui-sm text-foreground-subtle">{entry.profile.description}</span>
        ) : null}
      </span>
    </DropdownMenuRadioItem>
  );

  return (
    <>
      <PermissionProfileConfirmDialog
        pending={pending}
        onKeep={() => setPending(null)}
        onConfirm={() => {
          if (!pending) return;
          setPending(null);
          // The user's explicit choice for this task: the runtime accepts the widening only with it.
          choose(workspaceKey, { profileId: pending.id, profileName: pending.profileName, allowWidening: true });
          // Full access goes through the mode menu's own path, like the agent profile confirmation.
          switchMode(pending.mode);
        }}
      />
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <ControlHintTooltip
          title={`Permission profile: ${selectedName}. The command sandbox and approval settings for this task.`}
          open={open ? false : undefined}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || !view}
              data-testid="v4-composer-permission-profile-trigger"
              data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.permissionProfile}
              aria-label={`Permission profile: ${selectedName}`}
              className={cn(
                "group/permissions size-7 gap-1 rounded-lg p-0 text-ui-base data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0",
                // Project settings are the default: icon-only, with the name in the tooltip and accessible name.
                chosen ? "@xl/composer:w-auto @xl/composer:px-2" : "text-foreground-subtle",
              )}
            >
              <ShieldIcon className="size-4" />
              {chosen ? (
                <>
                  <span className="hidden whitespace-nowrap @xl/composer:inline group-data-[composer-compact=true]/permissions:hidden">
                    Permissions: {selectedName}
                  </span>
                  <ChevronDownIcon className="hidden size-3.5 @xl/composer:block group-data-[composer-compact=true]/permissions:hidden" />
                </>
              ) : null}
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent
          side="top"
          sideOffset={4}
          className="w-80"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!isCoarseTouchDevice())
              document.querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)?.focus();
          }}
        >
          <DropdownMenuRadioGroup value={chosen?.profileId ?? PROJECT_SETTINGS} onValueChange={onChoose}>
            <DropdownMenuRadioItem
              value={PROJECT_SETTINGS}
              data-testid="v4-composer-permission-profile-item-project"
              className="min-h-13 items-start gap-3 py-2"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate">Project settings</span>
                <span className="line-clamp-2 text-ui-sm text-foreground-subtle">
                  Settings → Command sandbox for this project.
                </span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            {builtIns.map(renderItem)}
            {user.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-ui-sm text-foreground-subtle">Your profiles</DropdownMenuLabel>
                {user.map(renderItem)}
              </>
            ) : null}
          </DropdownMenuRadioGroup>
          {view?.error ? (
            <p role="alert" className="px-2 py-1.5 text-ui-sm text-warning">
              {view.error} Only the built-in profiles are offered.
            </p>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

export const V4ComposerPermissionProfilePicker = memo(V4ComposerPermissionProfilePickerImpl);

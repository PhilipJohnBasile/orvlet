/**
 * Applies a main-agent profile to the new-task draft (specs/agent-profiles.md): the profile choice,
 * plan mode, model and reasoning effort, and the default permission mode under the rules of
 * `resolveProfilePermissionDecision`. Used by the Profile menu and by folder models
 * (specs/scoped-models.md), so both follow the same permission rules. Full access from a profile
 * opens the Full access confirmation; nothing else can reach it.
 */
import { useCallback, useState, type ReactNode } from "react";
import {
  formatModelDisplayName,
  formatProviderDisplayName,
  getOrvletAgentAvailableModes,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useDraftAgentProfileStore } from "@/store/draftAgentProfileStore.js";
import {
  isModelConfigured,
  modelOffersReasoningLevel,
  type AgentProfileMenuItem,
} from "@/v4/composer/agentProfileMenuItems.js";
import { resolveProfilePermissionDecision } from "@/v4/composer/profilePermission.js";

export function composerModeLabel(mode: string): string {
  return getOrvletAgentAvailableModes().find((candidate) => candidate.id === mode)?.name ?? mode;
}

export function useApplyAgentProfile(input: {
  workspaceKey: string;
  draftMode: string | undefined;
  draftPlanEnabled: boolean;
  modelSelectionView: ModelSelectionView | null;
  onSelectModel: (provider: string, model: string, sourceModel: null) => void;
  onSelectThought?: (thought: string, modelContext: { provider: string; model: string }) => void;
  onSwitchMode: (mode: string) => void;
}): { applyProfile: (item: AgentProfileMenuItem) => void; confirmation: ReactNode } {
  const { intl } = useOrvletIntl();
  const choose = useDraftAgentProfileStore((state) => state.choose);
  const [pendingFullAccess, setPendingFullAccess] = useState<{ profileName: string; keepMode: string } | null>(
    null,
  );
  const {
    workspaceKey,
    draftMode,
    draftPlanEnabled,
    modelSelectionView,
    onSelectModel,
    onSelectThought,
    onSwitchMode,
  } = input;

  const announceMode = useCallback(
    (mode: string) =>
      toast(
        intl.formatMessage({ id: "chat.toolbar.mode.changed" }, { mode: composerModeLabel(mode) }),
      ),
    [intl],
  );

  const applyProfile = useCallback(
    (item: AgentProfileMenuItem) => {
      choose(workspaceKey, { profileId: item.id, profileName: item.name });
      if (item.planOnStart && !draftPlanEnabled) onSwitchMode("plan");
      const selection = item.modelSelection;
      if (selection) {
        if (isModelConfigured(modelSelectionView, selection)) {
          onSelectModel(selection.providerId, selection.modelId, null);
          const level = selection.options?.reasoningLevel;
          if (level && onSelectThought && modelOffersReasoningLevel(modelSelectionView, selection, level)) {
            onSelectThought(level, { provider: selection.providerId, model: selection.modelId });
          }
        } else {
          toast(
            intl.formatMessage(
              { id: "agentLayer.profile.modelMissing" },
              {
                name: item.name,
                model: `${formatProviderDisplayName(selection.providerId)} · ${formatModelDisplayName(selection.modelId)}`,
              },
            ),
          );
        }
      }
      const decision = resolveProfilePermissionDecision({
        currentMode: draftMode,
        defaultPermissionMode: item.defaultPermissionMode,
        scope: item.scope,
      });
      if (decision.kind === "apply") {
        onSwitchMode(decision.mode);
        announceMode(decision.mode);
      } else if (decision.kind === "ignoredRaise") {
        toast(
          `${item.name} can't raise the permission mode; it stays ${composerModeLabel(draftMode ?? "build")}.`,
        );
      } else if (decision.kind === "confirmFullAccess") {
        setPendingFullAccess({ profileName: item.name, keepMode: draftMode ?? "build" });
      }
    },
    [
      announceMode,
      choose,
      draftMode,
      draftPlanEnabled,
      intl,
      modelSelectionView,
      onSelectModel,
      onSelectThought,
      onSwitchMode,
      workspaceKey,
    ],
  );

  const fullAccessDescription =
    getOrvletAgentAvailableModes().find((mode) => mode.id === "yolo")?.description ?? "";
  const confirmation = (
    <Dialog
      open={pendingFullAccess !== null}
      onOpenChange={(open) => {
        if (!open) setPendingFullAccess(null);
      }}
    >
      <DialogContent className="max-w-md" data-testid="v4-profile-full-access-confirmation">
        <DialogHeader>
          <DialogTitle>Use Full access for this task?</DialogTitle>
          <DialogDescription>
            The profile {pendingFullAccess?.profileName} asks for Full access. {fullAccessDescription}{" "}
            Full access applies to this task only.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            autoFocus
            data-testid="v4-profile-full-access-keep"
            onClick={() => setPendingFullAccess(null)}
          >
            Keep {composerModeLabel(pendingFullAccess?.keepMode ?? "build")}
          </Button>
          <Button
            type="button"
            data-testid="v4-profile-full-access-confirm"
            onClick={() => {
              setPendingFullAccess(null);
              // The user's explicit Full access choice for this task, through the mode menu's path.
              onSwitchMode("yolo");
              announceMode("yolo");
            }}
          >
            Use Full access
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { applyProfile, confirmation };
}

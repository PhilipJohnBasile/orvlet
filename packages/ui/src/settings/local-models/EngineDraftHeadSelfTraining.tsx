/**
 * Local idle draft-head self-training settings and status (row 2765,
 * specs/orvlet-engine-self-trained-draft-head.md).
 *
 * Opt-out switch (enabled by default), live corpus/round/acceptance status when the engine runs,
 * and an explicit Clear/Reset control that deletes learned corpus and draft-head artifacts without
 * modifying base model weights.
 */
import { useState } from "react";
import type { OrvletEngineDraftHeadSelfTrainingStatus, OrvletEngineSupervisorState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./orvletEngineShared.js";

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function describeDraftHeadState(status: OrvletEngineDraftHeadSelfTrainingStatus): string {
  if (!status.enabled || status.state === "disabled") {
    return "Off. No session outputs are recorded and no learned draft head is attached.";
  }
  if (status.state === "training") {
    return "Training a local draft head while idle.";
  }
  if (status.state === "paused") {
    return "Paused for power or memory pressure.";
  }
  if (status.activeDraftHead) {
    const mode = status.verificationMode === "exact" ? "exact target verification" : "batched target verification";
    return `Active learned draft head (${mode}).`;
  }
  if (!status.supported && status.unsupportedReason) {
    return status.unsupportedReason;
  }
  if (status.modelId) {
    return status.roundsCompleted > 0
      ? "Waiting for a higher-acceptance round before activating."
      : "Idle. Waiting for enough session outputs and idle time.";
  }
  return "Idle. Load a supported MLX model to train a local draft head.";
}

export function EngineDraftHeadSelfTraining({
  status,
  onState,
}: {
  status?: OrvletEngineDraftHeadSelfTrainingStatus | null;
  onState?: (state: OrvletEngineSupervisorState) => void;
}) {
  const confirm = useConfirmDialog();
  const { settings, update } = useSettings();
  const { providerSettingsService } = useServices();
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const enabled = settings?.orvletEngineDraftHeadSelfTraining !== false;

  const toggle = async (next: boolean) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await update({ orvletEngineDraftHeadSelfTraining: next });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the setting.");
    } finally {
      setSaving(false);
    }
  };

  const reset = async (model?: string) => {
    setResetting(true);
    setError(null);
    setNotice(null);
    try {
      if (!await confirm({
        title: model ? "Reset learned draft head?" : "Clear all learned draft heads?",
        description: model
          ? `Clear the learned checkpoints and training samples for ${model}.`
          : "Clear all learned checkpoints and draft-head training samples on this Mac.",
        confirmLabel: model ? "Reset draft head" : "Clear all learned draft heads",
        cancelLabel: "Cancel", confirmVariant: "destructive",
      })) return;
      const result = await providerSettingsService.resetOrvletEngineDraftHeadSelfTraining(model);
      onState?.(result.state);
      const removed = result.reset.removedArtifacts;
      const cleared = result.reset.clearedSamples;
      setNotice(
        removed === 0 && cleared === 0
          ? "No learned draft-head corpus or artifacts were stored. Base model weights were untouched."
          : `Removed ${removed} learned draft-head checkpoint${removed === 1 ? "" : "s"} and cleared ${cleared} corpus sample${cleared === 1 ? "" : "s"}. Base model weights were untouched.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not clear learned draft-head data.");
    } finally {
      setResetting(false);
    }
  };

  const hasAcceptanceDelta =
    status?.baselineAcceptance != null &&
    status?.shippedAcceptance != null &&
    status?.acceptanceDelta != null;
  const liveRate =
    status && status.liveProposed > 0 ? status.liveAccepted / status.liveProposed : null;

  return (
    <div className="border-t border-border" data-testid="engine-draft-head-self-training">
      <SwitchRow
        label="Learn draft head while idle"
        description="While this Mac is idle, train a small local speculative draft head for the loaded MLX model from your non-private session outputs. Stays on this Mac with zero telemetry or network upload, excludes private, temporary, redacted and phone-local chats, and verifies every token against the target model so output is unchanged."
        checked={enabled}
        disabled={saving || resetting}
        testId="engine-draft-head-self-training-toggle"
        onChange={toggle}
      />
      <SettingsRow
        label="Learned draft head"
        description={
          status
            ? describeDraftHeadState(status)
            : "Stored separately from base model weights under this Mac's engine state folder."
        }
        control={
          <div className="flex flex-wrap gap-2">
            {status?.modelId ? (
              <Button type="button" variant="outline" size="sm" disabled={saving || resetting}
                data-testid="engine-draft-head-self-training-reset-model" onClick={() => void reset(status.modelId ?? undefined)}>
                Reset this model’s draft head
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" disabled={saving || resetting}
              data-testid="engine-draft-head-self-training-reset" onClick={() => void reset()}>
              {resetting ? "Clearing…" : "Clear all learned draft heads"}
            </Button>
          </div>
        }
        detail={
          <div className="space-y-1">
            {status ? (
              <dl
                className="flex flex-wrap gap-x-4 gap-y-1 text-ui-xs text-foreground-subtle"
                data-testid="engine-draft-head-self-training-status"
              >
                <div>
                  <dt className="inline text-foreground-subtlest">Corpus: </dt>
                  <dd className="inline font-mono text-foreground">
                    {status.corpusSamples.toLocaleString()} {status.corpusSamples === 1 ? "sample" : "samples"}
                    {status.corpusTokens > 0 ? ` (${status.corpusTokens.toLocaleString()} tokens)` : ""}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-foreground-subtlest">Rounds: </dt>
                  <dd className="inline font-mono text-foreground">{status.roundsCompleted}</dd>
                </div>
                {hasAcceptanceDelta ? (
                  <div>
                    <dt className="inline text-foreground-subtlest">Held-out acceptance: </dt>
                    <dd className="inline font-mono text-foreground">
                      {`${formatPercent(status.baselineAcceptance!)} → ${formatPercent(status.shippedAcceptance!)} (${status.acceptanceDelta! >= 0 ? "+" : ""}${formatPercent(status.acceptanceDelta!)})`}
                    </dd>
                  </div>
                ) : status.lastRoundAcceptance != null ? (
                  <div>
                    <dt className="inline text-foreground-subtlest">Last round acceptance: </dt>
                    <dd className="inline font-mono text-foreground">{formatPercent(status.lastRoundAcceptance)}</dd>
                  </div>
                ) : null}
                {liveRate != null ? (
                  <div>
                    <dt className="inline text-foreground-subtlest">Verified live: </dt>
                    <dd className="inline font-mono text-foreground">
                      {`${formatPercent(liveRate)} (${status.liveAccepted.toLocaleString()}/${status.liveProposed.toLocaleString()})`}
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt className="inline text-foreground-subtlest">Active head: </dt>
                  <dd className="inline font-mono text-foreground">
                    {status.activeDraftHead ? (status.verificationMode ?? "active") : "none"}
                  </dd>
                </div>
                {status.storedDiskBytes > 0 ? (
                  <div>
                    <dt className="inline text-foreground-subtlest">On disk: </dt>
                    <dd className="inline font-mono text-foreground">
                      {`${formatBytes(status.storedDiskBytes)} (${status.storedCheckpoints} ${status.storedCheckpoints === 1 ? "checkpoint" : "checkpoints"})`}
                    </dd>
                  </div>
                ) : null}
              </dl>
            ) : null}
            {notice ? (
              <p className="text-ui-xs text-foreground-subtle" data-testid="engine-draft-head-self-training-notice">
                {notice}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        }
      />
    </div>
  );
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-model-family harness tool-surface preset switcher and AA Coding Agent Index v2.1
// telemetry card (#3428, specs/aa-coding-agent-eval-and-harness-presets.md).
import { useMemo, useState } from "react";
import {
  HARNESS_TOOL_SURFACE_PRESETS,
  buildCodingAgentTelemetryReport,
  recommendHarnessPresetForModel,
  type CodingAgentTelemetryReport,
  type CodingAgentTurnTelemetry,
  type HarnessPresetRecommendation,
  type HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.js";
import { SegmentedControl, type SegmentedControlOption } from "../components/ui/segmented-control.js";

export interface HarnessPresetSwitcherCardProps {
  readonly modelId: string;
  readonly selectedPresetId?: HarnessToolSurfacePresetId;
  readonly onSelectPreset?: (
    presetId: HarnessToolSurfacePresetId,
    recommendation: HarnessPresetRecommendation,
  ) => void;
  readonly telemetryReport?: CodingAgentTelemetryReport;
  readonly telemetryTurns?: readonly CodingAgentTurnTelemetry[];
  readonly className?: string;
}

const PRESET_OPTIONS: readonly SegmentedControlOption<HarnessToolSurfacePresetId>[] = [
  {
    value: "structured-tools",
    label: "Structured Tools",
    testId: "harness-preset-option-structured-tools",
  },
  {
    value: "minimal-shell",
    label: "Minimal Shell",
    testId: "harness-preset-option-minimal-shell",
  },
  {
    value: "patch-centric",
    label: "Patch-Centric",
    testId: "harness-preset-option-patch-centric",
  },
];

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "0.0%";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function HarnessPresetSwitcherCard({
  modelId,
  selectedPresetId: controlledPresetId,
  onSelectPreset,
  telemetryReport: providedTelemetry,
  telemetryTurns,
  className,
}: HarnessPresetSwitcherCardProps) {
  const [uncontrolledOverride, setUncontrolledOverride] = useState<{
    readonly modelId: string;
    readonly presetId: HarnessToolSurfacePresetId;
  } | null>(null);

  const defaultRecommendation = useMemo(
    () => recommendHarnessPresetForModel(modelId),
    [modelId],
  );

  const requestedPresetId =
    controlledPresetId ??
    (uncontrolledOverride?.modelId === modelId ? uncontrolledOverride.presetId : undefined);

  const activeRecommendation = useMemo(
    () => recommendHarnessPresetForModel(modelId, requestedPresetId),
    [modelId, requestedPresetId],
  );

  const activePreset = activeRecommendation.preset;
  const isRecommended = activePreset.id === defaultRecommendation.preset.id;

  const telemetry = useMemo<CodingAgentTelemetryReport | null>(() => {
    if (providedTelemetry) return providedTelemetry;
    if (telemetryTurns && telemetryTurns.length > 0) {
      return buildCodingAgentTelemetryReport(activePreset.id, [...telemetryTurns]);
    }
    return null;
  }, [providedTelemetry, telemetryTurns, activePreset.id]);

  const handleSelectPreset = (nextPresetId: HarnessToolSurfacePresetId): void => {
    const nextRecommendation = recommendHarnessPresetForModel(modelId, nextPresetId);
    if (controlledPresetId === undefined) {
      setUncontrolledOverride({ modelId, presetId: nextPresetId });
    }
    onSelectPreset?.(nextPresetId, nextRecommendation);
  };

  const handleResetRecommended = (): void => {
    if (controlledPresetId === undefined) {
      setUncontrolledOverride(null);
    }
    onSelectPreset?.(defaultRecommendation.preset.id, defaultRecommendation);
  };

  const presetMeta = HARNESS_TOOL_SURFACE_PRESETS[activePreset.id];

  return (
    <Card
      data-testid="harness-preset-switcher-card"
      data-active-preset={activePreset.id}
      data-affinity-caution={String(activeRecommendation.affinityWarning !== null)}
      className={cn("border-card-border bg-card text-foreground", className)}
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-ui-md font-semibold">Harness Tool-Surface Preset</CardTitle>
          <Badge variant="outline" data-testid="harness-preset-model-id" className="font-mono text-ui-xs">
            {modelId}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Badge
            variant="outline"
            data-testid="harness-preset-recommendation-status"
            className={cn(
              "text-ui-xs",
              isRecommended
                ? "border-success/40 bg-success/10 text-success"
                : "border-warning/40 bg-warning/10 text-warning",
            )}
          >
            {isRecommended ? "Recommended" : "Custom override"}
          </Badge>
          {!isRecommended ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="harness-preset-reset-recommended"
              onClick={handleResetRecommended}
              className="h-6 px-2 text-ui-xs"
            >
              Use recommended
            </Button>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-3 pt-1 text-ui-sm">
        <SegmentedControl
          label="Harness tool-surface preset"
          value={activePreset.id}
          onValueChange={handleSelectPreset}
          options={PRESET_OPTIONS}
          testId="harness-preset-segmented-control"
        />

        <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span data-testid="harness-preset-label" className="font-medium text-foreground">
              {presetMeta.label}
            </span>
            <div data-testid="harness-preset-flags" className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="text-ui-xs">
                {presetMeta.allowSubagents ? "Subagents on" : "Subagents off"}
              </Badge>
              <Badge variant="outline" className="text-ui-xs">
                {presetMeta.fullProsePromptGrammar ? "Full-prose grammar" : "Compact patch grammar"}
              </Badge>
              <Badge variant="outline" className="text-ui-xs">
                Static token-0 tools
              </Badge>
            </div>
          </div>

          <p data-testid="harness-preset-reason" className="text-ui-xs text-foreground-subtle">
            {activeRecommendation.reason}
          </p>

          <div className="flex flex-wrap items-center gap-1 pt-0.5" data-testid="harness-preset-tools">
            <span className="text-ui-xs text-foreground-subtlest">Tools:</span>
            {presetMeta.enabledTools.map((toolName) => (
              <span
                key={toolName}
                className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-ui-xs text-foreground"
              >
                {toolName}
              </span>
            ))}
          </div>
        </div>

        {activeRecommendation.affinityWarning ? (
          <div
            role="alert"
            data-testid="harness-preset-affinity-warning"
            className="rounded-lg border border-warning/50 bg-warning/15 px-3 py-2 text-ui-xs font-medium text-warning"
          >
            {activeRecommendation.affinityWarning}
          </div>
        ) : null}

        {telemetry ? (
          <div
            data-testid="harness-telemetry-summary"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
          >
            <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="text-ui-xs text-foreground-subtlest">Prompt cache hit</div>
              <div
                data-testid="harness-telemetry-cache-hit"
                className="font-mono text-ui-md font-semibold tabular-nums text-foreground"
              >
                {formatPercent(telemetry.promptCacheHitRate)}
              </div>
              <div className="text-ui-xs text-foreground-subtle">
                Pass rate {formatPercent(telemetry.passRate)} ({telemetry.taskCount} tasks)
              </div>
            </div>

            <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="text-ui-xs text-foreground-subtlest">Tool calls (main / subagent)</div>
              <div
                data-testid="harness-telemetry-subagent-share"
                className="font-mono text-ui-sm font-semibold tabular-nums text-foreground"
              >
                {telemetry.toolTaxonomy.mainCalls} / {telemetry.toolTaxonomy.subagentCalls} (
                {formatPercent(telemetry.toolTaxonomy.subagentShare)})
              </div>
              {telemetry.toolTaxonomy.subagentBloatWarning ? (
                <div
                  role="status"
                  data-testid="harness-telemetry-subagent-bloat"
                  className="mt-1 inline-flex rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-ui-xs font-medium text-warning"
                >
                  Subagent call bloat
                </div>
              ) : (
                <div className="text-ui-xs text-foreground-subtle">
                  {telemetry.toolTaxonomy.totalCalls} total calls
                </div>
              )}
            </div>

            <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="text-ui-xs text-foreground-subtlest">Agent wall p50 / p95</div>
              <div
                data-testid="harness-telemetry-wall-p50"
                className="font-mono text-ui-sm font-semibold tabular-nums text-foreground"
              >
                {formatDurationMs(telemetry.agentWallMsPercentiles.p50)} /{" "}
                {formatDurationMs(telemetry.agentWallMsPercentiles.p95)}
              </div>
              <div className="font-mono text-ui-xs tabular-nums text-foreground-subtle">
                p50 {telemetry.tokenPercentiles.p50.toLocaleString()} tok
              </div>
            </div>

            <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="text-ui-xs text-foreground-subtlest">Refusals (blocked / fallback)</div>
              <div className="flex items-center gap-2 font-mono text-ui-sm font-semibold tabular-nums text-foreground">
                <span data-testid="harness-telemetry-refusal-blocked">
                  {telemetry.refusalTaxonomy.refusalBlockedCount} blocked
                </span>
                <span className="text-border">·</span>
                <span data-testid="harness-telemetry-refusal-fallback">
                  {telemetry.refusalTaxonomy.refusalFallbackCount} fallback
                </span>
              </div>
              {telemetry.refusalTaxonomy.silentFallbackDetected ? (
                <div
                  role="alert"
                  data-testid="harness-telemetry-silent-fallback"
                  className="mt-1 rounded border border-warning/50 bg-warning/15 px-1.5 py-0.5 font-mono text-ui-xs text-warning"
                >
                  Silent fallback:{" "}
                  {telemetry.refusalTaxonomy.observedFallbackModels.join(", ") || "unknown"}
                </div>
              ) : (
                <div className="text-ui-xs text-foreground-subtle">No silent model fallback</div>
              )}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

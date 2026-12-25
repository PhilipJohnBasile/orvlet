// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model-tier compact agent system-prompt profile selector and startup-prompt context budget badge
 * (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 */
import { useMemo } from "react";
import { ShieldCheck } from "lucide-react";
import {
  SYSTEM_PROMPT_PROFILE_CATALOG,
  compileSystemPromptForProfile,
  getSystemPromptProfileDescriptor,
  projectSystemPromptBudget,
  recommendSystemPromptProfile,
  type PromptToolSummaryInput,
  type SystemPromptBudgetStatus,
  type SystemPromptProfileId,
} from "@orvlet/shared/system-prompt-profiles";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { cn } from "@/components/lib/utils.js";

export interface SystemPromptProfileSelectorProps {
  readonly value: SystemPromptProfileId;
  readonly onChange: (profileId: SystemPromptProfileId) => void;
  readonly modelId?: string;
  readonly parameterBillions?: number | null;
  readonly contextWindowTokens: number | null | undefined;
  readonly localEndpoint?: boolean;
  /** Optional measured or pre-computed startup prompt token count for the active selection. */
  readonly startupPromptTokens?: number;
  readonly systemInstructionTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly tools?: readonly PromptToolSummaryInput[];
  readonly workspaceInstructions?: string;
  readonly disabled?: boolean;
  /** Omit the outer card chrome and section heading when already hosted inside a SettingsSubsection. */
  readonly embedded?: boolean;
  readonly className?: string;
}

function budgetBadgeStyle(status: SystemPromptBudgetStatus): {
  variant: "outline" | "secondary" | "destructive";
  label: string;
  className: string;
} {
  switch (status) {
    case "comfortable":
      return {
        variant: "outline",
        label: "Fits comfortably",
        className: "border-success/40 bg-success/10 text-success",
      };
    case "tight":
      return {
        variant: "outline",
        label: "Tight fit",
        className: "border-warning/40 bg-warning/10 text-warning",
      };
    case "critical":
    case "overflow":
      return {
        variant: "destructive",
        label: status === "overflow" ? "Exceeds context" : "High overhead",
        className: "",
      };
    case "unknown-window":
      return {
        variant: "secondary",
        label: "Context window unknown",
        className: "",
      };
  }
}

export function SystemPromptProfileSelector({
  value,
  onChange,
  modelId,
  parameterBillions,
  contextWindowTokens,
  localEndpoint,
  startupPromptTokens,
  systemInstructionTokens,
  toolSchemaTokens,
  tools,
  workspaceInstructions,
  disabled = false,
  embedded = false,
  className,
}: SystemPromptProfileSelectorProps) {
  const descriptor = getSystemPromptProfileDescriptor(value);

  const recommendation = useMemo(
    () =>
      recommendSystemPromptProfile({
        modelId,
        parameterBillions,
        contextWindowTokens,
        localEndpoint,
      }),
    [modelId, parameterBillions, contextWindowTokens, localEndpoint],
  );

  const compiled = useMemo(
    () =>
      compileSystemPromptForProfile({
        profileId: value,
        tools,
        workspaceInstructions,
        includeDesktopGuidance: true,
        includeMemoryGuidance: true,
        includeSkillGuidance: true,
      }),
    [value, tools, workspaceInstructions],
  );

  const projection = useMemo(
    () =>
      projectSystemPromptBudget({
        profileId: value,
        systemInstructionTokens: systemInstructionTokens ?? compiled.systemInstructionTokens,
        toolSchemaTokens: toolSchemaTokens ?? compiled.toolSchemaTokens,
        measuredStartupTokens: startupPromptTokens,
        contextWindowTokens,
      }),
    [
      value,
      systemInstructionTokens,
      toolSchemaTokens,
      compiled.systemInstructionTokens,
      compiled.toolSchemaTokens,
      startupPromptTokens,
      contextWindowTokens,
    ],
  );

  const badge = budgetBadgeStyle(projection.status);
  const statusLabel =
    projection.status === "unknown-window" && !modelId
      ? "Default for new tasks"
      : badge.label;
  const options = useMemo(
    () =>
      SYSTEM_PROMPT_PROFILE_CATALOG.map((entry) => ({
        value: entry.id,
        label: entry.shortLabel,
        disabled,
        testId: `system-prompt-profile-option-${entry.id}`,
      })),
    [disabled],
  );

  return (
    <section
      data-testid="system-prompt-profile-selector"
      className={cn(
        embedded
          ? "flex flex-col gap-3 text-foreground"
          : "flex flex-col gap-3 rounded-xl border border-card-border bg-card p-4 text-foreground",
        className,
      )}
    >
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            value={value}
            onValueChange={onChange}
            options={options}
            label="System prompt verbosity profile"
            testId="system-prompt-profile-segmented"
            className="w-fit"
          />
          <Badge
            variant={badge.variant}
            data-testid="system-prompt-budget-badge"
            className={cn("font-mono", badge.className)}
          >
            {projection.startupPromptTokens.toLocaleString("en-US")} tok
            {projection.contextUsagePercent !== null
              ? ` (${projection.contextUsagePercent.toFixed(1)}% of ${projection.contextWindowTokens!.toLocaleString("en-US")})`
              : ""}
          </Badge>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-ui-base font-medium text-foreground">System prompt profile</h3>
              <p className="text-ui-sm text-foreground-subtle">
                Select startup prompt verbosity for the active model tier while preserving all safety
                and tool-approval checks.
              </p>
            </div>
            <Badge
              variant={badge.variant}
              data-testid="system-prompt-budget-badge"
              className={cn("font-mono", badge.className)}
            >
              {projection.startupPromptTokens.toLocaleString("en-US")} tok
              {projection.contextUsagePercent !== null
                ? ` (${projection.contextUsagePercent.toFixed(1)}% of ${projection.contextWindowTokens!.toLocaleString("en-US")})`
                : ""}
            </Badge>
          </div>

          <SegmentedControl
            value={value}
            onValueChange={onChange}
            options={options}
            label="System prompt verbosity profile"
            testId="system-prompt-profile-segmented"
            className="w-fit"
          />
        </>
      )}

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            data-testid="system-prompt-profile-active-label"
            className="text-ui-sm font-medium text-foreground"
          >
            {descriptor.label} — {descriptor.targetParameterTier}
          </span>
          <span
            data-testid="system-prompt-budget-status"
            className="text-ui-xs text-foreground-subtle"
          >
            {statusLabel}
            {projection.remainingContextTokens !== null
              ? ` · ${projection.remainingContextTokens.toLocaleString("en-US")} tokens remaining`
              : ""}
          </span>
        </div>
        <p className="text-ui-sm text-foreground-subtle">{descriptor.description}</p>
        <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
          <ShieldCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span>Mandatory safety, permission, confirmation, and truthful-reporting rules active.</span>
        </div>
      </div>

      <div
        data-testid="system-prompt-profile-recommendation"
        className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle"
      >
        <span>
          Recommended:{" "}
          <strong className="font-medium text-foreground">
            {getSystemPromptProfileDescriptor(recommendation.profileId).label}
          </strong>{" "}
          — {recommendation.reason}
        </span>
        {value !== recommendation.profileId ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disabled}
            data-testid="system-prompt-profile-apply-recommended"
            onClick={() => onChange(recommendation.profileId)}
          >
            Use recommended
          </Button>
        ) : null}
      </div>
    </section>
  );
}

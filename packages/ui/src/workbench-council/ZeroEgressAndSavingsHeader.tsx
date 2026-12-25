// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useId, useMemo, useState } from "react";
import {
  CUSTOM_CLOUD_RATE_CARD_ID,
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  aggregateCloudSavingsMeter,
  evaluateSessionZeroEgressBadge,
  parseCustomUsdPer1M,
  resolveEffectiveCloudRateCard,
  type CloudModelRateCard,
  type CloudSavingsCustomRateOverride,
  type CloudSavingsMeterReport,
  type LocalTokenUsageSample,
  type ZeroEgressBadgeInput,
  type ZeroEgressBadgeReport,
  type ZeroEgressBadgeState,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import {
  buildCodingAgentTelemetryReport,
  type CodingAgentTelemetryReport,
  type CodingAgentTurnTelemetry,
  type HarnessToolSurfacePresetId,
  type RefusalTaxonomySummary,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { SegmentedControl, type SegmentedControlOption } from "../components/ui/segmented-control.js";

export interface ZeroEgressAndSavingsHeaderProps {
  readonly egressReport?: ZeroEgressBadgeReport;
  readonly egressInput?: ZeroEgressBadgeInput;
  readonly savingsReport?: CloudSavingsMeterReport;
  readonly tokenSamples?: readonly LocalTokenUsageSample[];
  readonly activeSessionId?: string;
  readonly rateCards?: readonly CloudModelRateCard[];
  readonly selectedRateCardId?: string;
  readonly onSelectRateCard?: (rateCardId: string) => void;
  readonly customRateOverride?: CloudSavingsCustomRateOverride | null;
  readonly onCustomRateOverrideChange?: (override: CloudSavingsCustomRateOverride | null) => void;
  readonly refusalTaxonomy?: RefusalTaxonomySummary;
  readonly telemetryReport?: CodingAgentTelemetryReport;
  readonly telemetryTurns?: readonly CodingAgentTurnTelemetry[];
  readonly telemetryPresetId?: HarnessToolSurfacePresetId;
  readonly className?: string;
}

const EGRESS_STATE_DISPLAY: Readonly<
  Record<
    ZeroEgressBadgeState,
    {
      readonly title: string;
      readonly toneClass: string;
    }
  >
> = {
  verified_zero_egress: {
    title: "Verified Zero Egress",
    toneClass: "border-success/40 bg-success/10 text-success",
  },
  local_only_unverified: {
    title: "Local Only (Unverified)",
    toneClass: "border-warning/40 bg-warning/10 text-warning",
  },
  egress_observed: {
    title: "Egress Observed",
    toneClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
};

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

function formatRateInput(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

function formatRateCardShortLabel(card: CloudModelRateCard): string {
  const short = card.label.replace(/\s*\([^)]*\)\s*$/u, "").trim();
  return short || card.id;
}

export function ZeroEgressAndSavingsHeader({
  egressReport: providedEgress,
  egressInput,
  savingsReport: providedSavings,
  tokenSamples,
  activeSessionId,
  rateCards = DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  selectedRateCardId: controlledRateCardId,
  onSelectRateCard,
  customRateOverride: controlledCustomOverride,
  onCustomRateOverrideChange,
  refusalTaxonomy: providedRefusal,
  telemetryReport,
  telemetryTurns,
  telemetryPresetId = "structured-tools",
  className,
}: ZeroEgressAndSavingsHeaderProps) {
  const inputPriceId = useId();
  const outputPriceId = useId();
  const defaultRateCardId = rateCards[0]?.id ?? DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!.id;
  const [uncontrolledRateCardId, setUncontrolledRateCardId] = useState<string>(defaultRateCardId);
  const [uncontrolledCustomOverride, setUncontrolledCustomOverride] =
    useState<CloudSavingsCustomRateOverride | null>(null);

  const effectiveRateCardId = controlledRateCardId ?? uncontrolledRateCardId;
  const effectiveCustomOverride =
    controlledCustomOverride !== undefined ? controlledCustomOverride : uncontrolledCustomOverride;

  const activeRateCard = useMemo<CloudModelRateCard>(
    () => resolveEffectiveCloudRateCard(rateCards, effectiveRateCardId, effectiveCustomOverride),
    [rateCards, effectiveRateCardId, effectiveCustomOverride],
  );
  const isCustomActive = activeRateCard.id === CUSTOM_CLOUD_RATE_CARD_ID;

  const [inputDraft, setInputDraft] = useState<string>(() => formatRateInput(activeRateCard.inputUsdPer1M));
  const [outputDraft, setOutputDraft] = useState<string>(() => formatRateInput(activeRateCard.outputUsdPer1M));
  const [inputError, setInputError] = useState<string | null>(null);
  const [outputError, setOutputError] = useState<string | null>(null);

  useEffect(() => {
    const parsedIn = parseCustomUsdPer1M(inputDraft);
    const parsedOut = parseCustomUsdPer1M(outputDraft);
    if (!parsedIn.ok || parsedIn.value !== activeRateCard.inputUsdPer1M) {
      setInputDraft(formatRateInput(activeRateCard.inputUsdPer1M));
      setInputError(null);
    }
    if (!parsedOut.ok || parsedOut.value !== activeRateCard.outputUsdPer1M) {
      setOutputDraft(formatRateInput(activeRateCard.outputUsdPer1M));
      setOutputError(null);
    }
  }, [activeRateCard.id, activeRateCard.inputUsdPer1M, activeRateCard.outputUsdPer1M]);

  const egressReport = useMemo<ZeroEgressBadgeReport | null>(() => {
    if (providedEgress) return providedEgress;
    if (!egressInput) return null;
    return evaluateSessionZeroEgressBadge(egressInput);
  }, [providedEgress, egressInput]);

  const savingsReport = useMemo<CloudSavingsMeterReport | null>(() => {
    if (providedSavings) return providedSavings;
    if (!tokenSamples) return null;
    return aggregateCloudSavingsMeter(tokenSamples, activeRateCard, activeSessionId);
  }, [providedSavings, tokenSamples, activeRateCard, activeSessionId]);

  const refusalTaxonomy = useMemo<RefusalTaxonomySummary | null>(() => {
    if (providedRefusal) return providedRefusal;
    if (telemetryReport) return telemetryReport.refusalTaxonomy;
    if (telemetryTurns) {
      return buildCodingAgentTelemetryReport(telemetryPresetId, [...telemetryTurns]).refusalTaxonomy;
    }
    return null;
  }, [providedRefusal, telemetryReport, telemetryTurns, telemetryPresetId]);

  const rateCardOptions = useMemo<readonly SegmentedControlOption<string>[]>(
    () =>
      rateCards.map((card) => ({
        value: card.id,
        label: formatRateCardShortLabel(card),
        testId: `savings-rate-card-${card.id}`,
      })),
    [rateCards],
  );

  const showRateCardSelector = !providedSavings && rateCards.length > 1 && tokenSamples !== undefined;
  const showCustomPriceEditor = !providedSavings && tokenSamples !== undefined;

  const applyCustomPrices = (nextInputRaw: string, nextOutputRaw: string): void => {
    const parsedInput = parseCustomUsdPer1M(nextInputRaw);
    const parsedOutput = parseCustomUsdPer1M(nextOutputRaw);
    setInputError(parsedInput.ok ? null : parsedInput.reason);
    setOutputError(parsedOutput.ok ? null : parsedOutput.reason);
    if (!parsedInput.ok || !parsedOutput.ok) return;

    const nextOverride: CloudSavingsCustomRateOverride = {
      inputUsdPer1M: parsedInput.value,
      outputUsdPer1M: parsedOutput.value,
    };
    if (controlledCustomOverride === undefined) setUncontrolledCustomOverride(nextOverride);
    if (controlledRateCardId === undefined) setUncontrolledRateCardId(CUSTOM_CLOUD_RATE_CARD_ID);
    onCustomRateOverrideChange?.(nextOverride);
    onSelectRateCard?.(CUSTOM_CLOUD_RATE_CARD_ID);
  };

  const handleSelectPreset = (nextId: string): void => {
    const preset = rateCards.find((card) => card.id === nextId) ?? rateCards[0] ?? DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!;
    setInputDraft(formatRateInput(preset.inputUsdPer1M));
    setOutputDraft(formatRateInput(preset.outputUsdPer1M));
    setInputError(null);
    setOutputError(null);
    if (controlledCustomOverride === undefined) setUncontrolledCustomOverride(null);
    if (controlledRateCardId === undefined) setUncontrolledRateCardId(nextId);
    onCustomRateOverrideChange?.(null);
    onSelectRateCard?.(nextId);
  };

  const handleResetCustom = (): void => {
    handleSelectPreset(defaultRateCardId);
  };

  const validationMessage = inputError ?? outputError;

  return (
    <header
      role="region"
      aria-label="Zero-egress status, local cloud savings, and routing telemetry"
      data-testid="zero-egress-savings-header"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-card-border bg-card px-3 py-2 text-ui-sm text-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {egressReport ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="zero-egress-badge"
            data-egress-state={egressReport.state}
            className={cn(
              "inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-ui-sm font-medium",
              EGRESS_STATE_DISPLAY[egressReport.state].toneClass,
            )}
          >
            <span data-testid="zero-egress-state-label">
              {EGRESS_STATE_DISPLAY[egressReport.state].title}
            </span>
            <span
              data-testid="zero-egress-outbound-count"
              className="font-mono text-ui-xs tabular-nums"
            >
              {egressReport.observedEgressEvents.length} outbound
            </span>
            {egressReport.blockedExternalAttemptCount > 0 ? (
              <span
                data-testid="zero-egress-blocked-count"
                className="font-mono text-ui-xs tabular-nums opacity-85"
              >
                · {egressReport.blockedExternalAttemptCount} blocked
              </span>
            ) : null}
          </div>
        ) : null}

        {refusalTaxonomy?.silentFallbackDetected ? (
          <div
            role="alert"
            data-testid="silent-fallback-warning-pill"
            className="inline-flex flex-wrap items-center gap-1.5 rounded-full border border-warning/50 bg-warning/15 px-2.5 py-1 text-ui-xs font-medium text-warning"
          >
            <span>
              Silent fallback detected ({refusalTaxonomy.refusalFallbackCount})
            </span>
            <span data-testid="silent-fallback-models" className="font-mono">
              {refusalTaxonomy.observedFallbackModels.length > 0
                ? refusalTaxonomy.observedFallbackModels.join(", ")
                : "unknown fallback model"}
            </span>
          </div>
        ) : null}
      </div>

      {savingsReport ? (
        <div
          aria-label="Local cloud-savings meter"
          data-testid="cloud-savings-meter"
          className="flex flex-col gap-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1">
              <span className="text-ui-xs text-foreground-subtlest">Session saved</span>
              <span
                data-testid="cloud-savings-session-usd"
                className="font-mono text-ui-sm font-medium tabular-nums text-foreground"
              >
                {formatUsd(savingsReport.sessionTotals.totalUsdSaved)}
              </span>
              <span className="text-border">|</span>
              <span className="text-ui-xs text-foreground-subtlest">Cumulative</span>
              <span
                data-testid="cloud-savings-cumulative-usd"
                className="font-mono text-ui-sm font-medium tabular-nums text-foreground"
              >
                {formatUsd(savingsReport.cumulativeTotals.totalUsdSaved)}
              </span>
              <Badge
                variant="outline"
                data-testid="cloud-savings-rate-card-label"
                className="hidden sm:inline-flex"
              >
                {savingsReport.rateCardLabel}
              </Badge>
            </div>

            {showRateCardSelector ? (
              <SegmentedControl
                label="Reference cloud API rate card"
                value={isCustomActive ? null : activeRateCard.id}
                onValueChange={handleSelectPreset}
                options={rateCardOptions}
                testId="cloud-savings-rate-card-switcher"
              />
            ) : null}
          </div>

          {showCustomPriceEditor ? (
            <div
              role="group"
              aria-label="Custom cloud API price rates in USD per 1M tokens"
              data-testid="cloud-savings-custom-price-editor"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5"
            >
              <span className="text-ui-xs font-medium text-foreground-subtle">
                Rates ($/1M tok)
              </span>
              <label
                htmlFor={inputPriceId}
                className="inline-flex items-center gap-1.5 text-ui-xs text-foreground-subtle"
              >
                <span>Input</span>
                <Input
                  id={inputPriceId}
                  type="text"
                  inputMode="decimal"
                  size="xs"
                  aria-label="Custom input price in USD per 1M tokens"
                  aria-invalid={inputError !== null}
                  data-testid="cloud-savings-custom-input-usd"
                  value={inputDraft}
                  onChange={(event) => {
                    const nextValue = event.currentTarget.value;
                    setInputDraft(nextValue);
                    applyCustomPrices(nextValue, outputDraft);
                  }}
                  className="w-20 font-mono text-ui-sm tabular-nums"
                />
              </label>
              <label
                htmlFor={outputPriceId}
                className="inline-flex items-center gap-1.5 text-ui-xs text-foreground-subtle"
              >
                <span>Output</span>
                <Input
                  id={outputPriceId}
                  type="text"
                  inputMode="decimal"
                  size="xs"
                  aria-label="Custom output price in USD per 1M tokens"
                  aria-invalid={outputError !== null}
                  data-testid="cloud-savings-custom-output-usd"
                  value={outputDraft}
                  onChange={(event) => {
                    const nextValue = event.currentTarget.value;
                    setOutputDraft(nextValue);
                    applyCustomPrices(inputDraft, nextValue);
                  }}
                  className="w-20 font-mono text-ui-sm tabular-nums"
                />
              </label>
              {isCustomActive ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="cloud-savings-custom-reset"
                  onClick={handleResetCustom}
                >
                  Reset preset
                </Button>
              ) : null}
              {validationMessage ? (
                <span
                  role="alert"
                  data-testid="cloud-savings-custom-price-error"
                  className="text-ui-xs font-medium text-destructive"
                >
                  {validationMessage}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

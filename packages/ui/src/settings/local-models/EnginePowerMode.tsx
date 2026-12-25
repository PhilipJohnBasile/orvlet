/** Persisted engine power policy; the native engine owns its live observations and pacing. */
import { useState } from "react";
import { AlertTriangleIcon, ChevronRightIcon } from "lucide-react";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { requestModelLibraryTab } from "@/settings/model-library/modelLibraryTabRequest.js";

export function EnginePowerMode({
  power,
  running,
  readOnly = false,
  hideHeading = false,
  showTopBorder = true,
}: {
  power?: OrvletEnginePower | null;
  running?: boolean;
  /** Show the saved and observed mode without the select (the Engine page). */
  readOnly?: boolean;
  /** Omit the inner heading when the parent section already renders an h3 above the card. */
  hideHeading?: boolean;
  showTopBorder?: boolean;
}) {
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedMode = settings?.orvletEnginePowerMode ?? "balanced";
  const observed = running === false ? undefined : power;
  const reasons = { "thermal-fair": "fair thermal pressure", "thermal-serious": "serious thermal pressure", "thermal-critical": "critical thermal pressure", "low-power-mode": "Low Power Mode", battery: "on battery", "battery-drain": "high battery drain", quiet: "Quiet mode" };
  const warningLabels: Partial<Record<keyof typeof reasons, string>> = {
    "battery-drain": "High battery drain",
    "thermal-serious": "Serious thermal pressure",
    "thermal-critical": "Critical thermal pressure",
  };
  const save = async (value: string) => {
    if (value !== "performance" && value !== "balanced" && value !== "quiet") return;
    setSaving(true);
    setError(null);
    try { await update({ orvletEnginePowerMode: value }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save power mode."); }
    finally { setSaving(false); }
  };
  const modeLabel = (mode: string) => (mode === "performance" ? "Performance" : mode === "quiet" ? "Quiet" : "Balanced");
  const openEngineMonitor = () => {
    requestModelLibraryTab("engine");
    setPendingSettingsSectionIntent("modelEngine");
  };
  const openLocalModels = () => {
    setPendingSettingsSectionIntent("localModels");
  };
  const observedWarnings = observed
    ? observed.reasons.filter((reason) => Boolean(warningLabels[reason]))
    : [];
  const renderObservedDetails = (live: OrvletEnginePower) => {
    const notes = live.reasons.filter((reason) => !warningLabels[reason]);
    return (
      <>
        Observed: {modeLabel(live.mode)} · {live.dutyCycle < 1 ? `decode at ${Math.round(live.dutyCycle * 100)}%` : "not throttling"}
        {notes.length ? ` (${notes.map((reason) => reasons[reason]).join(", ")})` : ""}
        {live.decodeSlotLimit !== undefined ? ` · batched decode limited to ${live.decodeSlotLimit} ${live.decodeSlotLimit === 1 ? "request" : "requests"} at a time` : ""}
        {live.conditions.batteryDischargeWatts !== undefined && live.conditions.batteryDischargeWatts > 0 ? ` · battery discharging at about ${live.conditions.batteryDischargeWatts} W` : ""}
      </>
    );
  };
  const warningBadge =
    observedWarnings.length > 0 ? (
      <span
        className="inline-flex items-center gap-1 text-ui-sm font-medium text-warning"
        data-testid="engine-power-warning"
      >
        <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{observedWarnings.map((reason) => warningLabels[reason]).join(", ")}</span>
      </span>
    ) : null;
  const observedLine = observed ? (
    <div className="space-y-1">
      {warningBadge ? <div>{warningBadge}</div> : null}
      <p className="text-ui-sm text-foreground-subtle" data-testid="engine-power-status">
        {renderObservedDetails(observed)}
      </p>
    </div>
  ) : null;
  const pendingLine =
    observed && observed.mode !== savedMode ? (
      <p className="text-ui-sm text-foreground-subtle">Saved mode is pending: {savedMode}. The observed policy will update when the engine applies it.</p>
    ) : null;
  const stoppedLine =
    running === false ? (
      <p className="text-ui-sm text-foreground-subtle">No live engine policy. The saved mode applies when the engine is running.</p>
    ) : null;

  if (readOnly) {
    // Compact inline status row on the Engine page; warnings surface on the top header line for fast scanning.
    return (
      <div className="space-y-1.5 py-2.5" data-testid="engine-power-mode">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-[16rem] flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {!hideHeading ? (
                <p className="text-ui-base font-medium text-foreground">Engine power mode</p>
              ) : (
                <span className="text-ui-base font-medium text-foreground">Engine power mode</span>
              )}
              {warningBadge}
            </div>
            <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid={observed ? "engine-power-status" : undefined}>
              {observed ? renderObservedDetails(observed) : <>Saved: {modeLabel(savedMode)}</>}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={openLocalModels}
          >
            Change in Local models
            <ChevronRightIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
          </Button>
        </div>
        {pendingLine}
        {stoppedLine}
      </div>
    );
  }

  return (
    <div className={showTopBorder ? "border-t border-border" : undefined} data-testid="engine-power-mode">
      <SettingsRow
        label="Engine power mode"
        description={
          <div className="space-y-1">
            <p>Balanced responds to battery and thermal conditions. Quiet slows decoding to reduce heat; macOS controls the fans.</p>
            {observedLine ?? (
              <p>
                Saved for the current or next engine. Open{" "}
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={openEngineMonitor}
                  className="h-auto p-0 align-baseline text-ui-sm font-medium"
                >
                  Engine &amp; lab → Engine
                </Button>{" "}
                to see the live policy.
              </p>
            )}
          </div>
        }
        control={
          <Select value={savedMode} disabled={saving} onValueChange={(value) => void save(value)}>
            <SelectTrigger size="default" aria-label="Engine power mode" className="w-64 min-w-0 justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="performance">Performance</SelectItem>
              <SelectItem value="balanced">Balanced</SelectItem>
              <SelectItem value="quiet">Quiet</SelectItem>
            </SelectContent>
          </Select>
        }
        detail={
          pendingLine || stoppedLine || error ? (
            <div className="space-y-1">
              {pendingLine}
              {stoppedLine}
              {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

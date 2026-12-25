/**
 * Hybrid ANE + GPU accelerator controls and live telemetry inside Settings → Local models →
 * Orvlet Engine (`specs/hybrid-ane-gpu-acceleration.md`).
 *
 * Uses strictly public Core ML, CoreVideo/IOSurface, Metal, and MLX APIs. Persisted settings are
 * owned by `useSettings()`; live runtime state comes from `status.hybridAcceleration`.
 */
import { useState } from "react";
import {
  normalizeOrvletHybridAccelerationPreferences,
  type OrvletHybridAccelerationMode,
  type OrvletHybridAccelerationPreferences,
  type OrvletHybridAccelerationStatus,
} from "@orvlet/shared/orvlet-engine";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./orvletEngineShared.js";

function formatChipFamily(status: OrvletHybridAccelerationStatus, chipName?: string | null): string {
  const familyLabel =
    chipName?.trim() ||
    (status.chipFamily === "a18pro"
      ? "Apple A18 Pro"
      : status.chipFamily === "unknown"
        ? "Unknown"
        : `Apple ${status.chipFamily.toUpperCase()}`);
  const capabilities: string[] = [];
  if (status.hasNativeFP8TensorOps) capabilities.push("native FP8");
  if (status.aneAvailable) capabilities.push("ANE ready");
  else capabilities.push("pure GPU");
  return `${familyLabel} (${capabilities.join(", ")})`;
}

function formatKeepAliveState(status: OrvletHybridAccelerationStatus): string {
  if (status.keepAliveActive) return "Active";
  const reason = status.keepAliveSuppressedReason;
  switch (reason) {
    case "disabled":
      return "Disabled";
    case "below-split-threshold":
      return "Idle (below 65.2K split threshold)";
    case "power-mode-quiet":
      return "Suppressed (Quiet mode)";
    case "low-power-mode":
      return "Suppressed (Low Power Mode)";
    case "on-battery":
      return "Suppressed (on battery)";
    case "thermal-pressure":
      return "Suppressed (thermal pressure)";
    default:
      return reason ? `Suppressed (${reason})` : "Idle";
  }
}

export function EngineHybridAcceleratorRow({
  status,
  chipName,
  showTopBorder = true,
}: {
  status?: OrvletHybridAccelerationStatus | null;
  chipName?: string | null;
  showTopBorder?: boolean;
}) {
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prefs = normalizeOrvletHybridAccelerationPreferences(settings?.orvletEngineHybridAcceleration);

  const save = async (delta: Partial<OrvletHybridAccelerationPreferences>) => {
    const next: OrvletHybridAccelerationPreferences = { ...prefs, ...delta };
    setSaving(true);
    setError(null);
    try {
      await update({ orvletEngineHybridAcceleration: next });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save hybrid acceleration settings.");
    } finally {
      setSaving(false);
    }
  };

  const handleModeChange = (value: string) => {
    if (value !== "auto" && value !== "off") return;
    void save({ mode: value as OrvletHybridAccelerationMode });
  };

  return (
    <div className={showTopBorder ? "border-t border-border" : undefined} data-testid="engine-hybrid-accelerator">
      <SettingsRow
        label="Hybrid ANE + GPU acceleration"
        description="Overlap serialized Neural Engine FFN execution with Metal GPU attention using public Core ML and IOSurface APIs. Auto enables hybrid mode only when paired throughput beats pure GPU on this Mac."
        control={
          <Select value={prefs.mode} disabled={saving} onValueChange={handleModeChange}>
            <SelectTrigger
              size="default"
              aria-label="Hybrid ANE + GPU acceleration mode"
              data-testid="engine-hybrid-mode-select"
              className="w-64 min-w-0 justify-between"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Auto (contention-gated)</SelectItem>
              <SelectItem value="off">Off</SelectItem>
            </SelectContent>
          </Select>
        }
        detail={
          <div className="space-y-1">
            {status ? (
              <dl
                className="flex flex-wrap gap-x-4 gap-y-1 text-ui-sm tabular-nums text-foreground-subtle"
                data-testid="engine-hybrid-accelerator-status"
              >
                <div>
                  <dt className="inline text-foreground-subtlest">Chip: </dt>
                  <dd className="inline text-foreground">{formatChipFamily(status, chipName)}</dd>
                </div>
                <div>
                  <dt className="inline text-foreground-subtlest">Pipeline: </dt>
                  <dd className="inline text-foreground">
                    {status.active ? "Active" : prefs.mode === "off" ? "Off" : "Standby (pure GPU)"}
                    {status.pairedSpeedupRatio != null ? (
                      <span className="font-mono">{` (${status.pairedSpeedupRatio.toFixed(2)}×)`}</span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-foreground-subtlest">FP8 V saved: </dt>
                  <dd className="inline tabular-nums text-foreground">
                    {status.fp8VBytesSaved > 0 ? formatBytes(status.fp8VBytesSaved) : "0 B"}
                  </dd>
                </div>
                {status.gqaReadReduction > 1 ? (
                  <div>
                    <dt className="inline text-foreground-subtlest">GQA KV reads: </dt>
                    <dd className="inline text-foreground">
                      <span className="font-mono">{`${status.gqaReadReduction.toFixed(0)}×`}</span> shared
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt className="inline text-foreground-subtlest">Keep-alive: </dt>
                  <dd className="inline text-foreground">{formatKeepAliveState(status)}</dd>
                </div>
              </dl>
            ) : (
              <p className="text-ui-sm text-foreground-subtle" data-testid="engine-hybrid-accelerator-idle-hint">
                Saved for the current or next engine. Start Orvlet Engine to inspect chip capabilities and live KV savings.
              </p>
            )}
            {status?.contentionGateReason ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="engine-hybrid-contention-reason">
                {status.contentionGateReason}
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
      <SwitchRow
        label="FP8 Value Island"
        description="Keep GPU-only 1-byte FP8 (e4m3) values inside INT8 KV attention with multi-head GQA shared KV reads (-50% V memory bandwidth vs FP16)."
        checked={prefs.fp8ValueIsland}
        disabled={saving}
        testId="engine-hybrid-fp8-value-island-toggle"
        onChange={(checked) => save({ fp8ValueIsland: checked })}
      />
      <SwitchRow
        label="16 KB Q·K threadgroup scratchpad"
        description="Reorder tiled INT8 Q·K scores in 16 KB on-chip threadgroup memory for bit-exact coalesced row-major write-back."
        checked={prefs.qkScratchpadCoalescing}
        disabled={saving}
        testId="engine-hybrid-qk-scratchpad-toggle"
        onChange={(checked) => save({ qkScratchpadCoalescing: checked })}
      />
      <SwitchRow
        label="Power-aware split-decode GPU keep-alive"
        description="Keep GPU clocks responsive during long-context split decode (65.2K+ tokens) on an isolated command queue. Auto-sleeps after 60 ms and yields on battery, Low Power Mode, Quiet mode, or thermal pressure."
        checked={prefs.splitDecodeGpuKeepAlive}
        disabled={saving}
        testId="engine-hybrid-keep-alive-toggle"
        onChange={(checked) => save({ splitDecodeGpuKeepAlive: checked })}
      />
    </div>
  );
}

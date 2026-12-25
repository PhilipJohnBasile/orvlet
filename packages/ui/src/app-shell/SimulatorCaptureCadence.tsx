const CADENCE_LABELS: Readonly<Record<string, string>> = {
  "promotion-ac": "ProMotion display on AC power",
  "standard-ac": "Standard display on AC power",
  "battery-power": "Battery power",
  "low-power-mode": "Low Power Mode",
  "cli-override": "Command-line setting",
};

export function SimulatorCaptureCadence({ targetFps, reason }: { targetFps: number; reason?: string }) {
  return (
    <p className="px-3 pt-1.5 text-ui-sm text-foreground-subtle">
      Target FPS {targetFps}
      {reason ? ` · ${CADENCE_LABELS[reason] ?? reason}` : ""}
    </p>
  );
}

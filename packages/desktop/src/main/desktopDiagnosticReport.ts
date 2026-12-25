// Help ▸ Troubleshooting ▸ Generate Diagnostic Report (specs/native-desktop-edges.md): one local
// text file, redacted, never uploaded. Pure formatting; Main gathers the inputs and writes the file.

export const DIAGNOSTIC_REPORT_LOG_LINES = 200;

export interface DiagnosticReportInput {
  generatedAt: Date;
  about: {
    appVersion: string;
    buildCommitId: string;
    environment: string;
    electronVersion: string;
    chromiumVersion: string;
    nodeVersion: string;
    osPlatform: string;
    osRelease: string;
    osVersion: string;
    osArch: string;
  };
  packaged: boolean;
  hardwareAccelerationEnabled: boolean;
  gpuFeatureStatus: Record<string, string>;
  displays: ReadonlyArray<{ width: number; height: number; scaleFactor: number }>;
  processes: ReadonlyArray<{ type: string; workingSetKilobytes: number }>;
  mainLogTail: string;
  homeDir: string;
}

/** Replaces the home folder with `~` (as a path prefix only) so user names do not appear. */
export function abbreviateHomePaths(text: string, homeDir: string): string {
  const home = homeDir.replace(/[\\/]+$/u, "");
  if (!home) return text;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return text.replace(new RegExp(`${escaped}(?=$|[\\\\/\\s"'):,])`, "gu"), "~");
}

/** The last `count` lines of a log text (without a trailing empty line). */
export function tailLines(text: string, count: number): string {
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count).join("\n");
}

function formatMegabytes(kilobytes: number): string {
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

export function formatDiagnosticReport(
  input: DiagnosticReportInput,
  redact: (text: string) => string,
): string {
  const processTotals = new Map<string, { count: number; kilobytes: number }>();
  for (const process of input.processes) {
    const total = processTotals.get(process.type) ?? { count: 0, kilobytes: 0 };
    total.count += 1;
    total.kilobytes += process.workingSetKilobytes;
    processTotals.set(process.type, total);
  }
  const log = abbreviateHomePaths(
    redact(tailLines(input.mainLogTail, DIAGNOSTIC_REPORT_LOG_LINES)),
    input.homeDir,
  );
  const lines = [
    "Orvlet diagnostic report. This file stays on this Mac; Orvlet never uploads it. Share it only if you choose to.",
    `Generated: ${input.generatedAt.toISOString()}`,
    "",
    "## App",
    `Version: ${input.about.appVersion} (${input.about.buildCommitId})`,
    `Environment: ${input.about.environment}${input.packaged ? "" : " (unpackaged)"}`,
    `Electron: ${input.about.electronVersion}`,
    `Chromium: ${input.about.chromiumVersion}`,
    `Node.js: ${input.about.nodeVersion}`,
    "",
    "## System",
    `OS: ${input.about.osPlatform} ${input.about.osRelease} (${input.about.osVersion})`,
    `Architecture: ${input.about.osArch}`,
    `Displays: ${
      input.displays.length === 0
        ? "none"
        : input.displays
            .map((display) => `${display.width}×${display.height} @${display.scaleFactor}x`)
            .join(", ")
    }`,
    "",
    "## Graphics",
    `Hardware acceleration: ${input.hardwareAccelerationEnabled ? "on" : "off"}`,
    ...Object.entries(input.gpuFeatureStatus)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([feature, status]) => `${feature}: ${status}`),
    "",
    "## Processes",
    ...[...processTotals.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(
        ([type, total]) => `${type}: ${total.count} (${formatMegabytes(total.kilobytes)})`,
      ),
    "",
    `## Main log (last ${DIAGNOSTIC_REPORT_LOG_LINES} lines, secrets redacted, home folder shown as ~)`,
    log || "(empty)",
    "",
  ];
  return lines.join("\n");
}

export function diagnosticReportFileName(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `orvlet-diagnostics-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.txt`;
}

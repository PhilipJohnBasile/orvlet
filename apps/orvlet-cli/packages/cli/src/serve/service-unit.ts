// `orvlet service` (row 3173): the launchd agent / systemd user unit text and the `service.env` file.
// Pure: no process, file system or network access, so the generated files can be tested exactly.

/** Keys `service.env` may never set: the service keeps the PATH and home it was installed with. */
export const PROTECTED_SERVICE_ENV_KEYS: readonly string[] = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "ORVLET_DATA_BASE_DIR", "ORVLET_STORAGE_DIR", "ORVLET_DESKTOP_HOME_DIR", "ORVLET_SESSION_DB_PATH"];

export type ServiceProblem = "service-stopped" | "restart-pending" | "linger-disabled";

export interface ServiceUnitOptions {
  label: string;
  /** Command that starts the CLI again: the executable and the arguments before `service run`. */
  file: string;
  prefixArgs: readonly string[];
  /** Arguments after `service run` (they are `orvlet serve` arguments). */
  serveArgs: readonly string[];
  logPath: string;
  home: string;
  path: string;
  /** Required by the resolved executable, for example Electron Node mode. */
  invocationEnv?: Record<string, string>;
}

const xml = (value: string) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

function validateUnitValues(options: ServiceUnitOptions): void {
  for (const value of [options.label, options.file, ...options.prefixArgs, ...options.serveArgs, options.logPath, options.home, options.path, ...Object.values(options.invocationEnv ?? {})]) {
    if (/[\x00-\x1f\x7f]/u.test(value)) throw new Error("Service unit values must not contain control characters.");
  }
}

export function buildLaunchdPlist(options: ServiceUnitOptions): string {
  validateUnitValues(options);
  const args = [options.file, ...options.prefixArgs, "service", "run", ...options.serveArgs];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(options.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xml(options.home)}</string>
    <key>PATH</key><string>${xml(options.path)}</string>
${Object.entries(options.invocationEnv ?? {}).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(options.logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(options.logPath)}</string>
</dict>
</plist>
`;
}

// Percent specifiers apply in every directive. ExecStart additionally expands dollar variables.
const systemdLiteral = (value: string) => value.replace(/%/gu, "%%");
const systemdQuote = (value: string, command = false) => {
  const literal = systemdLiteral(value).replace(/\$/gu, command ? "$$$$" : "$");
  return `"${literal.replace(/(["\\])/gu, "\\$1")}"`;
};

export function buildSystemdUnit(options: ServiceUnitOptions): string {
  validateUnitValues(options);
  const args = [options.file, ...options.prefixArgs, "service", "run", ...options.serveArgs];
  return `[Unit]
Description=Orvlet headless server (orvlet serve)
After=network.target

[Service]
ExecStart=${args.map((arg) => systemdQuote(arg, true)).join(" ")}
Environment=${systemdQuote(`HOME=${options.home}`)}
Environment=${systemdQuote(`PATH=${options.path}`)}
${Object.entries(options.invocationEnv ?? {}).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`).join("\n")}
Restart=on-failure
RestartSec=10
StandardOutput=append:${systemdLiteral(options.logPath)}
StandardError=append:${systemdLiteral(options.logPath)}

[Install]
WantedBy=default.target
`;
}

/** `KEY=value` lines; `#` comments and blank lines are ignored. Protected and malformed keys are reported, never applied. */
export function parseServiceEnv(text: string): { values: Record<string, string>; rejected: string[] } {
  const values: Record<string, string> = {};
  const rejected: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) {
      rejected.push(line.slice(0, 40));
      continue;
    }
    const key = match[1]!;
    let value = match[2]!.trim();
    if (value.length >= 2 && (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (PROTECTED_SERVICE_ENV_KEYS.includes(key.toUpperCase())) {
      rejected.push(key);
      continue;
    }
    values[key] = value;
  }
  return { values, rejected };
}

export interface ServiceStatusInput {
  installed: boolean;
  running: boolean;
  /** The unit file or `service.env` changed after the running process started. */
  changedSinceStart: boolean;
  /** Linux only: the user's systemd manager stops at logout (linger is off). */
  lingerOff?: boolean;
}

/** The named problem for a status, or null when the service is healthy. */
export function serviceProblem(input: ServiceStatusInput): ServiceProblem | null {
  if (!input.installed) return null;
  if (input.lingerOff) return "linger-disabled";
  if (!input.running) return "service-stopped";
  if (input.changedSinceStart) return "restart-pending";
  return null;
}

/** Managed drop-in filename written by `orvlet service protect` (row 3307). */
export const SYSTEMD_PROTECT_DROPIN_NAME = "90-orvlet-protect.conf";
export const DEFAULT_SYSTEMD_OOM_SCORE_ADJUST = -200;
export const MIN_SYSTEMD_OOM_SCORE_ADJUST = -900;
export const MAX_SYSTEMD_OOM_SCORE_ADJUST = 0;

export interface SystemdProtectOptions {
  /** Linux OOM score adjustment (`-900` to `0`, default `-200`). */
  oomScoreAdjust?: number;
}

export interface ParsedSystemdProtectDropIn {
  managedOomMemoryPressure?: string;
  oomPolicy?: string;
  oomScoreAdjust?: number;
  valid: boolean;
}

/** Validates a systemd unit filename and returns its drop-in directory basename (`<unit>.d`). */
export function systemdDropInDirName(unitName: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}\.service$/u.test(unitName) || unitName.includes("..")) {
    throw new Error("Invalid systemd service unit name.");
  }
  return `${unitName}.d`;
}

/** Validates an `OOMScoreAdjust` value for `orvlet service protect`. */
export function validateSystemdOomScoreAdjust(value: number): number {
  if (!Number.isInteger(value) || value < MIN_SYSTEMD_OOM_SCORE_ADJUST || value > MAX_SYSTEMD_OOM_SCORE_ADJUST) {
    throw new Error(
      `OOMScoreAdjust must be an integer from ${MIN_SYSTEMD_OOM_SCORE_ADJUST} to ${MAX_SYSTEMD_OOM_SCORE_ADJUST}.`,
    );
  }
  return value;
}

/**
 * Pure systemd drop-in text for `orvlet service protect` (row 3307):
 * shields the Orvlet Host service from `systemd-oomd` and kernel OOM kills under agent memory pressure.
 */
export function buildSystemdProtectDropIn(options: SystemdProtectOptions = {}): string {
  const oomScoreAdjust = validateSystemdOomScoreAdjust(options.oomScoreAdjust ?? DEFAULT_SYSTEMD_OOM_SCORE_ADJUST);
  return `# Managed by \`orvlet service protect\` (row 3307).
# Shields the Orvlet background service from systemd-oomd and kernel OOM kills under agent memory pressure.
[Service]
ManagedOOMMemoryPressure=omit
OOMPolicy=continue
OOMScoreAdjust=${oomScoreAdjust}
`;
}

/** Parses `[Service]` OOM protection directives from an existing drop-in file. */
export function parseSystemdProtectDropIn(text: string): ParsedSystemdProtectDropIn {
  let inService = false;
  let managedOomMemoryPressure: string | undefined;
  let oomPolicy: string | undefined;
  let oomScoreAdjust: number | undefined;

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inService = line === "[Service]";
      continue;
    }
    if (!inService) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "ManagedOOMMemoryPressure") managedOomMemoryPressure = value;
    else if (key === "OOMPolicy") oomPolicy = value;
    else if (key === "OOMScoreAdjust") {
      if (/^-?\d+$/u.test(value)) oomScoreAdjust = Number(value);
      else oomScoreAdjust = Number.NaN;
    }
  }

  const valid =
    managedOomMemoryPressure === "omit" &&
    oomPolicy === "continue" &&
    oomScoreAdjust !== undefined &&
    Number.isInteger(oomScoreAdjust) &&
    oomScoreAdjust >= MIN_SYSTEMD_OOM_SCORE_ADJUST &&
    oomScoreAdjust <= MAX_SYSTEMD_OOM_SCORE_ADJUST;

  return {
    ...(managedOomMemoryPressure !== undefined ? { managedOomMemoryPressure } : {}),
    ...(oomPolicy !== undefined ? { oomPolicy } : {}),
    ...(oomScoreAdjust !== undefined && Number.isFinite(oomScoreAdjust) ? { oomScoreAdjust } : {}),
    valid,
  };
}

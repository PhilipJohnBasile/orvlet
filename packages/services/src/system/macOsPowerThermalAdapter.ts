// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Async-only macOS `pmset` power & thermal telemetry adapter
 * (specs/council-r2-wave-b3-service-wiring.md, ledger row #3406).
 *
 * Parses `pmset -g batt`, `pmset -g therm`, and optional `pmset -g` low-power
 * flags into `PowerTelemetryInput` for `@orvlet/shared/workbench/power-budget-governor`.
 * Strictly zero synchronous I/O; accepts an injected `execCommand` for pure-CPU tests.
 */
import { execFile } from "node:child_process";
import type { TraceId } from "@orvlet/shared";
import type {
  PowerBudgetProfile,
  PowerSource,
  PowerTelemetryInput,
  ThermalState,
} from "@orvlet/shared/workbench/power-budget-governor";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";

const DEFAULT_PMSET_PATH = "/usr/bin/pmset";
const DEFAULT_EXEC_TIMEOUT_MS = 3_000;

export interface ExecCommandOptions {
  readonly timeoutMs?: number;
}

export interface ExecCommandOutput {
  readonly stdout: string;
  readonly stderr?: string;
}

export type AsyncExecCommand = (
  command: string,
  args: readonly string[],
  options?: ExecCommandOptions,
) => Promise<ExecCommandOutput>;

export type BatteryChargingStatus =
  | "charging"
  | "discharging"
  | "charged"
  | "finishing charge"
  | "ac attached"
  | "unknown";

export interface ParsedPmsetBatt {
  readonly powerSource: PowerSource;
  readonly batteryPercent: number;
  readonly hasBattery: boolean;
  readonly chargingStatus: BatteryChargingStatus;
  readonly lowPowerMode?: boolean;
}

export interface ParsedPmsetTherm {
  readonly thermalState: ThermalState;
  readonly cpuSpeedLimit?: number;
  readonly thermalLevel?: number;
  readonly noWarningRecorded: boolean;
}

export interface MacOsPowerThermalSample {
  readonly telemetry: PowerTelemetryInput;
  readonly battery: ParsedPmsetBatt;
  readonly thermal: ParsedPmsetTherm;
  readonly sampledAt: string;
}

export interface SamplePowerTelemetryParams {
  readonly profile: PowerBudgetProfile;
  readonly localHour?: number;
  readonly overnightApproved?: boolean;
  readonly traceId?: TraceId;
}

export interface MacOsPowerThermalAdapterOptions {
  readonly execCommand?: AsyncExecCommand;
  readonly pmsetPath?: string;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly queryLowPowerSettings?: boolean;
  readonly now?: () => Date;
  readonly logger?: ServiceLogger;
}

const THERMAL_RANK: Readonly<Record<ThermalState, number>> = {
  nominal: 0,
  fair: 1,
  serious: 2,
  critical: 3,
};

function maxThermalState(current: ThermalState, candidate: ThermalState): ThermalState {
  return THERMAL_RANK[candidate] > THERMAL_RANK[current] ? candidate : current;
}

function defaultExecCommand(
  command: string,
  args: readonly string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandOutput> {
  const timeout = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: typeof stdout === "string" ? stdout : "", stderr: typeof stderr === "string" ? stderr : "" });
    });
  });
}

/** Parses `lowpowermode` / `powermode` flags from `pmset -g` or `pmset -g batt` output. */
export function parsePmsetLowPowerModeOutput(output: string): boolean | undefined {
  const numeric = /^\s*(?:lowpowermode|powermode)\s+(\d+)\s*$/imu.exec(output);
  if (numeric?.[1] !== undefined) {
    return numeric[1] === "1";
  }
  const labeled = /\blow\s*power\s*mode\s*[:=]\s*(on|off|enabled|disabled|true|false|1|0)\b/iu.exec(output);
  if (!labeled?.[1]) return undefined;
  const val = labeled[1].toLowerCase();
  return val === "on" || val === "enabled" || val === "true" || val === "1";
}

function parseChargingStatus(output: string): BatteryChargingStatus {
  const lower = output.toLowerCase();
  if (lower.includes("finishing charge")) return "finishing charge";
  if (lower.includes("discharging")) return "discharging";
  if (lower.includes("charging")) return "charging";
  if (lower.includes("charged")) return "charged";
  if (lower.includes("ac attached")) return "ac attached";
  return "unknown";
}

/** Parses `pmset -g batt` stdout into AC/battery source, charge %, and optional low-power mode. */
export function parsePmsetBattOutput(stdout: string): ParsedPmsetBatt {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Empty output from pmset -g batt.");
  }

  let powerSource: PowerSource;
  if (/drawing from ['"]?AC Power['"]?/iu.test(trimmed)) {
    powerSource = "ac";
  } else if (/drawing from ['"]?(?:Battery|UPS) Power['"]?/iu.test(trimmed)) {
    powerSource = "battery";
  } else {
    throw new Error("Unable to determine power source from pmset -g batt output.");
  }

  const pctMatch = /(\d{1,3})\s*%/u.exec(trimmed);
  const hasBattery = pctMatch !== null || /InternalBattery/iu.test(trimmed);
  let batteryPercent: number;
  if (pctMatch?.[1] !== undefined) {
    const parsedPct = Number.parseInt(pctMatch[1], 10);
    batteryPercent = Number.isFinite(parsedPct) ? Math.max(0, Math.min(100, parsedPct)) : 0;
  } else {
    // Desktop Macs without an internal battery report AC Power with no battery percentage line.
    batteryPercent = powerSource === "ac" ? 100 : 0;
  }

  const lowPowerMode = parsePmsetLowPowerModeOutput(trimmed);
  return Object.freeze({
    powerSource,
    batteryPercent,
    hasBattery,
    chargingStatus: parseChargingStatus(trimmed),
    ...(lowPowerMode !== undefined ? { lowPowerMode } : {}),
  });
}

/** Parses `pmset -g therm` / thermal pressure stdout conservatively into `ThermalState`. */
export function parsePmsetThermOutput(stdout: string): ParsedPmsetTherm {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Empty output from pmset -g therm.");
  }

  const noWarningRecorded = /No thermal warning level has been recorded/iu.test(trimmed);
  let thermalState: ThermalState = "nominal";

  if (/\b(?:critical|trapping|sleeping)\b/iu.test(trimmed)) {
    thermalState = maxThermalState(thermalState, "critical");
  } else if (/\b(?:serious|heavy)\b/iu.test(trimmed)) {
    thermalState = maxThermalState(thermalState, "serious");
  } else if (/\b(?:fair|moderate|light)\b/iu.test(trimmed)) {
    thermalState = maxThermalState(thermalState, "fair");
  }

  let thermalLevel: number | undefined;
  const levelMatch = /\bThermal(?:_Warning)?_Level\s*[=:]\s*(\d+)\b/iu.exec(trimmed);
  if (levelMatch?.[1] !== undefined) {
    thermalLevel = Number.parseInt(levelMatch[1], 10);
    if (thermalLevel >= 3) thermalState = maxThermalState(thermalState, "critical");
    else if (thermalLevel === 2) thermalState = maxThermalState(thermalState, "serious");
    else if (thermalLevel === 1) thermalState = maxThermalState(thermalState, "fair");
  }

  let cpuSpeedLimit: number | undefined;
  const speedMatch = /\bCPU_Speed_Limit\s*[=:]\s*(\d+)\b/iu.exec(trimmed);
  if (speedMatch?.[1] !== undefined) {
    cpuSpeedLimit = Number.parseInt(speedMatch[1], 10);
    if (cpuSpeedLimit < 45) thermalState = maxThermalState(thermalState, "critical");
    else if (cpuSpeedLimit < 75) thermalState = maxThermalState(thermalState, "serious");
    else if (cpuSpeedLimit < 95) thermalState = maxThermalState(thermalState, "fair");
  }

  return Object.freeze({
    thermalState,
    ...(cpuSpeedLimit !== undefined ? { cpuSpeedLimit } : {}),
    ...(thermalLevel !== undefined ? { thermalLevel } : {}),
    noWarningRecorded,
  });
}

export class MacOsPowerThermalAdapter {
  private readonly execCommand: AsyncExecCommand;
  private readonly hasInjectedExec: boolean;
  private readonly pmsetPath: string;
  private readonly timeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly queryLowPowerSettings: boolean;
  private readonly now: () => Date;
  private readonly logger: ServiceLogger;

  constructor(options: MacOsPowerThermalAdapterOptions = {}) {
    this.hasInjectedExec = typeof options.execCommand === "function";
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.pmsetPath = options.pmsetPath ?? DEFAULT_PMSET_PATH;
    this.timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS);
    this.platform = options.platform ?? process.platform;
    this.queryLowPowerSettings = options.queryLowPowerSettings ?? true;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? createServiceLogger("MacOsPowerThermalAdapter");
  }

  async sample(params: SamplePowerTelemetryParams): Promise<MacOsPowerThermalSample> {
    if (!this.hasInjectedExec && this.platform !== "darwin") {
      throw new Error(`macOS pmset telemetry is unsupported on platform '${this.platform}'.`);
    }

    const [battResult, thermResult] = await Promise.all([
      this.execCommand(this.pmsetPath, ["-g", "batt"], { timeoutMs: this.timeoutMs }),
      this.execCommand(this.pmsetPath, ["-g", "therm"], { timeoutMs: this.timeoutMs }),
    ]);

    const battery = parsePmsetBattOutput(battResult.stdout);
    const thermal = parsePmsetThermOutput(thermResult.stdout);

    let lowPowerMode = battery.lowPowerMode;
    if (lowPowerMode === undefined && this.queryLowPowerSettings) {
      try {
        const settingsResult = await this.execCommand(this.pmsetPath, ["-g"], { timeoutMs: this.timeoutMs });
        lowPowerMode = parsePmsetLowPowerModeOutput(settingsResult.stdout);
      } catch {
        // Optional pmset -g fallback: keep undefined/false when unsupported by host or test double.
      }
    }

    const telemetry: PowerTelemetryInput = Object.freeze({
      powerSource: battery.powerSource,
      batteryPercent: battery.batteryPercent,
      lowPowerMode: lowPowerMode ?? false,
      thermalState: thermal.thermalState,
      profile: params.profile,
      ...(params.localHour !== undefined ? { localHour: params.localHour } : {}),
      ...(params.overnightApproved !== undefined ? { overnightApproved: params.overnightApproved } : {}),
    });

    this.logger.debug(
      params.traceId,
      `Sampled macOS power/thermal telemetry (source=${telemetry.powerSource}, batt=${telemetry.batteryPercent}%, lpm=${Boolean(telemetry.lowPowerMode)}, therm=${telemetry.thermalState})`,
    );

    return Object.freeze({
      telemetry,
      battery,
      thermal,
      sampledAt: this.now().toISOString(),
    });
  }
}

export function createMacOsPowerThermalAdapter(
  options: MacOsPowerThermalAdapterOptions = {},
): MacOsPowerThermalAdapter {
  return new MacOsPowerThermalAdapter(options);
}

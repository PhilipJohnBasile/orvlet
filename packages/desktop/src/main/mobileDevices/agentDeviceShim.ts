// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pinned, shell-safe `agent-device` CLI handoff builder for local simulators & emulators
// (specs/device-tools.md, "Pinned agent-device CLI handoff", WS-2F).
// Never auto-installs or downloads third-party binaries; strictly refuses shell metacharacters.
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  isAndroidEmulatorSerial,
  isIosSimulatorUdid,
  type MobileDevicePlatform,
} from "@orvlet/shared/mobile-devices";

const SHELL_METACHAR_PATTERN = /[\0\r\n\t;&|$`<>'"\\*?[\]{}()!~]/u;
const SAFE_BARE_ARG_PATTERN = /^[A-Za-z0-9_./:@+-]+$/u;
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export interface AgentDeviceDetectionResult {
  readonly available: boolean;
  /** Resolved executable path if installed, otherwise bare `agent-device`. */
  readonly binary: string;
  readonly source: "agent-device" | "orvlet-shim" | "missing";
  readonly note?: string;
}

export interface AgentDeviceBuildInput {
  readonly platform: MobileDevicePlatform;
  readonly deviceId: string;
  readonly sessionId?: string;
}

export interface AgentDeviceBuiltCommand {
  readonly command: string;
  readonly argv: readonly string[];
  readonly binary: string;
  readonly available: boolean;
  readonly source: AgentDeviceDetectionResult["source"];
  readonly note?: string;
}

export interface AgentDeviceCommandBuilderOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isExecutable?: (filePath: string) => Promise<boolean>;
  readonly extraDirs?: readonly string[];
}

export class AgentDeviceCommandError extends Error {
  constructor(
    readonly code: "invalid_platform" | "invalid_device_id" | "unsafe_argument",
    message: string,
  ) {
    super(message);
    this.name = "AgentDeviceCommandError";
  }
}

async function defaultIsExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** Rejects control characters and POSIX shell metacharacters before quoting. */
export function assertShellSafeToken(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AgentDeviceCommandError("unsafe_argument", `${fieldName} must not be empty.`);
  }
  if (SHELL_METACHAR_PATTERN.test(trimmed)) {
    throw new AgentDeviceCommandError(
      "unsafe_argument",
      `${fieldName} contains unsafe shell metacharacters and was refused.`,
    );
  }
  return trimmed;
}

/** Validates that a binary path contains no NUL/newline/control chars or shell injection chars. */
function assertSafeBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || /[\0\r\n;&|$`<>'"\\]/u.test(trimmed)) {
    throw new AgentDeviceCommandError(
      "unsafe_argument",
      "Resolved agent-device binary path contains unsafe shell characters.",
    );
  }
  return trimmed;
}

/** Single-quotes an argument for POSIX sh whenever it contains characters outside a safe bare set. */
export function quotePosixShellArg(value: string): string {
  if (SAFE_BARE_ARG_PATTERN.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Strict validation for the target platform + device identifier bound into the CLI command. */
export function validateDeviceTargetForCli(input: AgentDeviceBuildInput): {
  platform: MobileDevicePlatform;
  deviceId: string;
  sessionId?: string;
} {
  if (input.platform !== "ios" && input.platform !== "android") {
    throw new AgentDeviceCommandError(
      "invalid_platform",
      `Unsupported device platform "${String(input.platform)}". Use "ios" or "android".`,
    );
  }
  const safeDeviceId = assertShellSafeToken(input.deviceId, "deviceId");
  if (input.platform === "ios") {
    if (!isIosSimulatorUdid(safeDeviceId)) {
      throw new AgentDeviceCommandError(
        "invalid_device_id",
        "iOS simulator deviceId must be a valid UUID.",
      );
    }
  } else if (!isAndroidEmulatorSerial(safeDeviceId)) {
    throw new AgentDeviceCommandError(
      "invalid_device_id",
      "Android emulator deviceId must be a booted emulator serial (emulator-<port>).",
    );
  }

  let sessionId: string | undefined;
  if (input.sessionId !== undefined) {
    const trimmedSession = assertShellSafeToken(input.sessionId, "sessionId");
    if (!SAFE_SESSION_ID_PATTERN.test(trimmedSession)) {
      throw new AgentDeviceCommandError(
        "unsafe_argument",
        "sessionId must contain only letters, digits, dots, underscores, or hyphens.",
      );
    }
    sessionId = trimmedSession;
  }

  return {
    platform: input.platform,
    deviceId: input.platform === "ios" ? safeDeviceId.toUpperCase() : safeDeviceId,
    ...(sessionId ? { sessionId } : {}),
  };
}

/**
 * Detects a locally installed `agent-device` executable or Orvlet's device shim on PATH and standard
 * local macOS directories. Never spawns binaries and never installs third-party packages.
 */
export async function detectAgentDeviceBinary(
  options: AgentDeviceCommandBuilderOptions = {},
): Promise<AgentDeviceDetectionResult> {
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const home = env.HOME?.trim() || homedir();
  const pathDirs = (env.PATH ?? "")
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.startsWith("/"));
  const extraDirs = options.extraDirs ?? [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
  ];
  const dirs = [...new Set([...pathDirs, ...extraDirs])];

  const override = env.ORVLET_AGENT_DEVICE_BIN?.trim();
  if (override && override.startsWith("/") && (await isExecutable(override))) {
    return { available: true, binary: assertSafeBinaryPath(override), source: "orvlet-shim" };
  }

  for (const dir of dirs) {
    const candidate = join(dir, "agent-device");
    if (await isExecutable(candidate)) {
      return { available: true, binary: assertSafeBinaryPath(candidate), source: "agent-device" };
    }
  }

  for (const dir of dirs) {
    const shim = join(dir, "orvlet-agent-device");
    if (await isExecutable(shim)) {
      return { available: true, binary: assertSafeBinaryPath(shim), source: "orvlet-shim" };
    }
  }

  return {
    available: false,
    binary: "agent-device",
    source: "missing",
    note: "agent-device is not installed on PATH. Orvlet does not auto-install third-party CLI binaries; install agent-device manually or use device_screenshot.",
  };
}

export class AgentDeviceCommandBuilder {
  constructor(private readonly options: AgentDeviceCommandBuilderOptions = {}) {}

  detect(): Promise<AgentDeviceDetectionResult> {
    return detectAgentDeviceBinary(this.options);
  }

  async build(input: AgentDeviceBuildInput): Promise<AgentDeviceBuiltCommand> {
    const target = validateDeviceTargetForCli(input);
    const detected = await this.detect();
    const targetArgs =
      target.platform === "ios"
        ? ["--platform", "ios", "--udid", target.deviceId]
        : ["--platform", "android", "--serial", target.deviceId];
    const sessionArgs = target.sessionId ? ["--session", target.sessionId] : [];
    const argv = [detected.binary, ...targetArgs, ...sessionArgs];
    const command = argv.map(quotePosixShellArg).join(" ");
    return {
      command,
      argv,
      binary: detected.binary,
      available: detected.available,
      source: detected.source,
      ...(detected.note ? { note: detected.note } : {}),
    };
  }
}

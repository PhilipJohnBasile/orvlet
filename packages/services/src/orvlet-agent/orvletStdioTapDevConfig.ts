import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OrvletStdioTapDevState } from "@orvlet/shared";
import { getAppConfigDir } from "#src/paths.js";
import { isEffectiveDevelopmentNodeEnv } from "#src/runtime-tools/nodeEnv.js";

interface OrvletStdioTapStateFile {
  enabled?: boolean;
}

function isOrvletStdioTapDevVisible(): boolean {
  return isEffectiveDevelopmentNodeEnv();
}

function getOrvletStdioTapDevDir(): string {
  return join(getAppConfigDir(), "dev");
}

export function getOrvletStdioTapDevLogDir(): string {
  return join(getOrvletStdioTapDevDir(), "stdio-traffic");
}

function getOrvletStdioTapDevStatePath(): string {
  return join(getOrvletStdioTapDevDir(), "orvlet-stdio-tap.json");
}

function readStateFile(path: string): OrvletStdioTapStateFile {
  if (!existsSync(path)) {
    return {};
  }

  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as OrvletStdioTapStateFile) : {};
  } catch {
    return {};
  }
}

export function readOrvletStdioTapDevState(): OrvletStdioTapDevState {
  const visible = isOrvletStdioTapDevVisible();
  const statePath = getOrvletStdioTapDevStatePath();
  const fileState = readStateFile(statePath);
  return {
    enabled: visible && fileState.enabled === true,
    visible,
    logDir: getOrvletStdioTapDevLogDir(),
    statePath,
  };
}

export function setOrvletStdioTapDevEnabled(enabled: boolean): OrvletStdioTapDevState {
  const visible = isOrvletStdioTapDevVisible();
  const statePath = getOrvletStdioTapDevStatePath();
  mkdirSync(getOrvletStdioTapDevDir(), { recursive: true });
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        // developmental stdio The package is a high-frequency original protocol that can only be written by a clear switch to the side of the file, to avoid mistake in the production log.
        enabled: visible && enabled,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  return readOrvletStdioTapDevState();
}

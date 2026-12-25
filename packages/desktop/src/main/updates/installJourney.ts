// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Install & Restart journey record (specs/manual-in-app-updates.md, "Install and restart journey"):
// the steps and log of an install the user started after a verified download, and the result that must
// survive the relaunch. Pure state plus an injected asynchronous store; nothing here replaces the app.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { INSTALL_STEPS, type InstallJourney, type InstallResult, type InstallStep } from "@orvlet/shared/update-install";

export { INSTALL_STEPS, type InstallJourney, type InstallResult, type InstallStep };

export const MAX_INSTALL_LOG_LINES = 200;
const MAX_LINE_CHARS = 500;

export function startInstallJourney(fromVersion: string, toVersion: string): InstallJourney {
  return {
    fromVersion,
    toVersion,
    steps: { verify: "pending", prepare: "pending", replace: "pending", relaunch: "pending" },
    log: [],
    dismissable: false,
  };
}

export function beginStep(journey: InstallJourney, step: InstallStep): InstallJourney {
  return appendLog({ ...journey, steps: { ...journey.steps, [step]: "running" } }, `Started: ${step}`);
}

export function finishStep(journey: InstallJourney, step: InstallStep): InstallJourney {
  return appendLog({ ...journey, steps: { ...journey.steps, [step]: "done" } }, `Finished: ${step}`);
}

export function failStep(journey: InstallJourney, step: InstallStep, cause: string): InstallJourney {
  return appendLog({ ...journey, steps: { ...journey.steps, [step]: "failed" }, dismissable: true }, `Failed: ${step}: ${cause}`);
}

export function appendLog(journey: InstallJourney, line: string): InstallJourney {
  const log = [...journey.log, line.slice(0, MAX_LINE_CHARS)].slice(-MAX_INSTALL_LOG_LINES);
  return { ...journey, log };
}

export function journeyResult(journey: InstallJourney, finishedAt: string): InstallResult | null {
  const failedStep = INSTALL_STEPS.find((step) => journey.steps[step] === "failed");
  if (failedStep) {
    const line = [...journey.log].reverse().find((entry) => entry.startsWith(`Failed: ${failedStep}: `));
    return {
      status: "failed",
      fromVersion: journey.fromVersion,
      toVersion: journey.toVersion,
      step: failedStep,
      cause: line ? line.slice(`Failed: ${failedStep}: `.length) : "unknown error",
      finishedAt,
    };
  }
  // "relaunch" completes in the new process, so success is recorded just before quitting: verify,
  // prepare and replace done is enough.
  if (INSTALL_STEPS.slice(0, 3).every((step) => journey.steps[step] === "done")) {
    return { status: "success", fromVersion: journey.fromVersion, toVersion: journey.toVersion, finishedAt };
  }
  return null;
}

export interface InstallResultStore {
  save(result: InstallResult): Promise<void>;
  /** Returns the stored result once and deletes it, so success is reported a single time. */
  consume(): Promise<InstallResult | null>;
}

function isInstallResult(value: unknown): value is InstallResult {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const base = typeof record.fromVersion === "string" && typeof record.toVersion === "string" && typeof record.finishedAt === "string";
  if (!base) return false;
  if (record.status === "success") return true;
  return record.status === "failed" && typeof record.cause === "string" && INSTALL_STEPS.includes(record.step as InstallStep);
}

export function createInstallResultStore(filePath: string): InstallResultStore {
  return {
    async save(result) {
      await mkdir(dirname(filePath), { recursive: true });
      const temp = `${filePath}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(result), { mode: 0o600 });
      await rename(temp, filePath);
    },
    async consume() {
      const text = await readFile(filePath, "utf8").catch(() => null);
      if (text === null) return null;
      await rm(filePath, { force: true });
      try {
        const parsed: unknown = JSON.parse(text);
        return isInstallResult(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
  };
}

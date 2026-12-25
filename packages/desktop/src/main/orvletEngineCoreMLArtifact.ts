// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
  importArtifact,
  sweepUnregisteredArtifacts,
  type ArtifactImportChecks,
} from "@orvlet/services/node";
import type { OrvletEngineCoreMLArtifactImport } from "@orvlet/shared/orvlet-engine";

const exec = promisify(execFile);

interface CheckOutput {
  compiledPath?: string;
  compiledByCommand?: boolean;
  parity?: { status?: string; cosine?: number; minimumCosine?: number; maximumAbsoluteError?: number; outputs?: number; reason?: string };
  placement?: { status?: string; computeUnits?: string; operations?: number; neuralEngineOperations?: number; reason?: string };
}

/**
 * Row 2473: imports one prebuilt Neural Engine artifact through the engine's own Core ML checks
 * (specs/coreml-artifact-import.md). The artifact is copied to its final folder first; the engine
 * compiles it there, replays `parity.json`, and reports MLComputePlan placement. Only when both
 * gates pass does `importArtifact` publish the manifest with one atomic rename, so a failed or
 * killed import leaves the previous artifact registered.
 */
export async function importCoreMLArtifact(options: {
  executablePath: string;
  registry: string;
  source: string;
  env: NodeJS.ProcessEnv;
  name?: string;
}): Promise<OrvletEngineCoreMLArtifactImport> {
  const name = artifactName(options.name ?? basename(options.source));
  await sweepUnregisteredArtifacts(options.registry).catch(() => []);
  let check: Promise<CheckOutput> | undefined;
  const runCheck = (staged: string) => {
    check ??= runEngineCheck(options.executablePath, staged, options.env);
    return check;
  };
  const checks: ArtifactImportChecks = {
    compile: async (staged) => {
      const result = await runCheck(staged);
      if (!result.compiledPath) throw new Error("The engine did not return the compiled artifact's path.");
      return result.compiledPath;
    },
    parity: async () => (await runCheck("")).parity?.status === "passed",
    placement: async () => (await runCheck("")).placement?.status === "passed",
  };
  try {
    const result = await importArtifact({ registry: options.registry, name, source: options.source, checks });
    if (!result.ok) return { ok: false, name, reason: result.reason };
    const checked = await runCheck("").catch(() => undefined);
    return {
      ok: true,
      name,
      directory: join(options.registry, result.dir),
      ...(checked?.compiledByCommand === undefined ? {} : { compiledByCommand: checked.compiledByCommand }),
      ...(checked?.parity
        ? {
            parity: {
              status: checked.parity.status ?? "unknown",
              ...(checked.parity.cosine === undefined ? {} : { cosine: checked.parity.cosine }),
              ...(checked.parity.minimumCosine === undefined ? {} : { minimumCosine: checked.parity.minimumCosine }),
              ...(checked.parity.maximumAbsoluteError === undefined ? {} : { maximumAbsoluteError: checked.parity.maximumAbsoluteError }),
              outputs: checked.parity.outputs ?? 0,
              ...(checked.parity.reason ? { reason: checked.parity.reason } : {}),
            },
          }
        : {}),
      ...(checked?.placement
        ? {
            placement: {
              status: checked.placement.status ?? "unknown",
              computeUnits: checked.placement.computeUnits ?? "cpuAndNeuralEngine",
              operations: checked.placement.operations ?? 0,
              neuralEngineOperations: checked.placement.neuralEngineOperations ?? 0,
              ...(checked.placement.reason ? { reason: checked.placement.reason } : {}),
            },
          }
        : {}),
    };
  } catch (error) {
    return { ok: false, name, reason: message(error) };
  }
}

function artifactName(candidate: string): string {
  const cleaned = candidate.trim().replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64);
  return cleaned || "neural-engine-artifact";
}

async function runEngineCheck(
  executablePath: string,
  staged: string,
  env: NodeJS.ProcessEnv,
): Promise<CheckOutput> {
  try {
    const { stdout } = await exec(
      executablePath,
      ["coreml-artifact-check", "--model", staged, "--parity", join(staged, "parity.json"), "--min-neural-engine", "1"],
      { env, timeout: 10 * 60_000, maxBuffer: 32 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as CheckOutput;
    return parsed;
  } catch (error) {
    throw new Error(engineMessage(error));
  }
}

function engineMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim().split("\n").slice(-3).join(" ");
    const killed = (error as { killed?: unknown }).killed;
    if (killed === true) return "The Core ML artifact check timed out.";
  }
  return message(error);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// `orvlet storage guard --volume <dir> [--target <path>] [--min-root-free-gib <n>] [--emit-env] [--json]`
// (specs/external-volume-storage-guard.md): offline external-volume storage containment check and
// POSIX cache-pinning export generator. No runtime, no model, no network, no writes.
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_MIN_ROOT_FREE_GIB,
  buildExternalVolumeEnv,
  evaluateExternalVolumeGuard,
  formatExternalVolumeEnvExports,
} from "@orvlet/shared/external-volume-guard";

const GIB_BYTES = 1024 * 1024 * 1024;

export const STORAGE_COMMAND_USAGE = `Usage:
  orvlet storage guard --volume <dir> [--target <path>]... [--min-root-free-gib <n>] [--emit-env] [--json] [--cwd <dir>]

Verify that all 15 cache/temp environment variables and optional target paths stay inside a
mounted external volume and that the host root disk satisfies the free-space floor (default ${DEFAULT_MIN_ROOT_FREE_GIB} GiB).
With --emit-env, print POSIX-safe export lines pinning all 15 variables under --volume.
Exit 0: guard passed (or --emit-env succeeded on a mounted volume); 1: violation, unmounted volume, or invalid arguments.
`;

export interface StorageCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

function writeJsonError(
  stdout: NodeJS.WritableStream,
  code: string,
  message: string,
  volumePath: string | null = null,
): void {
  stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        volumePath,
        volumeMounted: false,
        violations: [{ code, message }],
      },
      null,
      2,
    )}\n`,
  );
}

export async function runStorageCommand(context: StorageCommandContext): Promise<number> {
  const jsonRequested = context.argv.includes("--json");
  let parsedArgs: ReturnType<
    typeof parseArgs<{
      options: {
        volume: { type: "string" };
        target: { type: "string"; multiple: true };
        "min-root-free-gib": { type: "string" };
        "emit-env": { type: "boolean" };
        json: { type: "boolean" };
        cwd: { type: "string" };
        help: { type: "boolean"; short: "h" };
      };
      allowPositionals: true;
    }>
  >;
  try {
    parsedArgs = parseArgs({
      args: [...context.argv],
      options: {
        volume: { type: "string" },
        target: { type: "string", multiple: true },
        "min-root-free-gib": { type: "string" },
        "emit-env": { type: "boolean" },
        json: { type: "boolean" },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonRequested) writeJsonError(context.stdout, "invalid_arguments", message);
    context.stderr.write(`${message}\n\n${STORAGE_COMMAND_USAGE}`);
    return 1;
  }

  const { values, positionals } = parsedArgs;
  const [action, extra] = positionals;
  if (values.help) {
    context.stdout.write(STORAGE_COMMAND_USAGE);
    return 0;
  }
  if (action !== "guard" || extra !== undefined) {
    const message = action ? `Unknown storage subcommand or extra argument: ${extra ?? action}.` : "Missing storage subcommand (expected: guard).";
    if (values.json) writeJsonError(context.stdout, "invalid_arguments", message);
    context.stderr.write(`${message}\n\n${STORAGE_COMMAND_USAGE}`);
    return 1;
  }
  const volumeArg = values.volume?.trim() ?? "";
  if (!volumeArg) {
    const message = "--volume <dir> is required.";
    if (values.json) writeJsonError(context.stdout, "missing_volume", message);
    context.stderr.write(`${message}\n\n${STORAGE_COMMAND_USAGE}`);
    return 1;
  }

  const baseDir = resolve(context.cwd, values.cwd ?? ".");
  const resolvedVolume = resolve(baseDir, volumeArg);

  let minRootFreeGiB = DEFAULT_MIN_ROOT_FREE_GIB;
  if (values["min-root-free-gib"] !== undefined) {
    const parsed = Number(values["min-root-free-gib"]);
    if (!Number.isFinite(parsed) || parsed < 0) {
      const message = `--min-root-free-gib must be a non-negative number (received ${JSON.stringify(values["min-root-free-gib"])}).`;
      if (values.json) writeJsonError(context.stdout, "invalid_arguments", message, resolvedVolume);
      context.stderr.write(`${message}\n\n${STORAGE_COMMAND_USAGE}`);
      return 1;
    }
    minRootFreeGiB = parsed;
  }

  if (values["emit-env"]) {
    let realVolume: string;
    try {
      const info = await stat(resolvedVolume);
      if (!info.isDirectory()) throw new Error("not a directory");
      realVolume = await realpath(resolvedVolume);
    } catch {
      const message = `External volume ${JSON.stringify(resolvedVolume)} is not mounted or not a directory.`;
      if (values.json) writeJsonError(context.stdout, "volume_not_mounted", message, resolvedVolume);
      context.stderr.write(`${message}\n`);
      return 1;
    }
    if (values.json) {
      context.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            volumePath: realVolume,
            volumeMounted: true,
            env: buildExternalVolumeEnv(realVolume),
            exports: formatExternalVolumeEnvExports(realVolume),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      context.stdout.write(formatExternalVolumeEnvExports(realVolume));
    }
    return 0;
  }

  const result = await evaluateExternalVolumeGuard({
    volumePath: resolvedVolume,
    env: context.env,
    targetPaths: values.target ?? [],
    minRootFreeGiB,
  });

  if (values.json) {
    context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const freeSummary =
      result.rootFreeBytes === null
        ? "root free unknown"
        : `root free ${(result.rootFreeBytes / GIB_BYTES).toFixed(2)} GiB (min ${(result.minRootFreeBytes / GIB_BYTES).toFixed(2)} GiB)`;
    const envPassed = result.envChecks.filter((entry) => entry.ok).length;
    context.stdout.write(
      `Storage guard ${result.ok ? "OK" : "FAILED"} for ${JSON.stringify(result.volumePath)}: ` +
        `mounted=${String(result.volumeMounted)}, ${freeSummary}, env=${envPassed}/${result.envChecks.length}, ` +
        `${result.violations.length} violation(s).\n`,
    );
    for (const violation of result.violations) {
      const where = violation.field ? ` (${violation.field})` : "";
      context.stdout.write(`[${violation.code}]${where}: ${violation.message}\n`);
    }
  }
  return result.ok ? 0 : 1;
}

import type { SpawnOptions } from "node:child_process";
import { withParentDeathWatchdogStdio, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";

/**
 * A command started in its own process group (POSIX) would outlive a killed agent runtime. The
 * parent-death watchdog ends that group when this runtime dies (specs/process-lifecycle.md). A Node
 * `shell` spawn is converted to an explicit shell argv first, exactly as Node would run it.
 */
export function withCommandParentDeathWatchdog(
  command: { file: string; args: readonly string[]; shell?: boolean | string },
  options: SpawnOptions,
  platform: string = process.platform,
): { file: string; args: string[]; options: SpawnOptions; wrapped: boolean } {
  if (!options.detached || platform === "win32") {
    return { file: command.file, args: [...command.args], options, wrapped: false };
  }
  const shell = options.shell ?? command.shell ?? false;
  const inner =
    shell === false
      ? { file: command.file, args: [...command.args] }
      : {
          file: typeof shell === "string" ? shell : "/bin/sh",
          args: ["-c", [command.file, ...command.args].join(" ")],
        };
  const wrapped = wrapWithParentDeathWatchdog(inner.file, inner.args, { platform });
  return {
    file: wrapped.file,
    args: [...wrapped.args],
    options: {
      ...options,
      shell: false,
      stdio: withParentDeathWatchdogStdio(
        options.stdio as string | readonly unknown[] | undefined,
      ) as SpawnOptions["stdio"],
    },
    wrapped: true,
  };
}

/**
 * Hidden command `__orvlet-dwf-child <entry path>`: entry point for the dynamic workflow sandbox process.
 *
 * The reason: SEA single-file builds **do not parse Node CLI flags** — when harness passes
 * `node --max-old-space-size=… <entry>` by default, the flag falls into the CLI's strict parseArgs, and the child process errors
 * out immediately, so under SEA every workflow run cannot behave the same as the official plugin host
 * (`plugin-host-command.ts`): under SEA the bootstrap makes harness re-exec a second time and that second
 * `run.ts` parseArgs is handled **beforehand** here.
 *
 * The payload no longer goes through argv (the Windows command line is limited to
 * 32,767 characters); harness writes the entry file containing `<cwd>/.orvlet/workflow-runs/<runId>.mjs`, and argv
 * ends at just that path. The input file itself is childMain and payload; only here does `import()` it and have the CLI process's
 * vm/readline/stdio injected and `start` called — this module is **no longer dependent on `@orvlet/dynamic-workflow-runtime`**.
 * The best-effort upper limit (`v8.setFlagsFromString`) is also carried along with the payload into the entry file.
 */

import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { ORVLET_DWF_CHILD_COMMAND } from "@orvlet/contracts";
import type { RunContext } from "@orvlet/shared-types";

export function isDwfChildInvocation(argv: readonly string[]): boolean {
  return argv[0] === ORVLET_DWF_CHILD_COMMAND;
}

/** The entry file export (produced by `renderChildEntry` in child-source.ts). */
interface ChildEntryModule {
  start?: (deps: {
    vm: { createContext: typeof createContext; runInContext: typeof runInContext };
    createInterface: typeof createInterface;
    stdin: NodeJS.ReadableStream;
    stdout: { write(chunk: string): unknown };
  }) => Promise<void>;
}

/**
 * Loads the generated entry ESM. Inside a SEA binary the embedded main script's `import()` resolves only built-in
 * modules ("No such built-in module: file:///…"), so a `require` created for the entry file loads it through the
 * regular loader (`require(esm)`: the entry has no top-level await and imports only `node:` built-ins). Outside SEA
 * the dynamic `import()` is kept. See specs/dynamic-workflows.md, "Workflow child in the standalone binary".
 */
export async function loadDwfChildEntry(
  entryPath: string,
  options: { sea?: boolean } = {},
): Promise<ChildEntryModule> {
  const absolute = resolve(entryPath);
  if (options.sea ?? isSea()) {
    return createRequire(absolute)(absolute) as ChildEntryModule;
  }
  return (await import(pathToFileURL(absolute).href)) as ChildEntryModule;
}

/**
 * Run the sandbox process until the script is over.`argv` The remaining parameter after the order is removed,**The End**It is the entrance document route.
 *
 * must await Finally I returned: CLI The entrance `run()` He will hang back 1s exit watchdog
 * (shutdown.ts of `scheduleCliExitWatchdog`), Returning is the same as giving watchdog in run The process of retreat was just started.
 */
export async function runDwfChildCommand(ctx: RunContext, argv: string[]): Promise<number> {
  const entryPath = argv[argv.length - 1];
  if (argv.length === 0 || entryPath === undefined) {
    ctx.stderr.write(`Usage: ${ORVLET_DWF_CHILD_COMMAND} <entry path>\n`);
    return 1;
  }

  try {
    // Dynamics import on one disk ESM (and plugin-host-command.ts Download the plug-in entrance equal amount). entrance file
    // determines for itself that this is not the process entry point ( argv[1] It is the child’s command name, not it), not self-open, from here to change start.
    const entry = await loadDwfChildEntry(entryPath);
    if (typeof entry.start !== "function") {
      throw new Error(`workflow entry file exports no start(): ${entryPath}`);
    }
    await entry.start({
      vm: { createContext, runInContext },
      createInterface,
      stdin: ctx.stdin,
      stdout: ctx.stdout,
    });
    return 0;
  } catch (error) {
    // stdout the Father’s Process NDJSON diagnosis can only go stderr — harness this is the child’s process stderr cause of
    // "The failure of the failure (the failure of harness.ts of child.on("close")).
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Workflow child failed: ${message}\n`);
    return 1;
  }
}

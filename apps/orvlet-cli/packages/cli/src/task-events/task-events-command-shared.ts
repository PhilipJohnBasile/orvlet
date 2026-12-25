// Shared by the `orvlet task-events` command modules (specs/local-task-event-archive.md).
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface TaskEventsCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
  now?: () => Date;
}

export function nowOf(context: TaskEventsCommandContext): () => Date {
  return context.now ?? (() => new Date());
}

/** Checks an export target: not a folder, not an existing file without --force, in an existing folder. */
export async function checkExportTarget(cwd: string, output: string, force: boolean): Promise<{ target: string } | { error: string }> {
  const target = resolve(cwd, output);
  const existing = await stat(target).catch(() => null);
  if (existing?.isDirectory()) return { error: `${target} is a folder. Give a file name.` };
  if (existing && !force) return { error: `${target} already exists. Pass --force to replace it.` };
  if (!(await stat(dirname(target)).catch(() => null))?.isDirectory()) return { error: `The folder ${dirname(target)} does not exist.` };
  return { target };
}

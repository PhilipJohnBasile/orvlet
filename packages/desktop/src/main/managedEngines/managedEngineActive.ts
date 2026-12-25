/**
 * Atomic active-engine routing preference (specs/in-app-inference-engine-lifecycle-row-3249.md).
 * Owned solely by Main's managedEngineManager; never adopts symlinked or damaged files.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  managedEngineActiveTargetSchema,
  type ManagedEngineActiveTarget,
} from "@orvlet/shared/managed-engine-installs";

const activeSchema = z.strictObject({
  version: z.literal(1),
  activeEngine: managedEngineActiveTargetSchema,
});

const FILE_NAME = ".active-engine.json";

async function assertSafeRoot(root: string): Promise<void> {
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(root)) !== resolve(root)) {
    throw new Error(
      "Active engine preference has a linked or unexpected root. Restore the owned preferences path first.",
    );
  }
}

export async function readActiveManagedEngine(root: string): Promise<ManagedEngineActiveTarget> {
  try {
    await assertSafeRoot(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "orvlet-engine";
    throw error;
  }
  let handle;
  try {
    handle = await open(join(root, FILE_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) {
      throw new Error("Unexpected active engine preference file type or size.");
    }
    const parsed = activeSchema.parse(JSON.parse(await handle.readFile("utf8")));
    return parsed.activeEngine;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "orvlet-engine";
    throw new Error(
      "Active engine preference could not be read safely. Back up and repair .active-engine.json; it was left unchanged.",
    );
  } finally {
    await handle?.close();
  }
}

export async function writeActiveManagedEngine(
  root: string,
  activeEngine: ManagedEngineActiveTarget,
): Promise<ManagedEngineActiveTarget> {
  const valid = managedEngineActiveTargetSchema.parse(activeEngine);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertSafeRoot(root);
  await readActiveManagedEngine(root);
  const temporary = join(root, `.active-engine.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(`${JSON.stringify({ version: 1, activeEngine: valid })}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertSafeRoot(root);
    await readActiveManagedEngine(root);
    await rename(temporary, join(root, FILE_NAME));
  } finally {
    await rm(temporary, { force: true });
  }
  return valid;
}

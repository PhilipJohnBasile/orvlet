import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  decodeOrvletBuiltinRelease,
  serializeOrvletBuiltinRelease,
} from "./orvlet-builtin-release.js";

export interface MaterializeOrvletBuiltinProviderConfigOptions {
  readonly environmentConfigRoot: string;
  readonly content: string;
}

/**
 * The environmental directory releases the only packed base line; upgrades to remove the old process as a condition, not retaining history hash The copy.
 * Separate with the download configuration, and reuse the unified lock and atomic writing, avoid and start the reading to half JSON.
 */
export async function materializeOrvletBuiltinProviderConfig(
  options: MaterializeOrvletBuiltinProviderConfigOptions,
): Promise<string> {
  const content = `${serializeOrvletBuiltinRelease(
    decodeOrvletBuiltinRelease(JSON.parse(options.content)),
  )}\n`;
  const filePath = join(
    options.environmentConfigRoot,
    "runtime",
    "provider",
    "bundled",
    "orvlet-builtin.json",
  );
  await withFileLock(filePath, async () => {
    if ((await readOptionalFile(filePath)) !== content) {
      await atomicWritePrivateTextFile(filePath, content);
    }
  });
  return filePath;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

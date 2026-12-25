// Reads and writes the self-declared age band file (specs/age-band-row1530.md):
// `~/.orvlet/cli/age-band.json` on this Mac only. Every decision reads the file again (no
// cache), so a declare/correct/delete applies to the next read in every process and after
// restart. Nothing here touches the network.
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AGE_BAND_FILE_NAME,
  EMPTY_AGE_BAND_FILE,
  declareAgeBand,
  deleteAgeBand,
  parseAgeBandText,
  serializeAgeBand,
  type AgeBand,
  type AgeBandFile,
} from "./age-band.js";
import { atomicWritePrivateTextFile, withFileLock } from "./node/privateFilePersistence.js";

export function ageBandHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || homedir();
}

export function ageBandPath(home: string = ageBandHome()): string {
  return join(home, ".orvlet", "cli", AGE_BAND_FILE_NAME);
}

/** A missing file is the `unset` state. A corrupt file is an error, never silently treated as a band. */
export async function readAgeBandFile(home: string = ageBandHome()): Promise<AgeBandFile> {
  let text: string;
  try {
    text = await readFile(ageBandPath(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY_AGE_BAND_FILE };
    throw error;
  }
  const parsed = parseAgeBandText(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.file;
}

export async function writeAgeBandDeclaration(
  band: AgeBand,
  declaredAt: string,
  home: string = ageBandHome(),
): Promise<AgeBandFile> {
  const path = ageBandPath(home);
  return withFileLock(path, async () => {
    const next = declareAgeBand(await readAgeBandFile(home), band, declaredAt);
    await atomicWritePrivateTextFile(path, serializeAgeBand(next));
    return next;
  });
}

/** Delete the stored declaration; the file itself is removed so no residue remains. */
export async function deleteAgeBandDeclaration(home: string = ageBandHome()): Promise<AgeBandFile> {
  const path = ageBandPath(home);
  return withFileLock(path, async () => {
    await rm(path, { force: true });
    return deleteAgeBand(await readAgeBandFile(home));
  });
}

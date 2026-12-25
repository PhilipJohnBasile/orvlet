// Reads and appends the Mac-wide AI outcome history next to the desktop settings file (row 3233).
import { appendFile, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AI_OUTCOME_HISTORY_FILE_NAME,
  AI_OUTCOME_HISTORY_MAX_RECORDS,
  parseAiOutcomeLines,
  type AiOutcomeRecord,
} from "../ai-outcome-history.js";
import { desktopSettingsFileFromEnv } from "./offline-guard.js";

const historyFile = (env: NodeJS.ProcessEnv) => join(dirname(desktopSettingsFileFromEnv(env)), AI_OUTCOME_HISTORY_FILE_NAME);

export async function readAiOutcomes(env: NodeJS.ProcessEnv = process.env): Promise<AiOutcomeRecord[]> {
  try {
    return parseAiOutcomeLines(await readFile(historyFile(env), "utf8")).slice(-AI_OUTCOME_HISTORY_MAX_RECORDS);
  } catch {
    return [];
  }
}

/** Appends one record; past about 400 KB the file starts over (the previous one is kept as `.1`). Best effort. */
export async function appendAiOutcome(record: AiOutcomeRecord, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = historyFile(env);
  try {
    const size = await stat(file).then((info) => info.size, () => 0);
    if (size > 400_000) await rename(file, `${file}.1`).catch(() => undefined);
    await appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // The history is a convenience; a failed write never affects the run.
  }
}

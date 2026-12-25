// The routing store: `<storage>/routing/finished-work.json`, written atomically. Owned by the CLI.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FinishedTask, Pin } from "./model.js";

export interface RoutingData { version: 1; history: FinishedTask[]; pins: Pin[] }
export const HISTORY_CAP = 5000;
export const routingFile = (storageRoot: string): string => join(storageRoot, "routing", "finished-work.json");

export async function loadRouting(storageRoot: string): Promise<RoutingData> {
  try {
    const parsed = JSON.parse(await readFile(routingFile(storageRoot), "utf8")) as Partial<RoutingData>;
    return { version: 1, history: Array.isArray(parsed.history) ? parsed.history : [], pins: Array.isArray(parsed.pins) ? parsed.pins : [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, history: [], pins: [] };
    throw new Error(`The routing file could not be read (${error instanceof Error ? error.message : String(error)}); it was left untouched.`);
  }
}

export async function saveRouting(storageRoot: string, data: RoutingData): Promise<void> {
  const file = routingFile(storageRoot);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const trimmed = { ...data, history: data.history.slice(-HISTORY_CAP) };
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

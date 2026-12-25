// Node store of the work ledger (specs/work-ledger.md): one append-only JSONL log per project in
// Orvlet's own data folder (not in the project), at
// `<data root>/ledger/<sha256 of the workspace identity>/ledger.jsonl`. Agents in several processes
// claim and file through the same log; every commit takes the cross-process lock, re-reads the
// fold, appends its events in one write and reports each event's outcome, so two agents that race
// for one row cannot both win. The store keeps no cache.
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "./node/privateFilePersistence.js";
import {
  WORK_LEDGER_LIMITS,
  foldWorkLedgerLog,
  type WorkLedgerActor,
  type WorkLedgerEvent,
  type WorkLedgerState,
  type WorkLedgerOutcome,
} from "./work-ledger.js";

const LEDGER_FILE = "ledger.jsonl";
const LEDGER_KEY_FILE = "workspace.json";

export class WorkLedgerFullError extends Error {
  readonly reason = "ledger_full";
  constructor(path: string) {
    super(`The work ledger ${path} reached its size limit; archive or remove it to continue.`);
  }
}

/** `{ORVLET_DATA_BASE_DIR or home}/.orvlet`: the data root the desktop passes to its agents. */
export function defaultWorkLedgerDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet");
}

export function workLedgerWorkspaceKey(workspace: { workspaceIdentity?: string; workspacePath: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export function workLedgerDir(dataRoot: string, workspace: { workspaceIdentity?: string; workspacePath: string }): string {
  const key = workLedgerWorkspaceKey(workspace);
  return join(dataRoot, "ledger", createHash("sha256").update(key).digest("hex").slice(0, 32));
}

export function workLedgerPath(dir: string): string {
  return join(dir, LEDGER_FILE);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event to commit; `id` may be preset so a later event of the same commit can refer to it. */
export type WorkLedgerEventInput = DistributiveOmit<WorkLedgerEvent, "v" | "id" | "at" | "actor"> & { id?: string };

export async function readWorkLedger(dir: string): Promise<WorkLedgerState> {
  let text = "";
  try {
    text = await readFile(workLedgerPath(dir), "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  return foldWorkLedgerLog(text);
}

/** True when the log is missing, empty or ends with a newline (no torn last line). */
async function endsWithNewline(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw cause;
  }
  return text.length === 0 || text.endsWith("\n");
}

/**
 * Appends events and folds the log again. Each event's outcome is the fold's, so a change that
 * lost a race (a stale revision or claim) is reported as rejected even though its line is in the
 * log. `workspaceKey` is recorded next to the log once, so the folder can be traced to its project.
 */
export async function commitWorkLedgerEvents(
  dir: string,
  actor: WorkLedgerActor,
  inputs: readonly WorkLedgerEventInput[],
  now: () => number = Date.now,
  workspaceKey?: string,
): Promise<{ state: WorkLedgerState; events: WorkLedgerEvent[]; outcomes: WorkLedgerOutcome[] }> {
  const path = workLedgerPath(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (workspaceKey) {
    await writeFile(join(dir, LEDGER_KEY_FILE), JSON.stringify({ workspace: workspaceKey }), { flag: "wx" }).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EEXIST") throw cause;
    });
  }
  const events = inputs.map((input) => ({ ...input, v: 1, id: input.id ?? `wle_${randomUUID()}`, at: now(), actor }) as WorkLedgerEvent);
  if (events.length > 0) {
    const text = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    await withFileLock(path, async () => {
      const size = (await stat(path).catch(() => null))?.size ?? 0;
      if (size + Buffer.byteLength(text) > WORK_LEDGER_LIMITS.logBytes) throw new WorkLedgerFullError(path);
      const prefix = (await endsWithNewline(path)) ? "" : "\n";
      await appendFile(path, prefix + text, { flag: "a", mode: 0o600 });
    });
  }
  const state = await readWorkLedger(dir);
  const outcomes = events.map((event) => state.outcomes.get(event.id) ?? ({ applied: false, reason: "invalid" } as WorkLedgerOutcome));
  return { state, events, outcomes };
}

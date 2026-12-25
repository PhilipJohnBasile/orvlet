// Append-only, hash-chained audit history of one improvement, mirrored by a private chain head in
// the CLI's storage (specs/reviewed-agent-improvement.md, "Audit history").
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  improvementAuditEventSchema,
  improvementPrivateHeadSchema,
  type ImprovementAuditEvent,
} from "./improvement-schema.js";

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** JSON with sorted object keys, so the hash of an event does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function auditEventHash(event: Omit<ImprovementAuditEvent, "hash">): string {
  return sha256(canonicalJson(event));
}

export const AUDIT_FILE = "audit.jsonl";

export async function readAuditChain(directory: string): Promise<ImprovementAuditEvent[]> {
  const text = await readFile(join(directory, AUDIT_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("The improvement has no audit history.");
    throw error;
  });
  if (!text.endsWith("\n")) throw new Error("The audit history is incomplete (no final line break).");
  const events: ImprovementAuditEvent[] = [];
  for (const [index, line] of text.slice(0, -1).split("\n").entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`Audit event ${index + 1} is not valid JSON.`);
    }
    const result = improvementAuditEventSchema.safeParse(parsed);
    if (!result.success) throw new Error(`Audit event ${index + 1} is not a valid event.`);
    const event = result.data;
    const previous = events.at(-1) ?? null;
    if (event.sequence !== index + 1) throw new Error(`Audit event ${index + 1} is out of sequence.`);
    if (event.previousHash !== (previous?.hash ?? null)) {
      throw new Error(`Audit event ${index + 1} does not continue the history.`);
    }
    const { hash, ...rest } = event;
    if (auditEventHash(rest) !== hash) throw new Error(`Audit event ${index + 1} was modified.`);
    events.push(event);
  }
  if (events.length === 0) throw new Error("The improvement has no audit history.");
  if (events[0]!.type !== "proposed") throw new Error("The audit history does not start with the proposal.");
  return events;
}

export function privateHeadPath(storageRoot: string, projectRoot: string, id: string): string {
  return join(storageRoot, "improvements", sha256(projectRoot).slice(0, 16), `${id}.json`);
}

export async function verifyPrivateHead(input: {
  storageRoot: string;
  projectRoot: string;
  id: string;
  events: readonly ImprovementAuditEvent[];
}): Promise<void> {
  const path = privateHeadPath(input.storageRoot, input.projectRoot, input.id);
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) {
    throw new Error("No private audit record exists for this improvement; it was not created by orvlet improve on this Mac.");
  }
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Reported below as a mismatch.
  }
  const parsed = improvementPrivateHeadSchema.safeParse(json);
  const head = input.events.at(-1)!;
  if (!parsed.success || parsed.data.head !== head.hash || parsed.data.events !== input.events.length || parsed.data.id !== input.id) {
    throw new Error("The audit history does not match the private audit record; it was changed outside orvlet improve.");
  }
}

async function writePrivateHead(storageRoot: string, projectRoot: string, id: string, events: number, head: string) {
  const path = privateHeadPath(storageRoot, projectRoot, id);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ id, projectRoot, events, head })}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** Appends one event after the verified chain and moves the private head to it. */
export async function appendAuditEvent(input: {
  directory: string;
  storageRoot: string;
  projectRoot: string;
  id: string;
  chain: readonly ImprovementAuditEvent[];
  type: ImprovementAuditEvent["type"];
  actor: string | null;
  details: ImprovementAuditEvent["details"];
  now?: () => Date;
}): Promise<ImprovementAuditEvent> {
  const previous = input.chain.at(-1) ?? null;
  const unsigned = {
    sequence: input.chain.length + 1,
    type: input.type,
    at: (input.now ?? (() => new Date()))().toISOString(),
    actor: input.actor,
    details: input.details,
    previousHash: previous?.hash ?? null,
  };
  const event: ImprovementAuditEvent = { ...unsigned, hash: auditEventHash(unsigned) };
  await appendFile(join(input.directory, AUDIT_FILE), `${JSON.stringify(event)}\n`, { flag: "a" });
  await writePrivateHead(input.storageRoot, input.projectRoot, input.id, event.sequence, event.hash);
  return event;
}

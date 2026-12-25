/**
 * Opt-in receipt-bound verified repair memory (specs/local-project-opportunities.md, row1544).
 *
 * A fix enters memory only when an observed failing exact check (the initial repair receipt) is
 * followed by an observed passing run of the same check after an agent turn (the verified receipt)
 * and the applied diff digest is recorded. Recall returns references only: every reused fix must
 * be re-verified and go through normal patch approval before it is applied. Pure and
 * runtime-validated: no file, network or model access. Hashing of diff bytes is done by the
 * caller through `createHash`, which this module also uses for the diff digest check.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { repairReceiptSchema, type RepairReceipt, type RepairStageObservation } from "./repair-receipts.js";

export const VERIFIED_FIX_MEMORY_SCHEMA_VERSION = 1;
export const VERIFIED_FIX_MAX_DIFF_CHARS = 200_000;
export const VERIFIED_FIX_DEFAULT_MIN_SIMILARITY = 0.5;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u, "Use a lowercase hexadecimal SHA-256.");
const revisionSchema = z.string().min(1).max(200);

export const verifiedFixEncoderSchema = z.object({
  id: z.string().min(1).max(200),
  version: z.string().min(1).max(100),
  digest: sha256Schema,
}).strict();

export const verifiedFixEntrySchema = z.object({
  version: z.literal(VERIFIED_FIX_MEMORY_SCHEMA_VERSION),
  id: z.string().min(1).max(500),
  workspaceKey: z.string().min(1).max(2000),
  sessionId: z.string().min(1).max(200),
  runId: z.string().uuid(),
  revisionBefore: revisionSchema,
  revisionAfter: revisionSchema,
  failure: z.object({
    stage: z.string().min(1).max(80),
    command: z.string().min(1).max(2000),
    status: z.literal("failed"),
    exitCode: z.number().int().nullable(),
    outputTail: z.string().max(4000),
  }).strict(),
  verifiedCommands: z.array(z.string().min(1).max(2000)).min(1).max(4),
  verifiedAt: z.number().int().nonnegative(),
  diff: z.object({
    text: z.string().min(1).max(VERIFIED_FIX_MAX_DIFF_CHARS),
    sha256: sha256Schema,
  }).strict(),
  encoder: verifiedFixEncoderSchema,
  admittedAt: z.number().int().nonnegative(),
}).strict();

export type VerifiedFixEntry = z.infer<typeof verifiedFixEntrySchema>;
export type VerifiedFixEncoder = z.infer<typeof verifiedFixEncoderSchema>;

export type VerifiedFixAdmission =
  | { ok: true; entry: VerifiedFixEntry }
  | { ok: false; reason: string };

/** The workspace identity is `workspaceIdentity?.trim() || workspacePath`; a path alone is local only. */
export function verifiedFixWorkspaceKey(workspace: { workspacePath: string; workspaceIdentity?: string | null }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function failedStageOf(receipt: Extract<RepairReceipt, { kind: "checked" }>): RepairStageObservation | undefined {
  return receipt.stages.find((stage) => stage.status === "failed");
}

/**
 * Admits one fix only when every gate holds. Failed, unrun, timed-out-after-pass, cancelled or
 * missing-tool checks are refused; the reason names the first gate that failed.
 */
export function admitVerifiedFix(input: {
  initial: RepairReceipt;
  verified: RepairReceipt;
  diff: string;
  diffSha256: string;
  encoder: VerifiedFixEncoder;
}): VerifiedFixAdmission {
  const refuse = (reason: string): VerifiedFixAdmission => ({ ok: false, reason });
  const initial = repairReceiptSchema.safeParse(input.initial);
  const verified = repairReceiptSchema.safeParse(input.verified);
  if (!initial.success || !verified.success) return refuse("A receipt failed runtime validation.");
  const before = initial.data;
  const after = verified.data;
  if (before.kind !== "checked" || before.phase !== "initial") return refuse("The original failure must be an observed initial check.");
  if (after.kind !== "checked" || after.phase !== "after-turn" || after.iteration < 1) {
    return refuse("The verification must be an observed check after an agent turn.");
  }
  if (before.sessionId !== after.sessionId || before.runId !== after.runId) return refuse("The receipts belong to different runs.");
  if (verifiedFixWorkspaceKey(before.workspace) !== verifiedFixWorkspaceKey(after.workspace)) {
    return refuse("The receipts belong to different workspace identities.");
  }
  const failed = failedStageOf(before);
  if (!failed) return refuse("No observed failing stage (a timed-out, unrun or cancelled check is not a verified failure).");
  if (failed.tool === null) return refuse("The original failure has no observed tool execution.");
  const passedStage = after.stages.find((stage) => stage.name === failed.name);
  if (!passedStage || passedStage.command !== failed.command) return refuse("The verification did not rerun the same failing stage.");
  if (after.stages.some((stage) => stage.status !== "passed" || stage.exitCode !== 0 || stage.tool === null)) {
    return refuse("Every verification stage must pass with an observed tool execution.");
  }
  if (before.stages.length !== after.stages.length || before.stages.some((stage, index) => stage.command !== after.stages[index]?.command || stage.name !== after.stages[index]?.name)) {
    return refuse("The verification must rerun the exact same check stages.");
  }
  const revisionBefore = before.sourceBefore.revision;
  const revisionAfter = after.sourceAfter.revision;
  if (revisionBefore === null || revisionAfter === null) return refuse("A source revision is unavailable.");
  if (before.sourceBefore.dirty === null || after.sourceAfter.dirty === null) return refuse("Repository dirty status is unavailable.");
  if (input.diff.length === 0 || input.diff.length > VERIFIED_FIX_MAX_DIFF_CHARS) return refuse("The applied diff is empty or too large.");
  if (sha256Text(input.diff) !== input.diffSha256) return refuse("The applied diff digest does not match the diff.");
  const workspaceKey = verifiedFixWorkspaceKey(after.workspace);
  const candidate = {
    version: VERIFIED_FIX_MEMORY_SCHEMA_VERSION,
    id: `fix:${sha256Text(`${workspaceKey}\n${after.id}\n${input.diffSha256}`)}`,
    workspaceKey,
    sessionId: after.sessionId,
    runId: after.runId,
    revisionBefore,
    revisionAfter,
    failure: {
      stage: failed.name,
      command: failed.command,
      status: "failed" as const,
      exitCode: failed.exitCode,
      outputTail: failed.outputTail,
    },
    verifiedCommands: after.stages.map((stage) => stage.command),
    verifiedAt: after.observedAt,
    diff: { text: input.diff, sha256: input.diffSha256 },
    encoder: input.encoder,
    admittedAt: after.observedAt,
  };
  const parsed = verifiedFixEntrySchema.safeParse(candidate);
  if (!parsed.success) return refuse("The admitted fix failed runtime validation.");
  return { ok: true, entry: parsed.data };
}

export const verifiedFixSnapshotSchema = z.object({
  schemaVersion: z.number().int().positive(),
  entries: z.array(z.unknown()).max(5000),
}).strict();

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/u).filter((token) => token.length >= 2));
}

export function verifiedFixSimilarity(left: string, right: string): number {
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export interface VerifiedFixRecallQuery {
  workspaceKey: string;
  encoder: VerifiedFixEncoder;
  /** Current source revision; an entry from another revision is refused, not served. */
  currentRevision: string | null;
  failure: { stage: string; command: string; outputTail: string };
  minSimilarity?: number;
  limit?: number;
}

export interface VerifiedFixRecallReference {
  entryId: string;
  similarity: number;
  /** Always true: a recalled fix is a reference that must be re-verified before any patch is applied. */
  requiresReverification: true;
  applyPolicy: "normal-patch-approval";
  revisionBefore: string;
  failure: VerifiedFixEntry["failure"];
  diff: VerifiedFixEntry["diff"];
}

export interface VerifiedFixRecallResult {
  references: VerifiedFixRecallReference[];
  refused: Record<"otherWorkspace" | "staleEncoder" | "changedRevision" | "lowSimilarity", number>;
}

export interface VerifiedFixStore {
  readonly entries: readonly VerifiedFixEntry[];
  add(entry: unknown): { added: boolean; reason?: string };
  remove(entryId: string): boolean;
  removeWorkspace(workspaceKey: string): number;
  recall(query: VerifiedFixRecallQuery): VerifiedFixRecallResult;
  exportSnapshot(): { schemaVersion: number; entries: VerifiedFixEntry[] };
}

/**
 * Creates a store. `importSnapshot` refuses a snapshot written by a newer schema (it cannot be
 * read safely) and never replaces a stored entry with an older admission for the same id.
 */
export function createVerifiedFixStore(initial: readonly unknown[] = []): VerifiedFixStore {
  const byId = new Map<string, VerifiedFixEntry>();
  const store: VerifiedFixStore = {
    get entries() {
      return [...byId.values()];
    },
    add(raw) {
      const parsed = verifiedFixEntrySchema.safeParse(raw);
      if (!parsed.success) return { added: false, reason: "The fix entry failed runtime validation." };
      const existing = byId.get(parsed.data.id);
      if (existing && existing.admittedAt > parsed.data.admittedAt) {
        return { added: false, reason: "A newer admission for this fix is already stored." };
      }
      byId.set(parsed.data.id, parsed.data);
      return { added: true };
    },
    remove(entryId) {
      return byId.delete(entryId);
    },
    removeWorkspace(workspaceKey) {
      let removed = 0;
      for (const [id, entry] of byId) if (entry.workspaceKey === workspaceKey) { byId.delete(id); removed += 1; }
      return removed;
    },
    recall(query) {
      const refused = { otherWorkspace: 0, staleEncoder: 0, changedRevision: 0, lowSimilarity: 0 };
      const minimum = query.minSimilarity ?? VERIFIED_FIX_DEFAULT_MIN_SIMILARITY;
      const probe = `${query.failure.stage}\n${query.failure.command}\n${query.failure.outputTail}`;
      const scored: VerifiedFixRecallReference[] = [];
      for (const entry of byId.values()) {
        if (entry.workspaceKey !== query.workspaceKey) { refused.otherWorkspace += 1; continue; }
        if (entry.encoder.id !== query.encoder.id || entry.encoder.version !== query.encoder.version || entry.encoder.digest !== query.encoder.digest) {
          refused.staleEncoder += 1;
          continue;
        }
        if (query.currentRevision === null || entry.revisionBefore !== query.currentRevision) { refused.changedRevision += 1; continue; }
        const similarity = verifiedFixSimilarity(probe, `${entry.failure.stage}\n${entry.failure.command}\n${entry.failure.outputTail}`);
        if (similarity < minimum) { refused.lowSimilarity += 1; continue; }
        scored.push({
          entryId: entry.id,
          similarity,
          requiresReverification: true,
          applyPolicy: "normal-patch-approval",
          revisionBefore: entry.revisionBefore,
          failure: entry.failure,
          diff: entry.diff,
        });
      }
      scored.sort((left, right) => right.similarity - left.similarity || left.entryId.localeCompare(right.entryId));
      return { references: scored.slice(0, query.limit ?? 5), refused };
    },
    exportSnapshot() {
      return { schemaVersion: VERIFIED_FIX_MEMORY_SCHEMA_VERSION, entries: [...byId.values()] };
    },
  };
  for (const entry of initial) store.add(entry);
  return store;
}

export function importVerifiedFixSnapshot(store: VerifiedFixStore, snapshot: unknown): { imported: number; refused: string[] } {
  const parsed = verifiedFixSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return { imported: 0, refused: ["The snapshot failed runtime validation."] };
  if (parsed.data.schemaVersion > VERIFIED_FIX_MEMORY_SCHEMA_VERSION) {
    return { imported: 0, refused: ["The snapshot was written by a newer schema and is refused rather than partially read."] };
  }
  let imported = 0;
  const refused: string[] = [];
  for (const entry of parsed.data.entries) {
    const result = store.add(entry);
    if (result.added) imported += 1;
    else refused.push(result.reason ?? "The entry was refused.");
  }
  return { imported, refused };
}

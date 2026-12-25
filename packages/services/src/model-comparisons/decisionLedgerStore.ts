// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Workspace-scoped atomic file-locked Decision Ledger store (specs/cross-lab-5x5-council.md).
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Emitter, type Event } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { withFileLock } from "@orvlet/shared/node";
import type { ClaimCapsule } from "@orvlet/shared/claim-capsule";
import {
  buildClaimCapsuleFromDecision,
  decisionLedgerEntrySchema,
  decisionLedgerFileSchema,
  formatDecisionId,
  renderDecisionLedgerMarkdown,
  type DecisionId,
  type DecisionLedgerEntry,
  type DecisionLedgerFile,
} from "@orvlet/shared/model-comparisons";
import { getAppConfigDir } from "#src/paths.js";
import type { ModelComparisonWorkspaceRef } from "./modelComparison.js";
import { ComparisonError } from "./modelComparisonRequests.js";

export interface DecisionLedgerChange {
  workspaceKey: string;
  decisionId: DecisionId;
}

export type DecisionLedgerDraft = Omit<DecisionLedgerEntry, "decisionId" | "createdAt" | "updatedAt">;

export interface DecisionLedgerStore {
  readonly onDidChangeDecisionLedger: Event<DecisionLedgerChange>;
  list(ref: ModelComparisonWorkspaceRef): Promise<DecisionLedgerEntry[]>;
  get(ref: ModelComparisonWorkspaceRef, decisionId: DecisionId): Promise<DecisionLedgerEntry | null>;
  record(ref: ModelComparisonWorkspaceRef, draft: DecisionLedgerDraft): Promise<DecisionLedgerEntry>;
  supersede(
    ref: ModelComparisonWorkspaceRef,
    decisionId: DecisionId,
    supersededByDecisionId: DecisionId,
  ): Promise<DecisionLedgerEntry>;
  exportMarkdown(ref: ModelComparisonWorkspaceRef, workspaceLabel?: string): Promise<{ markdown: string }>;
  exportClaimCapsule(
    ref: ModelComparisonWorkspaceRef,
    decisionId: DecisionId,
    options?: { candidateRevision?: string; rerunCommand?: string },
  ): Promise<ClaimCapsule>;
}

function workspaceKeyOf(ref: ModelComparisonWorkspaceRef): string {
  const identity = ref.workspaceIdentity?.trim();
  if (identity && isRemoteWorkspaceIdentity(identity)) {
    throw new ComparisonError("Decision ledgers run on this Mac only. Open a local project.");
  }
  const key = identity || ref.workspacePath.trim();
  if (!key) throw new ComparisonError("Open a local project to access its decision ledger.");
  return key;
}

function workspaceHashOf(workspaceKey: string): string {
  return createHash("sha256").update(workspaceKey, "utf8").digest("hex");
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

export function createDecisionLedgerStore(options?: {
  dir?: string;
  now?: () => number;
}): DecisionLedgerStore {
  const dir = options?.dir ?? join(getAppConfigDir(), "decision-ledgers");
  const now = options?.now ?? Date.now;
  const changes = new Emitter<DecisionLedgerChange>();
  const queues = new Map<string, Promise<unknown>>();

  const fileOf = (workspaceKey: string) => join(dir, workspaceHashOf(workspaceKey), "ledger.json");
  const legacyFileOf = (workspaceKey: string) => join(dir, `${workspaceHashOf(workspaceKey).slice(0, 32)}.json`);

  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    queues.set(key, next);
    const clear = () => {
      if (queues.get(key) === next) queues.delete(key);
    };
    void next.then(clear, clear);
    return next;
  }

  async function readLedgerFileStrict(path: string, workspaceKey: string): Promise<DecisionLedgerFile | null> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw new ComparisonError("Workspace decision ledger could not be read; refusing to overwrite existing decisions.");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new ComparisonError("Workspace decision ledger is corrupted (invalid JSON); refusing to overwrite existing decisions.");
    }
    const parsed = decisionLedgerFileSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.workspaceKey !== workspaceKey) {
      throw new ComparisonError("Workspace decision ledger failed schema or workspace verification; refusing to overwrite existing decisions.");
    }
    return parsed.data;
  }

  async function readLedger(workspaceKey: string): Promise<DecisionLedgerFile> {
    const canonical = await readLedgerFileStrict(fileOf(workspaceKey), workspaceKey);
    if (canonical) return canonical;
    const legacy = await readLedgerFileStrict(legacyFileOf(workspaceKey), workspaceKey);
    if (legacy) return legacy;
    return { version: 1, workspaceKey, nextSequence: 1, entries: [] };
  }

  async function writeLedger(file: DecisionLedgerFile): Promise<DecisionLedgerFile> {
    const checked = decisionLedgerFileSchema.parse(file);
    const target = fileOf(checked.workspaceKey);
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, target);
    return checked;
  }

  return {
    onDidChangeDecisionLedger: changes.event,

    async list(ref) {
      const workspaceKey = workspaceKeyOf(ref);
      const ledger = await readLedger(workspaceKey);
      return [...ledger.entries].sort((left, right) => right.createdAt - left.createdAt);
    },

    async get(ref, decisionId) {
      const workspaceKey = workspaceKeyOf(ref);
      const ledger = await readLedger(workspaceKey);
      return ledger.entries.find((entry) => entry.decisionId === decisionId) ?? null;
    },

    async record(ref, draft) {
      const workspaceKey = workspaceKeyOf(ref);
      return serialized(workspaceKey, () =>
        withFileLock(fileOf(workspaceKey), async () => {
          const current = await readLedger(workspaceKey);
          const existingForTurn = current.entries.find(
            (entry) => entry.councilSessionId === draft.councilSessionId && entry.turnId === draft.turnId,
          );
          if (existingForTurn) return existingForTurn;
          const timestamp = now();
          const decisionId = formatDecisionId(current.nextSequence);
          const entry = decisionLedgerEntrySchema.parse({
            ...draft,
            decisionId,
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          const entries = current.entries.map((existing) =>
            draft.supersedesDecisionId && existing.decisionId === draft.supersedesDecisionId
              ? {
                  ...existing,
                  status: "superseded" as const,
                  supersededByDecisionId: decisionId,
                  updatedAt: timestamp,
                }
              : existing,
          );
          entries.push(entry);
          await writeLedger({
            version: 1,
            workspaceKey,
            nextSequence: current.nextSequence + 1,
            entries,
          });
          changes.fire({ workspaceKey, decisionId });
          return entry;
        }),
      );
    },

    async supersede(ref, decisionId, supersededByDecisionId) {
      if (decisionId === supersededByDecisionId) {
        throw new ComparisonError("A decision cannot supersede itself.");
      }
      const workspaceKey = workspaceKeyOf(ref);
      return serialized(workspaceKey, () =>
        withFileLock(fileOf(workspaceKey), async () => {
          const current = await readLedger(workspaceKey);
          const target = current.entries.find((entry) => entry.decisionId === decisionId);
          const successor = current.entries.find((entry) => entry.decisionId === supersededByDecisionId);
          if (!target || !successor) {
            throw new ComparisonError("Unknown decision entry in this workspace ledger.");
          }
          const timestamp = now();
          let updatedTarget: DecisionLedgerEntry | undefined;
          const entries = current.entries.map((entry) => {
            if (entry.decisionId === decisionId) {
              updatedTarget = {
                ...entry,
                status: "superseded",
                supersededByDecisionId,
                updatedAt: timestamp,
              };
              return updatedTarget;
            }
            if (entry.decisionId === supersededByDecisionId && !entry.supersedesDecisionId) {
              return { ...entry, supersedesDecisionId: decisionId, updatedAt: timestamp };
            }
            return entry;
          });
          await writeLedger({ ...current, entries });
          changes.fire({ workspaceKey, decisionId });
          return updatedTarget!;
        }),
      );
    },

    async exportMarkdown(ref, workspaceLabel) {
      const entries = await this.list(ref);
      return {
        markdown: renderDecisionLedgerMarkdown(entries, workspaceLabel ?? ref.workspacePath),
      };
    },

    async exportClaimCapsule(ref, decisionId, capsuleOptions) {
      const entry = await this.get(ref, decisionId);
      if (!entry) throw new ComparisonError(`Decision ${decisionId} was not found.`);
      return buildClaimCapsuleFromDecision(entry, capsuleOptions);
    },
  };
}

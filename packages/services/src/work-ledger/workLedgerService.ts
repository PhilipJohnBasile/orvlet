// Local Host implementation of IWorkLedgerService (specs/work-ledger.md). No cache: every call folds
// the project's log again, so the agents' claims and verdicts from CLI processes and the user's
// changes here meet in one place.
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  WORK_LEDGER_LIMITS,
  workLedgerSnapshot,
  type WorkLedgerSnapshot,
} from "@orvlet/shared/work-ledger";
import { commitWorkLedgerEvents, readWorkLedger, workLedgerDir, workLedgerWorkspaceKey, type WorkLedgerEventInput } from "@orvlet/shared/work-ledger-node";
import { getOrvletDataRootDir } from "../paths.js";
import type { IWorkLedgerService, WorkLedgerChangeResult, WorkLedgerRef, WorkLedgerUserChange } from "./workLedger.js";

const REASON_TEXT: Record<string, string> = {
  stale_revision: "The row changed in the meantime. The ledger shows its current state.",
  unknown_row: "The row no longer exists.",
  duplicate_id: "That row number is already used.",
  held: "The row is on hold; release the hold first.",
  claimed_by_other: "Another agent has claimed the row.",
  not_claimed: "The row is not claimed by you.",
  stale_claim: "That claim is no longer the row's current claim; claim it again.",
  already_have: "The row is already Have.",
  invalid_verdict: "The verdict is not acceptable.",
  invalid: "The change is not valid.",
  ledger_full: "The work ledger is full.",
};

async function ledgerOf(ref: WorkLedgerRef): Promise<{ dir: string; key: string }> {
  if (!ref.workspacePath || !isAbsolute(ref.workspacePath)) throw new Error("The project path must be absolute.");
  const workspacePath = resolve(ref.workspacePath);
  if (!(await stat(workspacePath)).isDirectory()) throw new Error("The project path is not a folder.");
  const workspace = { workspaceIdentity: ref.workspaceIdentity, workspacePath };
  return { dir: workLedgerDir(getOrvletDataRootDir(), workspace), key: workLedgerWorkspaceKey(workspace) };
}

function toEvent(change: WorkLedgerUserChange): WorkLedgerEventInput | { invalid: string } {
  switch (change.kind) {
    case "add": {
      const requirement = change.requirement.trim();
      if (!requirement || requirement.length > WORK_LEDGER_LIMITS.requirement) {
        return { invalid: "A row needs a requirement of at most 2,000 characters." };
      }
      if (!Number.isInteger(change.i) || change.i <= 0) return { invalid: "A row needs a positive number." };
      if (!["S", "M", "L"].includes(change.size)) return { invalid: "A row's size must be S, M or L." };
      return {
        type: "row.added",
        row: { i: change.i, requirement, size: change.size, ...(change.notes ? { notes: change.notes.slice(0, WORK_LEDGER_LIMITS.notes) } : {}) },
      };
    }
    case "claim":
      return { type: "row.claimed", i: change.i, expectedRevision: change.revision, by: "user", token: "user" };
    case "release":
      return { type: "row.released", i: change.i, expectedRevision: change.revision, by: "user", token: "user" };
    case "hold":
      return { type: "row.held", i: change.i, expectedRevision: change.revision, reason: change.reason };
    case "unhold":
      return { type: "row.unheld", i: change.i, expectedRevision: change.revision };
  }
}

export function createWorkLedgerService(): IWorkLedgerService {
  return {
    async getWorkLedger(ref) {
      const { dir } = await ledgerOf(ref);
      return workLedgerSnapshot(await readWorkLedger(dir), Date.now());
    },
    async changeWorkLedger(params): Promise<WorkLedgerChangeResult> {
      const { dir, key } = await ledgerOf(params);
      const event = toEvent(params.change);
      if ("invalid" in event) {
        return { ok: false, reason: "invalid", message: event.invalid, ledger: workLedgerSnapshot(await readWorkLedger(dir), Date.now()) };
      }
      try {
        const committed = await commitWorkLedgerEvents(dir, { name: "user" }, [event], Date.now, key);
        const outcome = committed.outcomes[0]!;
        const ledger: WorkLedgerSnapshot = workLedgerSnapshot(committed.state, Date.now());
        return outcome.applied
          ? { ok: true, ledger }
          : { ok: false, reason: outcome.reason, message: ("message" in outcome ? outcome.message : undefined) ?? REASON_TEXT[outcome.reason] ?? outcome.reason, ledger };
      } catch (cause) {
        const reason = (cause as { reason?: string }).reason ?? "failed";
        const ledger = workLedgerSnapshot(await readWorkLedger(dir), Date.now());
        const message = REASON_TEXT[reason] ?? (cause instanceof Error ? cause.message : String(cause));
        return { ok: false, reason, message, ledger };
      }
    },
  };
}

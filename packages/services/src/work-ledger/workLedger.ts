// Work ledger of the Local Host's projects (specs/work-ledger.md, ledger row 2901). The project's
// append-only ledger is the single owner; this service reads its fold and writes the user's
// changes as events. Agents write the same log through `orvlet ledger`; the fold is the
// coordinator and refuses anything it cannot accept. Local Host only.
import type { WorkLedgerSize, WorkLedgerSnapshot } from "@orvlet/shared/work-ledger";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface WorkLedgerRef {
  workspacePath: string;
  /** The project's workspace identity when it has one; the ledger key is `workspaceIdentity?.trim() || workspacePath`. */
  workspaceIdentity?: string;
}

export type WorkLedgerUserChange =
  | { kind: "add"; i: number; requirement: string; size: WorkLedgerSize; notes?: string }
  | { kind: "claim"; i: number; revision: number }
  | { kind: "release"; i: number; revision: number }
  | { kind: "hold"; i: number; revision: number; reason: string }
  | { kind: "unhold"; i: number; revision: number };

export type WorkLedgerChangeResult =
  | { ok: true; ledger: WorkLedgerSnapshot }
  | { ok: false; reason: string; message: string; ledger: WorkLedgerSnapshot };

export interface IWorkLedgerService {
  /** The fold of the project's ledger, with the next easiest row, stale claims and holds. */
  getWorkLedger(params: WorkLedgerRef): Promise<WorkLedgerSnapshot>;
  /** A change by the person (`user`); a stale revision is refused with the current ledger. */
  changeWorkLedger(params: WorkLedgerRef & { change: WorkLedgerUserChange }): Promise<WorkLedgerChangeResult>;
}

export const IWorkLedgerService = createServiceDescriptor<IWorkLedgerService>(ServiceChannels.WorkLedger);

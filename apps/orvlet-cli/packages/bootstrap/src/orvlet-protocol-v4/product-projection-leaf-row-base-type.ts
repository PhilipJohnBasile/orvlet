import type { GoalState, SessionControl } from "@orvlet/shared/orvlet-protocol-v4";

export interface ProductProjectionRowBase {
  rowId: number;
  turnId: string;
  entityId: string;
  productTurnId: string;
  visibility: "visible";
  privateShell?: true;
  createdAt: number;
  recordedAt: number | undefined;
  createdAtSeq: number;
}

export interface ProductProjectionControlContext {
  phase: SessionControl["phase"];
  goalStatus: GoalState["status"] | null;
  compacting: boolean;
  goalVerifying: boolean;
  queueLength: number;
  autoDrain: boolean;
}

// Admission facts the CommandInbox attaches to an admitted envelope, read by the executor and its
// handlers. Kept apart from executor.ts so handlers can read them without importing the executor that
// registers them (no import cycle).
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";

export interface V4CommandAdmission {
  admissionSeq: number;
  admittedAt: number;
  queueItemId: string;
  /** The Host's run admission (specs/role-budget-administration.md, "Run admission"). */
  runLease?: import("../command-inbox-types.js").RunAdmissionLease;
}

export interface V4CommandExecutionContext {
  /** within auto-drain must be in reserve The previous handler The atomic test Core idle. */
  autoDrainPromotion?: true;
}

export type V4AdmittedCommandEnvelope = CommandEnvelope & {
  __v4Admission?: V4CommandAdmission;
  __v4ExecutionContext?: V4CommandExecutionContext;
};

export function commandAdmissionOf(envelope: CommandEnvelope): V4CommandAdmission {
  return (
    (envelope as V4AdmittedCommandEnvelope).__v4Admission ?? {
      admissionSeq: 0,
      admittedAt: Date.now(),
      queueItemId: `queue_${envelope.commandId}`,
    }
  );
}

export function commandExecutionContextOf(
  envelope: CommandEnvelope,
): V4CommandExecutionContext | undefined {
  return (envelope as V4AdmittedCommandEnvelope).__v4ExecutionContext;
}

import { repairReceiptSchema } from "@orvlet/shared";
import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

export function createRepairInputAdmission(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  owner: CommandPayloadMap["sendText"]["repairOwner"],
  commandId: CommandEnvelope["commandId"],
) {
  if (!owner) return undefined;
  const assertCurrent = () => {
    if (!host.assertRepairOwner) throw new Error("This runtime cannot fence repair input.");
    host.assertRepairOwner(record, owner);
  };
  return {
    assertCurrent,
    acquireLease(
      leaseId: string,
      forceStartNow: boolean,
      routingMode: ReturnType<NonNullable<V4CommandCoreHost["getInputRoutingMode"]>> | null,
    ) {
      // Repair belongs to one idle branch; it cannot take over a foreign turn or queue its input.
      if (forceStartNow || (routingMode !== null && routingMode !== "startNow")) {
        throw new Error("Repair needs ordinary idle input routing; its message was not queued or forced.");
      }
      assertCurrent();
      const lease = record.app.runtime.acquireForegroundPromotionLease({
        leaseId,
        mode: "idle-only",
        promotedInputId: commandId,
      });
      if (lease.kind !== "acquired") {
        throw new Error("The task became busy before repair input; its message was not sent.");
      }
    },
  };
}

async function appendRepairReceipt(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult> {
  const receipt = repairReceiptSchema.parse((envelope.payload as CommandPayloadMap["appendRepairReceipt"]).receipt);
  if (receipt.sessionId !== envelope.sessionId) throw new Error("The repair receipt belongs to another task.");
  const record = requireRecord(host, envelope.sessionId);
  if (!host.appendRepairReceipt) throw new Error("This runtime cannot persist repair history.");
  const result = await host.appendRepairReceipt(record, receipt);
  return { type: "repairReceiptAppended", ...result };
}
export const repairReceiptHandlers = { appendRepairReceipt };

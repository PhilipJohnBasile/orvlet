// The admission decision of one command, moved out of command-inbox.ts unchanged so that file stays
// within the size limit: session and base checks, the owner epoch fence, the row target and the
// business guard, in that order. Pure with respect to the inbox: it reads the host only.
import type { CommandAck, CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { COMMANDS_REQUIRING_BASE_REVISION, ROW_TARGETING_COMMANDS } from "@orvlet/shared/orvlet-protocol-v4";
import type { CommandInboxHost } from "./command-inbox-types.js";

export type CommandAdmissionDecision =
  | { kind: "execute"; ack: CommandAck }
  | { kind: "ack"; ack: CommandAck; remember: boolean };

export function decideCommandAdmission(host: CommandInboxHost, envelope: CommandEnvelope): CommandAdmissionDecision {
  const revision = envelope.sessionId === null ? 0 : host.getRevision(envelope.sessionId);
  if (revision === null || (envelope.type !== "createSession" && envelope.sessionId === null)) {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "rejected",
        reasonCode: "proto.sessionNotFound",
        revisionAtDecision: 0,
      },
    };
  }

  // Owner fencing (specs/dots.md, "Owner fencing of live controls"): any command that names the
  // log epoch it was built from acts only on that run of the session. A restarted agent process
  // has a new epoch, so a control rendered before the restart is answered stale, not forwarded.
  if (
    envelope.baseLogEpoch !== undefined &&
    !COMMANDS_REQUIRING_BASE_REVISION.has(envelope.type) &&
    envelope.sessionId !== null &&
    envelope.baseLogEpoch !== host.getLogEpoch(envelope.sessionId)
  ) {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "stale",
        reasonCode: "proto.staleLogEpoch",
        revisionAtDecision: revision,
      },
    };
  }

  if (COMMANDS_REQUIRING_BASE_REVISION.has(envelope.type)) {
    if (envelope.baseRevision === undefined) {
      return {
        kind: "ack",
        remember: false,
        ack: {
          commandId: envelope.commandId,
          status: "rejected",
          reasonCode: "proto.missingBaseRevision",
          revisionAtDecision: revision,
        },
      };
    }
    const logEpoch =
      envelope.sessionId === null ? null : host.getLogEpoch(envelope.sessionId);
    if (ROW_TARGETING_COMMANDS.has(envelope.type) && envelope.baseLogEpoch !== logEpoch) {
      return {
        kind: "ack",
        remember: false,
        ack: {
          commandId: envelope.commandId,
          status: "stale",
          reasonCode: "proto.staleLogEpoch",
          revisionAtDecision: revision,
        },
      };
    }
    if (envelope.baseRevision !== revision) {
      return {
        kind: "ack",
        remember: false,
        ack: {
          commandId: envelope.commandId,
          status: "stale",
          reasonCode: "proto.staleRevision",
          revisionAtDecision: revision,
        },
      };
    }
  }

  const targetDecision = host.validateRowTarget?.(envelope);
  if (targetDecision?.verdict === "stale") {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "stale",
        reasonCode: targetDecision.reasonCode,
        message: targetDecision.message,
        revisionAtDecision: revision,
      },
    };
  }
  if (targetDecision?.verdict === "reject") {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "rejected",
        reasonCode: targetDecision.reasonCode,
        message: targetDecision.message,
        revisionAtDecision: revision,
      },
    };
  }

  const decision = host.guard?.(envelope) ?? {
    verdict: "allow" as const,
  };
  if (decision.verdict === "stale") {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "stale",
        reasonCode: decision.reasonCode,
        message: decision.message,
        revisionAtDecision: revision,
      },
    };
  }
  if (decision.verdict === "reject") {
    return {
      kind: "ack",
      remember: false,
      ack: {
        commandId: envelope.commandId,
        status: "rejected",
        reasonCode: decision.reasonCode,
        message: decision.message,
        revisionAtDecision: revision,
      },
    };
  }
  if (decision.verdict === "noop") {
    return {
      kind: "ack",
      remember: true,
      ack: {
        commandId: envelope.commandId,
        status: "noop",
        reasonCode: decision.reasonCode,
        revisionAtDecision: revision,
        result: decision.result,
      },
    };
  }
  return {
    kind: "execute",
    ack: {
      commandId: envelope.commandId,
      status: "accepted",
      revisionAtDecision: revision,
    },
  };
}

// host side (services) constructs v4 commands and shares ACK (sending/consolidating interaction receipts).
//
// Parallel to the renderer's packages/ui/src/v4/commandFactory.ts: the renderer runs in the browser
// clientId is persisted in localStorage; the host keeps clientId stable for the process (host restart = new submission,
// the table is keyed by commandId and is unaffected). Not merged into one implementation because: the ui package cannot depend on services in reverse.
import { randomBytes } from "node:crypto";
import {
  COMMANDS_REQUIRING_BASE_REVISION,
  ROW_TARGETING_COMMANDS,
  type CommandAck,
  type CommandEnvelope,
  type CommandPayloadMap,
  type CommandType,
} from "@orvlet/shared/orvlet-protocol-v4";

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/** uuid v7 (RFC 9562): 48-bit Unix ms timestamp + 74-bit randomness; structured the same as the renderer factory. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(now);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  let hex = "";
  for (const byte of bytes) hex += HEX[byte];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** host services The process is stable clientId; pendingCommands Displays the presentation side of the table with the idempotent. */
const hostV4ClientId = `host-services-${uuidv7()}`;

interface CreateHostCommandEnvelopeInput<T extends CommandType> {
  type: T;
  payload: CommandPayloadMap[T];
  /** createSession Time for null. */
  sessionId: string | null;
  /**
   * The key. phone replayable of send_prompt using inputId (=traceId)to do commandId:
   * CLI Side of sendText using commandId for inputId The up turn, The final event inputId Capacity and
   * host command queue of traceId The account ( inputId→commandId to match).
   * Lack of production uuid v7 (stop/resolveInteraction The order is one time).
   */
  commandId?: string;
  /** The Phone replayable Keep the original submission clientId; Lack of use host The process is stable id. */
  clientId?: string;
  baseRevision?: number;
  baseLogEpoch?: string;
}

/** The construction host side command cover; CAS Lack of command baseRevision to throw out the ground. */
export function createHostCommandEnvelope<T extends CommandType>(
  input: CreateHostCommandEnvelopeInput<T>,
): CommandEnvelope {
  if (COMMANDS_REQUIRING_BASE_REVISION.has(input.type) && input.baseRevision === undefined) {
    throw new Error(`command ${input.type} is CAS Command must be carried baseRevision`);
  }
  if (ROW_TARGETING_COMMANDS.has(input.type) && !input.baseLogEpoch) {
    throw new Error(`command ${input.type} is row target Command must be carried baseLogEpoch`);
  }
  return {
    commandId: input.commandId ?? uuidv7(),
    clientId: input.clientId ?? hostV4ClientId,
    sessionId: input.sessionId,
    ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
    ...(input.baseLogEpoch ? { baseLogEpoch: input.baseLogEpoch } : {}),
    type: input.type,
    payload: input.payload,
    issuedAt: Date.now(),
  };
}

/** v4 The order was rejected by the service department ( rejected/stale/failed). code Structured distribution for the calling party, not matching the wrong document. */
class OrvletV4CommandRejectedError extends Error {
  readonly code = "ORVLET_V4_COMMAND_REJECTED";

  constructor(
    readonly commandType: CommandType,
    readonly ack: CommandAck,
    contextMessage: string,
  ) {
    super(
      `v4 command ${commandType} ${ack.status}` +
        `${ack.reasonCode ? ` (${ack.reasonCode})` : ""}` +
        `${ack.message ? `: ${ack.message}` : ""} — ${contextMessage}`,
    );
    this.name = "OrvletV4CommandRejectedError";
  }
}

/**
 * ACK The error of the image (Old) op Getting wrong word → v4 The Sixth):
 * - accepted: normal receipt; duplicate: same commandId Trying back and success;
 * - noop: Late to reply/It has been a success and a success. ( resolveInteraction first to the word);
 * - rejected/stale/failed: The structural errors, reasonCode Take it to the calling party.
 */
export function assertV4CommandAckOk(
  commandType: CommandType,
  ack: CommandAck,
  contextMessage: string,
): CommandAck {
  if (ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop") {
    return ack;
  }
  throw new OrvletV4CommandRejectedError(commandType, ack, contextMessage);
}

/**
 * Host-side CAS command submission with automatic retry on revision conflicts.
 * Retries command submission using updated revision numbers returned in stale ACKs.
 */
export async function sendHostCasCommandV4<T extends CommandType>(input: {
  send: (envelope: CommandEnvelope) => Promise<CommandAck>;
  type: T;
  payload: CommandPayloadMap[T];
  sessionId: string;
  contextMessage: string;
  maxAttempts?: number;
}): Promise<CommandAck> {
  const maxAttempts = input.maxAttempts ?? 4;
  let baseRevision = 0;
  let lastAck: CommandAck | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ack = await input.send(
      createHostCommandEnvelope({
        type: input.type,
        payload: input.payload,
        sessionId: input.sessionId,
        baseRevision,
      }),
    );
    if (ack.status === "stale") {
      lastAck = ack;
      baseRevision = ack.revisionAtDecision;
      continue;
    }
    return assertV4CommandAckOk(input.type, ack, input.contextMessage);
  }
  throw new OrvletV4CommandRejectedError(
    input.type,
    lastAck ?? {
      commandId: "",
      status: "stale",
      revisionAtDecision: baseRevision,
    },
    `${input.contextMessage}(continuously stale, Remove the re-examination`,
  );
}

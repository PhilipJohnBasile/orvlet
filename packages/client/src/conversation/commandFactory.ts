// Command Closed factory.
// commandId = uuid v7 (time is regular, re-examination is unchanged); clientId Each client instance is stable and sustainable,
// The service tables and pendingCommands The display all distinguishes by its submission end.
import {
  COMMANDS_REQUIRING_BASE_REVISION,
  ROW_TARGETING_COMMANDS,
  type CommandEnvelope,
  type CommandPayloadMap,
  type CommandType,
} from "@orvlet/shared/orvlet-protocol-v4";
import { uuidv7 } from "@orvlet/shared";
export { uuidv7 } from "@orvlet/shared";

const CLIENT_ID_STORAGE_KEY = "orvlet-v4-client-id:v1";
let cachedClientId: string | null = null;

/**
 * Stability of this client instance clientId. Priority localStorage I’m sorry, but I don’t know if I’m going to be able to do it again
 * The tables can still be recovered; no storage The environmental degradation is stable during the process.
 */
export function getV4ClientId(): string {
  if (cachedClientId) return cachedClientId;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(CLIENT_ID_STORAGE_KEY);
  } catch {
    // incognito / node No testing environment localStorage, Degrade to memory cache
  }
  const clientId = stored ?? `client-${uuidv7()}`;
  if (!stored) {
    try {
      localStorage.setItem(CLIENT_ID_STORAGE_KEY, clientId);
    } catch {
      // Over, to ignore
    }
  }
  cachedClientId = clientId;
  return clientId;
}

interface CreateCommandEnvelopeInput<T extends CommandType> {
  type: T;
  payload: CommandPayloadMap[T];
  /** createSession Time for null. */
  sessionId: string | null;
  baseRevision?: number;
  baseLogEpoch?: string;
}

/** Create a command cover; CAS Lack of command baseRevision Direct drop (customer programming errors are exposed). */
export function createCommandEnvelope<T extends CommandType>(
  input: CreateCommandEnvelopeInput<T>,
): CommandEnvelope {
  if (COMMANDS_REQUIRING_BASE_REVISION.has(input.type) && input.baseRevision === undefined) {
    throw new Error(`command ${input.type} is CAS Command must be carried baseRevision`);
  }
  if (ROW_TARGETING_COMMANDS.has(input.type) && !input.baseLogEpoch) {
    throw new Error(`command ${input.type} is row target Command must be carried baseLogEpoch`);
  }
  return {
    commandId: uuidv7(),
    clientId: getV4ClientId(),
    sessionId: input.sessionId,
    ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
    ...(input.baseLogEpoch ? { baseLogEpoch: input.baseLogEpoch } : {}),
    type: input.type,
    payload: input.payload,
    issuedAt: Date.now(),
  };
}

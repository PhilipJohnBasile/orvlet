// Passkey gating for the engine LAN share (specs/passkey-shared-access-row1515.md, "Wiring"):
// loads the sealed passkey store once, gates sharing actions on a live session while gating is
// on, and exposes the enrollment/sign-in/revocation/recovery operations the LAN surface calls.
import type { OrvletEngineLanPasskey } from "@orvlet/shared/orvlet-engine-lan";
import type {
  PasskeyAuthenticationOptions,
  PasskeyCredentialSummary,
  PasskeyHistoryEntry,
  PasskeyRegistrationOptions,
  PasskeySessionSummary,
  PasskeySharedAccess,
} from "./passkeySharedAccess.row1515.js";

export interface LanPasskeyMethods {
  passkeyStatus(): Promise<(OrvletEngineLanPasskey & { history: PasskeyHistoryEntry[] }) | null>;
  setPasskeyEnabled(enabled: boolean): Promise<void>;
  beginPasskeyRegistration(label: string): Promise<PasskeyRegistrationOptions>;
  finishPasskeyRegistration(input: {
    credentialId: string;
    clientDataJSON: string;
    attestationObject: string;
  }): Promise<PasskeyCredentialSummary>;
  beginPasskeyAuthentication(): Promise<PasskeyAuthenticationOptions>;
  finishPasskeyAuthentication(input: {
    credentialId: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
  }): Promise<{ sessionToken: string; session: PasskeySessionSummary }>;
  revokePasskeyCredential(credentialId: string): Promise<void>;
  revokePasskeySession(sessionId: string): Promise<void>;
  generatePasskeyRecoveryCode(): Promise<string>;
  redeemPasskeyRecoveryCode(
    code: string,
  ): Promise<{ sessionToken: string; session: PasskeySessionSummary }>;
}

/** The session set the Swift gateway enforces: hashes and expiries only, never raw tokens. */
export interface LanPasskeyGatewayPayload {
  required: boolean;
  sessions: Array<{ tokenHash: string; expiresAt: number }>;
}

export interface LanPasskeyGate extends LanPasskeyMethods {
  ensureLoaded(): Promise<void>;
  /** The gateway session set to sync into the engine, or undefined when passkeys are not configured. */
  gatewaySync(): Promise<LanPasskeyGatewayPayload | undefined>;
  /** While gating is on, sharing actions need a session `authorize` accepts; off changes nothing. */
  requireSession(token: string | undefined): Promise<void>;
  summary(): OrvletEngineLanPasskey | undefined;
}

export function createLanPasskeyGate(passkey: PasskeySharedAccess | undefined): LanPasskeyGate {
  let load: Promise<void> | null = null;
  const ensureLoaded = async (): Promise<void> => {
    if (!passkey) return;
    load ??= passkey.load();
    await load;
  };
  const requirePasskey = async (): Promise<PasskeySharedAccess> => {
    await ensureLoaded();
    if (!passkey) throw new Error("Passkey gating is not configured for this share.");
    return passkey;
  };
  return {
    ensureLoaded,
    gatewaySync: async () => {
      await ensureLoaded();
      return passkey ? passkey.gatewaySessions() : undefined;
    },
    async requireSession(token) {
      await ensureLoaded();
      if (!passkey) return;
      const result = passkey.authorize(token ?? null);
      if (!result.allowed) throw new Error(result.reason);
    },
    summary: () =>
      passkey
        ? {
            enabled: passkey.isEnabled(),
            credentials: passkey.listCredentials(),
            sessions: passkey.listSessions(),
          }
        : undefined,
    passkeyStatus: async () => {
      await ensureLoaded();
      return passkey
        ? {
            enabled: passkey.isEnabled(),
            credentials: passkey.listCredentials(),
            sessions: passkey.listSessions(),
            history: passkey.history(),
          }
        : null;
    },
    setPasskeyEnabled: async (enabled) => (await requirePasskey()).setEnabled(enabled),
    beginPasskeyRegistration: async (label) => (await requirePasskey()).beginRegistration(label),
    finishPasskeyRegistration: async (input) => (await requirePasskey()).finishRegistration(input),
    beginPasskeyAuthentication: async () => (await requirePasskey()).beginAuthentication(),
    finishPasskeyAuthentication: async (input) =>
      (await requirePasskey()).finishAuthentication(input),
    revokePasskeyCredential: async (credentialId) =>
      (await requirePasskey()).revokeCredential(credentialId),
    revokePasskeySession: async (sessionId) => (await requirePasskey()).revokeSession(sessionId),
    generatePasskeyRecoveryCode: async () => (await requirePasskey()).generateRecoveryCode(),
    redeemPasskeyRecoveryCode: async (code) => (await requirePasskey()).redeemRecoveryCode(code),
  };
}

/**
 * Keeps the Swift gateway's enforced session set in step with the sealed store: pushes the
 * payload when it changed since the engine last acknowledged one, and wraps passkey
 * mutations so each saved change is followed by its push. A push to a stopped engine
 * answers undefined and is not recorded; the next start carries the payload instead.
 */
export function createLanPasskeyGatewaySync(
  gate: LanPasskeyGate,
  pushPayload: (payload: LanPasskeyGatewayPayload) => Promise<unknown>,
  warn: (message: string) => void,
) {
  let lastSynced: string | null = null;
  const push = async (): Promise<void> => {
    const payload = await gate.gatewaySync();
    if (!payload || JSON.stringify(payload) === lastSynced) return;
    try {
      if ((await pushPayload(payload)) !== undefined) lastSynced = JSON.stringify(payload);
    } catch (error) {
      warn(`[orvlet-engine] passkey session sync to the sharing gateway failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    push,
    noteStarted: (payload: LanPasskeyGatewayPayload) => { lastSynced = JSON.stringify(payload); },
    wrap: <Args extends unknown[], T>(work: (...args: Args) => Promise<T>) =>
      async (...args: Args): Promise<T> => {
        const result = await work(...args);
        await push();
        return result;
      },
  };
}

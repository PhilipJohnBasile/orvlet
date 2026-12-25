// Passkey-gated shared access (specs/passkey-shared-access-row1515.md): a local WebAuthn
// relying party whose identity owner is this Mac's Orvlet profile. Off by default; all state is
// sealed with the OS-backed credential encryption into one 0600 file. Electron-free.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

export interface PasskeyEncryption {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

const b64url = (bytes: Buffer | Uint8Array): string => Buffer.from(bytes).toString("base64url");
const fromB64url = (text: string): Buffer => Buffer.from(text, "base64url");
const sha256 = (data: Buffer | string): Buffer => createHash("sha256").update(data).digest();

// Minimal definite-length CBOR decoder (maps with integer/text keys, byte/text strings, integers,
// arrays, booleans/null) — enough for attestation objects and COSE keys; anything else throws.
type CborValue = number | string | Buffer | boolean | null | CborValue[] | Map<number | string, CborValue>;

function decodeCbor(buffer: Buffer, offset = 0): { value: CborValue; next: number } {
  const initial = buffer[offset];
  if (initial === undefined) throw new Error("Truncated CBOR.");
  const major = initial >> 5;
  const info = initial & 0x1f;
  let cursor = offset + 1;
  const readArgument = (): number => {
    if (info < 24) return info;
    if (info === 24) return buffer.readUInt8(cursor++);
    if (info === 25) { const v = buffer.readUInt16BE(cursor); cursor += 2; return v; }
    if (info === 26) { const v = buffer.readUInt32BE(cursor); cursor += 4; return v; }
    if (info === 27) { const v = Number(buffer.readBigUInt64BE(cursor)); cursor += 8; return v; }
    throw new Error("Unsupported CBOR length.");
  };
  switch (major) {
    case 0: return { value: readArgument(), next: cursor };
    case 1: return { value: -1 - readArgument(), next: cursor };
    case 2: { const len = readArgument(); const v = Buffer.from(buffer.subarray(cursor, cursor + len)); if (v.length !== len) throw new Error("Truncated CBOR bytes."); return { value: v, next: cursor + len }; }
    case 3: { const len = readArgument(); const v = buffer.toString("utf8", cursor, cursor + len); return { value: v, next: cursor + len }; }
    case 4: { const len = readArgument(); const items: CborValue[] = []; for (let i = 0; i < len; i++) { const d = decodeCbor(buffer, cursor); items.push(d.value); cursor = d.next; } return { value: items, next: cursor }; }
    case 5: { const len = readArgument(); const map = new Map<number | string, CborValue>(); for (let i = 0; i < len; i++) { const k = decodeCbor(buffer, cursor); cursor = k.next; const v = decodeCbor(buffer, cursor); cursor = v.next; if (typeof k.value !== "number" && typeof k.value !== "string") throw new Error("Unsupported CBOR map key."); map.set(k.value, v.value); } return { value: map, next: cursor }; }
    case 7: {
      if (info === 20) return { value: false, next: cursor };
      if (info === 21) return { value: true, next: cursor };
      if (info === 22) return { value: null, next: cursor };
      throw new Error("Unsupported CBOR simple value.");
    }
    default: throw new Error("Unsupported CBOR major type.");
  }
}

const credentialSchema = z.object({
  id: z.string().min(1).max(1024),
  label: z.string().min(1).max(128),
  publicKeyX: z.string().min(1),
  publicKeyY: z.string().min(1),
  signCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
}).strict();
const sessionSchema = z.object({
  id: z.string().min(1).max(128),
  credentialId: z.string().max(1024).nullable(),
  tokenHash: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
  viaRecoveryCode: z.boolean(),
}).strict();
const historySchema = z.object({
  at: z.number().int().nonnegative(),
  kind: z.enum(["credential-enrolled", "credential-revoked", "sign-in", "session-revoked", "recovery-code-generated", "recovery-code-used", "gating-changed"]),
  detail: z.string().max(256),
}).strict();
const stateSchema = z.object({
  enabled: z.boolean(),
  credentials: z.array(credentialSchema).max(64),
  sessions: z.array(sessionSchema).max(256),
  recoveryCodeHash: z.string().nullable(),
  history: z.array(historySchema).max(512),
}).strict();
type PasskeyState = z.infer<typeof stateSchema>;
type StoredCredential = z.infer<typeof credentialSchema>;
type StoredSession = z.infer<typeof sessionSchema>;

const fileSchema = z.object({ version: z.literal(1), sealed: z.string().nullable() }).strict();

export interface PasskeyCredentialSummary { id: string; label: string; createdAt: number; revokedAt: number | null; signCount: number }
export interface PasskeySessionSummary { id: string; credentialId: string | null; createdAt: number; expiresAt: number; revokedAt: number | null; viaRecoveryCode: boolean }
export type PasskeyHistoryEntry = z.infer<typeof historySchema>;
export type PasskeyAuthorizeResult = { allowed: true; reason: "gating-off" | "session" } | { allowed: false; reason: string };

export interface PasskeyRegistrationOptions {
  challenge: string; rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  timeout: number; attestation: "none";
  excludeCredentials: Array<{ type: "public-key"; id: string }>;
}
export interface PasskeyAuthenticationOptions {
  challenge: string; rpId: string; timeout: number;
  allowCredentials: Array<{ type: "public-key"; id: string }>;
}

interface PendingChallenge { kind: "create" | "get"; challenge: string; label?: string; expiresAt: number }

const CHALLENGE_TTL_MS = 5 * 60_000;
const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60_000;
const ES256 = -7;

function parseClientData(encoded: string, expectedType: string, expectedChallenge: string, origins: readonly string[]): { raw: Buffer } {
  const raw = fromB64url(encoded);
  let parsed: { type?: unknown; challenge?: unknown; origin?: unknown };
  try { parsed = JSON.parse(raw.toString("utf8")) as typeof parsed; } catch { throw new Error("The passkey response is not valid."); }
  if (parsed.type !== expectedType) throw new Error("The passkey response type does not match.");
  if (parsed.challenge !== expectedChallenge) throw new Error("The passkey challenge does not match.");
  if (typeof parsed.origin !== "string" || !origins.includes(parsed.origin)) throw new Error("The passkey origin is not allowed.");
  return { raw };
}

function parseAuthenticatorData(data: Buffer, rpId: string, requireAttestedCredential: boolean) {
  if (data.length < 37) throw new Error("The authenticator data is too short.");
  const rpIdHash = data.subarray(0, 32);
  if (!timingSafeEqual(Buffer.from(rpIdHash), sha256(rpId))) throw new Error("The passkey was issued for a different site.");
  const flags = data[32]!;
  if ((flags & 0x01) === 0) throw new Error("User presence was not reported by the authenticator.");
  const signCount = data.readUInt32BE(33);
  let credentialId: Buffer | null = null;
  let coseKey: Map<number | string, CborValue> | null = null;
  if (requireAttestedCredential) {
    if ((flags & 0x40) === 0) throw new Error("The registration carries no credential data.");
    const credIdLength = data.readUInt16BE(53);
    const credIdStart = 55;
    credentialId = Buffer.from(data.subarray(credIdStart, credIdStart + credIdLength));
    if (credentialId.length !== credIdLength || credIdLength === 0) throw new Error("The credential id is invalid.");
    const decoded = decodeCbor(data, credIdStart + credIdLength);
    if (!(decoded.value instanceof Map)) throw new Error("The credential public key is invalid.");
    coseKey = decoded.value;
  }
  return { flags, signCount, credentialId, coseKey };
}

export interface PasskeySharedAccessOptions {
  filePath: string;
  encryption: PasskeyEncryption;
  rpId: string;
  rpName: string;
  origins: readonly string[];
  /** The local Orvlet profile that owns the credentials. */
  profileId: string;
  profileName?: string;
  now?: () => number;
  sessionTtlMs?: number;
}

export class PasskeySharedAccess {
  private state: PasskeyState = { enabled: false, credentials: [], sessions: [], recoveryCodeHash: null, history: [] };
  private pending: PendingChallenge | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;

  constructor(private readonly options: PasskeySharedAccessOptions) {
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  async load(): Promise<void> {
    let raw: string;
    try { raw = await readFile(this.options.filePath, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.loaded = true; return; }
      throw error;
    }
    const file = fileSchema.parse(JSON.parse(raw));
    if (file.sealed) this.state = stateSchema.parse(JSON.parse(await this.options.encryption.decrypt(file.sealed)));
    this.loaded = true;
  }

  isEnabled(): boolean { return this.state.enabled; }

  async setEnabled(enabled: boolean): Promise<void> {
    this.requireLoaded();
    if (enabled && !this.state.credentials.some((c) => c.revokedAt === null) && !this.state.recoveryCodeHash) {
      throw new Error("Enroll a passkey or generate a recovery code before turning passkey gating on.");
    }
    this.state.enabled = enabled;
    this.record("gating-changed", enabled ? "Passkey gating turned on." : "Passkey gating turned off.");
    await this.save();
  }

  beginRegistration(label: string): PasskeyRegistrationOptions {
    this.requireLoaded();
    const cleanLabel = label.trim().slice(0, 128);
    if (!cleanLabel) throw new Error("Name the passkey.");
    const challenge = b64url(randomBytes(32));
    this.pending = { kind: "create", challenge, label: cleanLabel, expiresAt: this.now() + CHALLENGE_TTL_MS };
    return {
      challenge,
      rp: { id: this.options.rpId, name: this.options.rpName },
      user: { id: b64url(sha256(this.options.profileId)), name: this.options.profileId, displayName: this.options.profileName ?? this.options.profileId },
      pubKeyCredParams: [{ type: "public-key", alg: ES256 }],
      timeout: CHALLENGE_TTL_MS,
      attestation: "none",
      excludeCredentials: this.state.credentials.filter((c) => c.revokedAt === null).map((c) => ({ type: "public-key" as const, id: c.id })),
    };
  }

  async finishRegistration(input: { credentialId: string; clientDataJSON: string; attestationObject: string }): Promise<PasskeyCredentialSummary> {
    const pending = this.takePending("create");
    parseClientData(input.clientDataJSON, "webauthn.create", pending.challenge, this.options.origins);
    const decoded = decodeCbor(fromB64url(input.attestationObject));
    if (!(decoded.value instanceof Map)) throw new Error("The attestation is not valid.");
    if (decoded.value.get("fmt") !== "none") throw new Error("Only passkeys without attestation statements are accepted.");
    const authDataRaw = decoded.value.get("authData");
    if (!Buffer.isBuffer(authDataRaw)) throw new Error("The attestation carries no authenticator data.");
    const authData = parseAuthenticatorData(authDataRaw, this.options.rpId, true);
    if (!authData.credentialId || b64url(authData.credentialId) !== input.credentialId) throw new Error("The credential id does not match the attestation.");
    const cose = authData.coseKey!;
    if (cose.get(1) !== 2 || cose.get(3) !== ES256 || cose.get(-1) !== 1) throw new Error("Only ES256 (P-256) passkeys are accepted.");
    const x = cose.get(-2); const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error("The credential public key is invalid.");
    if (this.state.credentials.some((c) => c.id === input.credentialId && c.revokedAt === null)) throw new Error("That passkey is already enrolled.");
    const credential: StoredCredential = {
      id: input.credentialId, label: pending.label ?? "Passkey",
      publicKeyX: b64url(x), publicKeyY: b64url(y),
      signCount: authData.signCount, createdAt: this.now(), revokedAt: null,
    };
    this.state.credentials.push(credential);
    this.record("credential-enrolled", `Enrolled passkey "${credential.label}".`);
    await this.save();
    return this.credentialSummary(credential);
  }

  beginAuthentication(): PasskeyAuthenticationOptions {
    this.requireLoaded();
    const challenge = b64url(randomBytes(32));
    this.pending = { kind: "get", challenge, expiresAt: this.now() + CHALLENGE_TTL_MS };
    return {
      challenge, rpId: this.options.rpId, timeout: CHALLENGE_TTL_MS,
      allowCredentials: this.state.credentials.filter((c) => c.revokedAt === null).map((c) => ({ type: "public-key" as const, id: c.id })),
    };
  }

  async finishAuthentication(input: { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }): Promise<{ sessionToken: string; session: PasskeySessionSummary }> {
    const pending = this.takePending("get");
    const credential = this.state.credentials.find((c) => c.id === input.credentialId && c.revokedAt === null);
    if (!credential) throw new Error("That passkey is not enrolled.");
    const { raw: clientData } = parseClientData(input.clientDataJSON, "webauthn.get", pending.challenge, this.options.origins);
    const authDataRaw = fromB64url(input.authenticatorData);
    const authData = parseAuthenticatorData(authDataRaw, this.options.rpId, false);
    if ((authData.signCount > 0 || credential.signCount > 0) && authData.signCount <= credential.signCount) {
      throw new Error("That passkey assertion was replayed or cloned (signature counter did not increase).");
    }
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: credential.publicKeyX, y: credential.publicKeyY }, format: "jwk" });
    const signed = Buffer.concat([authDataRaw, sha256(clientData)]);
    const valid = cryptoVerify("sha256", signed, { key: publicKey, dsaEncoding: "der" }, fromB64url(input.signature));
    if (!valid) throw new Error("The passkey signature is not valid.");
    credential.signCount = authData.signCount;
    const minted = this.mintSession(credential.id, false);
    this.record("sign-in", `Signed in with passkey "${credential.label}".`);
    await this.save();
    return minted;
  }

  authorize(sessionToken: string | null | undefined): PasskeyAuthorizeResult {
    if (!this.state.enabled) return { allowed: true, reason: "gating-off" };
    if (!sessionToken) return { allowed: false, reason: "A passkey session is required." };
    const session = this.state.sessions.find((s) => s.tokenHash === b64url(sha256(sessionToken)));
    if (!session || session.revokedAt !== null) return { allowed: false, reason: "That session is not valid." };
    if (session.expiresAt <= this.now()) return { allowed: false, reason: "That session has expired." };
    if (session.credentialId && !this.state.credentials.some((c) => c.id === session.credentialId && c.revokedAt === null)) {
      return { allowed: false, reason: "The passkey for that session was revoked." };
    }
    return { allowed: true, reason: "session" };
  }

  /**
   * The session set the Swift LAN gateway enforces per HTTP request: the gating flag and, for
   * every live session, only its token hash and expiry (raw tokens never leave this store).
   */
  gatewaySessions(): { required: boolean; sessions: Array<{ tokenHash: string; expiresAt: number }> } {
    const at = this.now();
    return {
      required: this.state.enabled,
      sessions: this.state.sessions
        .filter(
          (s) =>
            s.revokedAt === null &&
            s.expiresAt > at &&
            (s.credentialId === null || this.state.credentials.some((c) => c.id === s.credentialId && c.revokedAt === null)),
        )
        .map((s) => ({ tokenHash: s.tokenHash, expiresAt: s.expiresAt })),
    };
  }

  listCredentials(): PasskeyCredentialSummary[] { return this.state.credentials.map((c) => this.credentialSummary(c)); }
  listSessions(): PasskeySessionSummary[] { return this.state.sessions.map((s) => this.sessionSummary(s)); }
  history(): PasskeyHistoryEntry[] { return [...this.state.history]; }

  async revokeCredential(credentialId: string): Promise<void> {
    const credential = this.state.credentials.find((c) => c.id === credentialId && c.revokedAt === null);
    if (!credential) throw new Error("That passkey is not enrolled.");
    const at = this.now();
    credential.revokedAt = at;
    for (const session of this.state.sessions) if (session.credentialId === credentialId && session.revokedAt === null) session.revokedAt = at;
    this.record("credential-revoked", `Revoked passkey "${credential.label}".`);
    await this.save();
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.state.sessions.find((s) => s.id === sessionId && s.revokedAt === null);
    if (!session) throw new Error("That session is not active.");
    session.revokedAt = this.now();
    this.record("session-revoked", "Revoked a passkey session.");
    await this.save();
  }

  async generateRecoveryCode(): Promise<string> {
    this.requireLoaded();
    const code = `orvlet-recovery-${b64url(randomBytes(18))}`;
    this.state.recoveryCodeHash = b64url(sha256(code));
    this.record("recovery-code-generated", "Generated a one-time local recovery code.");
    await this.save();
    return code;
  }

  async redeemRecoveryCode(code: string): Promise<{ sessionToken: string; session: PasskeySessionSummary }> {
    if (!this.state.recoveryCodeHash || this.state.recoveryCodeHash !== b64url(sha256(code.trim()))) {
      throw new Error("That recovery code is not valid or was already used.");
    }
    this.state.recoveryCodeHash = null;
    const minted = this.mintSession(null, true);
    this.record("recovery-code-used", "Signed in with the one-time local recovery code.");
    await this.save();
    return minted;
  }

  private mintSession(credentialId: string | null, viaRecoveryCode: boolean) {
    const sessionToken = `orvlet-passkey-session-${b64url(randomBytes(32))}`;
    const at = this.now();
    const session: StoredSession = {
      id: b64url(randomBytes(12)), credentialId, tokenHash: b64url(sha256(sessionToken)),
      createdAt: at, expiresAt: at + this.sessionTtlMs, revokedAt: null, viaRecoveryCode,
    };
    this.state.sessions = [...this.state.sessions.filter((s) => s.expiresAt > at), session].slice(-256);
    return { sessionToken, session: this.sessionSummary(session) };
  }

  private takePending(kind: PendingChallenge["kind"]): PendingChallenge {
    this.requireLoaded();
    const pending = this.pending;
    this.pending = null;
    if (!pending || pending.kind !== kind || pending.expiresAt <= this.now()) throw new Error("The passkey challenge has expired. Start again.");
    return pending;
  }

  private credentialSummary(c: StoredCredential): PasskeyCredentialSummary {
    return { id: c.id, label: c.label, createdAt: c.createdAt, revokedAt: c.revokedAt, signCount: c.signCount };
  }
  private sessionSummary(s: StoredSession): PasskeySessionSummary {
    return { id: s.id, credentialId: s.credentialId, createdAt: s.createdAt, expiresAt: s.expiresAt, revokedAt: s.revokedAt, viaRecoveryCode: s.viaRecoveryCode };
  }
  private record(kind: PasskeyHistoryEntry["kind"], detail: string): void {
    this.state.history = [...this.state.history, { at: this.now(), kind, detail }].slice(-512);
  }
  private requireLoaded(): void { if (!this.loaded) throw new Error("The passkey store has not been loaded."); }

  private save(): Promise<void> {
    const run = async () => {
      const sealed = await this.options.encryption.encrypt(JSON.stringify(stateSchema.parse(this.state)));
      await mkdir(dirname(this.options.filePath), { recursive: true });
      const temporary = `${this.options.filePath}.${process.pid}.${this.now()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify({ version: 1, sealed }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.options.filePath);
      } catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}

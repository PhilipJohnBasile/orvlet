// Optional TOTP second factor for the local app lock (specs/app-lock-totp.md, row 3238). The service owns
// the sealed secret, single-use backup codes, replay protection and a lockout after repeated failures.
// Electron-free; Main supplies sealing, the clock and the prompt. No account, server or network is involved.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  generateBackupCodes,
  generateTotpSecret,
  groupBase32,
  matchBackupCode,
  matchTotpStep,
  normalizeBackupCode,
  totpUri,
  TOTP_LOCKOUT_MS,
  TOTP_MAX_FAILURES_BEFORE_LOCKOUT,
} from "@orvlet/shared/app-lock-totp";

export const APP_LOCK_TOTP_FILE_NAME = "app-lock-totp.json";

const stateSchema = z
  .object({
    secret: z.string().regex(/^[A-Z2-7]{16,64}$/u),
    /** The newest time step already accepted: a code is never accepted twice. */
    lastStep: z.number().int().nonnegative(),
    backupHashes: z.array(z.string().max(200)).max(20),
    failures: z.number().int().nonnegative().max(1000),
    lockedUntil: z.number().int().nonnegative(),
  })
  .strict();
type State = z.infer<typeof stateSchema>;
const fileSchema = z.object({ version: z.literal(1), sealed: z.string().min(1) }).strict();

export interface AppLockTotpDeps {
  filePath: string;
  encryption: { encrypt(plaintext: string): Promise<string>; decrypt(ciphertext: string): Promise<string> };
  now(): number;
  random?(bytes: number): Buffer;
}

export interface AppLockTotpStatus {
  enrolled: boolean;
  /** An enrollment was started and waits for its first code. */
  pending: boolean;
  backupCodesRemaining: number;
  /** Epoch ms until which codes are refused after repeated failures; 0 when not locked out. */
  lockedUntil: number;
}

export type AppLockVerifyResult =
  | { ok: true; method: "totp" | "backup"; backupCodesRemaining: number }
  | { ok: false; reason: "wrong" | "lockedOut" | "notEnrolled"; message: string; lockedUntil?: number };

export interface AppLockTotp {
  status(): Promise<AppLockTotpStatus>;
  beginEnrollment(): Promise<{ secret: string; groupedSecret: string; uri: string }>;
  confirmEnrollment(code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }>;
  /** A current code or an unused backup code. A backup code is spent by this call. */
  verify(code: string): Promise<AppLockVerifyResult>;
  disable(code: string): Promise<{ ok: true } | { ok: false; message: string }>;
  regenerateBackupCodes(code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }>;
}

export function createAppLockTotp(deps: AppLockTotpDeps): AppLockTotp {
  let loaded: { state: State | null } | null = null;
  let pendingSecret: string | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  /** One operation at a time: a spend of a code or backup code is never interleaved with another. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.catch(() => undefined);
    return next;
  };
  const load = async (): Promise<State | null> => {
    if (loaded) return loaded.state;
    let raw: string;
    try {
      raw = await readFile(deps.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        loaded = { state: null };
        return null;
      }
      throw new Error("The second factor file could not be read.");
    }
    try {
      const envelope = fileSchema.parse(JSON.parse(raw));
      const state = stateSchema.parse(JSON.parse(await deps.encryption.decrypt(envelope.sealed)));
      loaded = { state };
      return state;
    } catch {
      // Never overwritten and never treated as "no second factor": fail closed.
      throw new Error("The second factor file could not be opened with this Mac's keychain.");
    }
  };
  const save = async (state: State | null): Promise<void> => {
    if (state === null) {
      await rm(deps.filePath, { force: true });
      loaded = { state: null };
      return;
    }
    const sealed = await deps.encryption.encrypt(JSON.stringify(stateSchema.parse(state)));
    await mkdir(dirname(deps.filePath), { recursive: true });
    const temporary = `${deps.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, sealed })}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, deps.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    loaded = { state };
  };
  const statusOf = (state: State | null): AppLockTotpStatus => ({
    enrolled: state !== null,
    pending: pendingSecret !== null,
    backupCodesRemaining: state?.backupHashes.length ?? 0,
    lockedUntil: state && state.lockedUntil > deps.now() ? state.lockedUntil : 0,
  });

  /** Checks a code against `state` and returns the next state. Does not save. */
  const check = (state: State, code: string): { result: AppLockVerifyResult; next: State } => {
    const now = deps.now();
    if (state.lockedUntil > now) {
      return {
        result: { ok: false, reason: "lockedOut", message: "Too many wrong codes. Wait a moment and try again.", lockedUntil: state.lockedUntil },
        next: state,
      };
    }
    const trimmed = code.trim();
    if (/^[\d\s]{6,8}$/u.test(trimmed)) {
      const step = matchTotpStep(state.secret, trimmed, now);
      if (step !== null && step > state.lastStep) {
        return { result: { ok: true, method: "totp", backupCodesRemaining: state.backupHashes.length }, next: { ...state, lastStep: step, failures: 0, lockedUntil: 0 } };
      }
    } else if (normalizeBackupCode(trimmed).length === 10) {
      const index = matchBackupCode(state.backupHashes, trimmed);
      if (index >= 0) {
        const backupHashes = state.backupHashes.filter((_, at) => at !== index);
        return { result: { ok: true, method: "backup", backupCodesRemaining: backupHashes.length }, next: { ...state, backupHashes, failures: 0, lockedUntil: 0 } };
      }
    }
    const failures = state.failures + 1;
    const lock = failures >= TOTP_MAX_FAILURES_BEFORE_LOCKOUT;
    const next = { ...state, failures: lock ? 0 : failures, lockedUntil: lock ? now + TOTP_LOCKOUT_MS : 0 };
    return {
      result: { ok: false, reason: lock ? "lockedOut" : "wrong", message: lock ? "Too many wrong codes. Wait a moment and try again." : "That code is not valid.", ...(lock ? { lockedUntil: next.lockedUntil } : {}) },
      next,
    };
  };

  return {
    status: () => serial(async () => statusOf(await load())),
    beginEnrollment: () =>
      serial(async () => {
        if (await load()) throw new Error("A second factor is already set up. Turn it off first.");
        pendingSecret = generateTotpSecret(deps.random);
        return { secret: pendingSecret, groupedSecret: groupBase32(pendingSecret), uri: totpUri(pendingSecret) };
      }),
    confirmEnrollment: (code) =>
      serial(async () => {
        if (!pendingSecret) return { ok: false as const, message: "Start setting up the second factor first." };
        const step = matchTotpStep(pendingSecret, code, deps.now());
        if (step === null) return { ok: false as const, message: "That code is not valid. Check the authenticator app and try again." };
        const codes = generateBackupCodes(deps.random);
        await save({ secret: pendingSecret, lastStep: step, backupHashes: codes.hashes, failures: 0, lockedUntil: 0 });
        pendingSecret = null;
        return { ok: true as const, backupCodes: codes.codes };
      }),
    verify: (code) =>
      serial(async () => {
        const state = await load();
        if (!state) return { ok: false as const, reason: "notEnrolled" as const, message: "No second factor is set up." };
        const { result, next } = check(state, code);
        if (next !== state) await save(next);
        return result;
      }),
    disable: (code) =>
      serial(async () => {
        const state = await load();
        if (!state) return { ok: true as const };
        const { result, next } = check(state, code);
        if (!result.ok) {
          if (next !== state) await save(next);
          return { ok: false as const, message: result.message };
        }
        await save(null);
        return { ok: true as const };
      }),
    regenerateBackupCodes: (code) =>
      serial(async () => {
        const state = await load();
        if (!state) return { ok: false as const, message: "No second factor is set up." };
        const { result, next } = check(state, code);
        if (!result.ok) {
          if (next !== state) await save(next);
          return { ok: false as const, message: result.message };
        }
        const codes = generateBackupCodes(deps.random);
        await save({ ...next, backupHashes: codes.hashes });
        return { ok: true as const, backupCodes: codes.codes };
      }),
  };
}

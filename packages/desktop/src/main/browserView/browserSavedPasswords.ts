/**
 * Saved passwords for the built-in browser's credential fill
 * (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"): where a saved password comes
 * from, and the user's per-origin grants that allow Orvlet to use one. Main is the only owner; a
 * password value exists only inside `fillFromSaved` on its way to the controller's fill and is never
 * stored, logged, returned to a renderer or sent to the Host. Electron-free.
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import type { BrowserPasswordGrant, BrowserPasswordsSourceInfo, BrowserSavedAccounts } from "@orvlet/shared";

const HELPER_TIMEOUT_MS = 60_000;
const MAX_HELPER_OUTPUT_BYTES = 64 * 1024;
export const MAX_BROWSER_PASSWORD_GRANTS = 200;
export const BROWSER_PASSWORDS_TEST_STORE_ENV = "ORVLET_BROWSER_PASSWORDS_TEST_STORE";

/** An exact HTTPS origin split into what a Keychain internet-password item is keyed by. */
export interface PasswordTarget {
  origin: string;
  server: string;
  port: number;
}

export function passwordTargetOf(origin: string): PasswordTarget | undefined {
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return undefined;
    return { origin, server: url.hostname.replace(/^\[|\]$/gu, ""), port: url.port ? Number(url.port) : 443 };
  } catch {
    return undefined;
  }
}

export type SavedPasswordResult = { ok: true; value: string } | { ok: false; reason: "not_found" | "denied" | "unavailable" };

export interface SavedPasswordSource {
  readonly info: BrowserPasswordsSourceInfo;
  /** Account names saved for exactly this origin. Never a password, never a prompt. */
  accounts(target: PasswordTarget): Promise<string[]>;
  /** The password of one account; the OS may ask the user first. Main-only. */
  password(target: PasswordTarget, account: string): Promise<SavedPasswordResult>;
}

const helperAnswerSchema = z.union([
  z.object({ ok: z.literal(true), accounts: z.array(z.string().min(1).max(256)).max(20) }).strict(),
  z.object({ ok: z.literal(true), password: z.string().min(1).max(4096) }).strict(),
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), error: z.enum(["invalid", "not_found", "denied", "unavailable"]) }).strict(),
]);
type HelperAnswer = z.infer<typeof helperAnswerSchema>;

/** Runs the Keychain helper once; its output is parsed but never logged (it may hold a password). */
function runHelper(executablePath: string, request: Record<string, unknown>, timeoutMs = HELPER_TIMEOUT_MS): Promise<HelperAnswer> {
  return new Promise((resolve) => {
    const child = spawn(executablePath, [], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" } });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (answer: HelperAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      resolve(answer);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, error: "unavailable" });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", () => finish({ ok: false, error: "unavailable" }));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_HELPER_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish({ ok: false, error: "unavailable" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", () => {
      const line = Buffer.concat(chunks).toString("utf8").split("\n")[0] ?? "";
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null;
      }
      const answer = helperAnswerSchema.safeParse(parsed);
      finish(answer.success ? answer.data : { ok: false, error: "unavailable" });
    });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

/** Login-keychain internet passwords through the signed native helper (macOS). */
export function createKeychainPasswordSource(options: { executablePath: string; timeoutMs?: number }): SavedPasswordSource {
  return {
    info: { kind: "keychain", label: "macOS Keychain (login keychain internet passwords)" },
    async accounts(target) {
      const answer = await runHelper(options.executablePath, { op: "accounts", server: target.server, port: target.port }, options.timeoutMs);
      return answer.ok && "accounts" in answer ? answer.accounts : [];
    },
    async password(target, account) {
      const answer = await runHelper(options.executablePath, { op: "password", server: target.server, port: target.port, account }, options.timeoutMs);
      if (answer.ok && "password" in answer) return { ok: true, value: answer.password };
      if (!answer.ok && (answer.error === "not_found" || answer.error === "denied")) return { ok: false, reason: answer.error };
      return { ok: false, reason: "unavailable" };
    },
  };
}

const testStoreSchema = z.record(z.string(), z.array(z.object({ account: z.string().min(1).max(256), password: z.string().min(1).max(4096) }).strict()).max(20));

/**
 * A JSON file of synthetic credentials (`{ "<https origin>": [{ account, password }] }`), honored only
 * by an unpackaged build, so acceptance runs never touch the user's Keychain. Read fresh on every
 * call, so a removed entry is gone at the next use.
 */
export function createTestPasswordSource(filePath: string): SavedPasswordSource {
  const read = async () => {
    try {
      const parsed = testStoreSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  };
  return {
    info: { kind: "test-store", label: "Test credential store (unpackaged build)" },
    async accounts(target) {
      return ((await read())[target.origin] ?? []).map((entry) => entry.account);
    },
    async password(target, account) {
      const entry = ((await read())[target.origin] ?? []).find((candidate) => candidate.account === account);
      return entry ? { ok: true, value: entry.password } : { ok: false, reason: "not_found" };
    },
  };
}

/** The test store in an unpackaged build, else the Keychain helper when it is built, else none. */
export async function resolveSavedPasswordSource(input: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  helperPath: string;
}): Promise<SavedPasswordSource | null> {
  const testStore = input.env[BROWSER_PASSWORDS_TEST_STORE_ENV]?.trim();
  if (!input.isPackaged && testStore && isAbsolute(testStore)) return createTestPasswordSource(testStore);
  if (input.platform !== "darwin") return null;
  try {
    await access(input.helperPath, constants.X_OK);
    return createKeychainPasswordSource({ executablePath: input.helperPath });
  } catch {
    return null;
  }
}

const grantSchema = z
  .object({
    origin: z.string().min(1).max(2048),
    account: z.string().min(1).max(256),
    grantedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
const grantsFileSchema = z.object({ version: z.literal(1), grants: z.array(grantSchema).max(MAX_BROWSER_PASSWORD_GRANTS) }).strict();

/**
 * The user's per-origin grants (`{userData}/browser-password-grants.json`, no secrets): which saved
 * account Orvlet may use on which exact HTTPS origin. Every check reads the current list, so a
 * revoke in Settings applies to the next use at once. Writes are serialized.
 */
export class BrowserPasswordGrants {
  private grants: BrowserPasswordGrant[] | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(): Promise<BrowserPasswordGrant[]> {
    if (this.grants) return this.grants;
    try {
      const parsed = grantsFileSchema.safeParse(JSON.parse(await readFile(this.filePath, "utf8")));
      this.grants = parsed.success ? parsed.data.grants : [];
    } catch {
      this.grants = [];
    }
    return this.grants;
  }

  private update(change: (grants: BrowserPasswordGrant[]) => BrowserPasswordGrant[]): Promise<BrowserPasswordGrant[]> {
    const run = this.chain.then(async () => {
      const next = change([...(await this.load())]).slice(-MAX_BROWSER_PASSWORD_GRANTS);
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, grants: next }), { mode: 0o600 });
      await rename(temporary, this.filePath);
      this.grants = next;
      return next;
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async list(): Promise<BrowserPasswordGrant[]> {
    await this.chain;
    return [...(await this.load())];
  }

  async has(origin: string, account: string): Promise<boolean> {
    return (await this.list()).some((grant) => grant.origin === origin && grant.account === account);
  }

  async grant(origin: string, account: string): Promise<void> {
    await this.update((grants) => [
      ...grants.filter((grant) => !(grant.origin === origin && grant.account === account)),
      { origin, account, grantedAt: this.now() },
    ]);
  }

  async touch(origin: string, account: string): Promise<void> {
    await this.update((grants) =>
      grants.map((grant) => (grant.origin === origin && grant.account === account ? { ...grant, lastUsedAt: this.now() } : grant)),
    );
  }

  /** Removes one account's grant, every grant of an origin (no account), or all (no origin). */
  async revoke(origin?: string, account?: string): Promise<BrowserPasswordGrant[]> {
    return await this.update((grants) =>
      origin === undefined
        ? []
        : grants.filter((grant) => !(grant.origin === origin && (account === undefined || grant.account === account))),
    );
  }
}

export type SavedFillOutcome = { filled: boolean; needsGrant?: boolean; reason?: "not_found" | "denied" | "unavailable" | "page_changed" };

/**
 * Lists the saved accounts of a pending request and fills one of them. The grant is checked and the
 * saved item is read again on every use; the fill itself goes through the controller's own submit
 * (origin, document, owner, expiry, agent-script and pause checks unchanged).
 */
export function createSavedPasswordFill(deps: {
  source: SavedPasswordSource | null;
  grants: BrowserPasswordGrants;
  pendingOrigin(windowId: number, requestId: string): string | undefined;
  submit(windowId: number, payload: { requestId: string; value: string }): Promise<{ filled: boolean }>;
}) {
  return {
    sourceInfo(): BrowserPasswordsSourceInfo | null {
      return deps.source?.info ?? null;
    },
    async accountsFor(windowId: number, requestId: string): Promise<BrowserSavedAccounts> {
      const origin = deps.pendingOrigin(windowId, requestId);
      const target = origin ? passwordTargetOf(origin) : undefined;
      if (!deps.source || !target) return { available: false, accounts: [] };
      const [accounts, grants] = await Promise.all([deps.source.accounts(target).catch(() => []), deps.grants.list()]);
      return {
        available: true,
        source: deps.source.info,
        accounts: accounts.map((account) => ({
          account,
          allowed: grants.some((grant) => grant.origin === target.origin && grant.account === account),
        })),
      };
    },
    async fillFromSaved(windowId: number, request: { requestId: string; account: string; allowSite: boolean }): Promise<SavedFillOutcome> {
      const origin = deps.pendingOrigin(windowId, request.requestId);
      const target = origin ? passwordTargetOf(origin) : undefined;
      if (!deps.source || !target) return { filled: false, reason: "page_changed" };
      if (!(await deps.grants.has(target.origin, request.account))) {
        if (!request.allowSite) return { filled: false, needsGrant: true };
        await deps.grants.grant(target.origin, request.account);
      }
      // Revalidated on use: the account must still be saved for exactly this origin.
      const accounts = await deps.source.accounts(target).catch(() => [] as string[]);
      if (!accounts.includes(request.account)) {
        await deps.grants.revoke(target.origin, request.account);
        return { filled: false, reason: "not_found" };
      }
      const secret = await deps.source.password(target, request.account).catch((): SavedPasswordResult => ({ ok: false, reason: "unavailable" }));
      if (!secret.ok) return { filled: false, reason: secret.reason };
      // The page or the grant may have changed while the OS asked; check both before the value moves.
      if (deps.pendingOrigin(windowId, request.requestId) !== target.origin || !(await deps.grants.has(target.origin, request.account))) {
        return { filled: false, reason: "page_changed" };
      }
      const result = await deps.submit(windowId, { requestId: request.requestId, value: secret.value });
      if (result.filled) await deps.grants.touch(target.origin, request.account).catch(() => undefined);
      return { filled: result.filled };
    },
  };
}

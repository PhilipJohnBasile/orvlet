/**
 * Password managers as sources of a saved password for the built-in browser's credential fill
 * (specs/browser-password-manager-signin.md, row 2596). A manager answers account names for one exact HTTPS
 * origin and reveals one password only through its own approval (1Password asks in its app). Main is the
 * only caller; the value goes straight into the credential fill's submit and is never stored, logged,
 * returned to a renderer, sent to the Host or shown to the model. Electron-free.
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import type { BrowserPasswordManagerState, BrowserPasswordsSourceInfo } from "@orvlet/shared";
import type { PasswordTarget, SavedPasswordResult, SavedPasswordSource } from "./browserSavedPasswords.js";

export const PASSWORD_MANAGER_IDS = ["1password"] as const;
export type PasswordManagerId = (typeof PASSWORD_MANAGER_IDS)[number];
export const ONE_PASSWORD_LABEL = "1Password";
export const PASSWORD_MANAGER_TEST_CLI_ENV = "ORVLET_BROWSER_PASSWORD_MANAGER_OP";
/** Long enough for a person to approve in the manager's own prompt. */
const APPROVAL_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const OP_CANDIDATES = ["/opt/homebrew/bin/op", "/usr/local/bin/op", "/usr/bin/op"];
/** Accounts shown for one origin, and the suffix that tells the composite source which manager owns one. */
const MAX_ACCOUNTS = 20;
const ACCOUNT_SUFFIX = ` · ${ONE_PASSWORD_LABEL}`;

interface RunResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

/** Runs the manager's CLI once with a minimal environment; output is returned, never logged. */
function runCli(executable: string, args: string[], timeoutMs: number, home: string): Promise<RunResult> {
  return new Promise((resolve) => {
    // No OP_* variable is forwarded: a service-account token in the user's environment would skip the manager's approval.
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", HOME: home } });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: "", timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", () => finish({ code: null, stdout: "", timedOut: false }));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish({ code: null, stdout: "", timedOut: false });
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => finish({ code, stdout: Buffer.concat(chunks).toString("utf8"), timedOut: false }));
  });
}

const listSchema = z.array(
  z
    .object({
      id: z.string().min(1).max(128),
      additional_information: z.string().max(256).optional(),
      urls: z.array(z.object({ href: z.string().max(2048) }).passthrough()).max(50).optional(),
    })
    .passthrough(),
);

function sameOrigin(href: string, origin: string): boolean {
  try {
    return new URL(href).origin === origin;
  } catch {
    return false;
  }
}

/** The 1Password CLI (`op`). Listing needs the unlocked vault; revealing a password asks in the 1Password app. */
export function createOnePasswordSource(options: { executable: string; home: string; approvalTimeoutMs?: number; listTimeoutMs?: number }): SavedPasswordSource {
  const entries = async (target: PasswordTarget): Promise<Array<{ id: string; username: string }> | "denied" | "unavailable"> => {
    const listed = await runCli(options.executable, ["item", "list", "--categories", "Login", "--format", "json"], options.listTimeoutMs ?? LIST_TIMEOUT_MS, options.home);
    if (listed.timedOut) return "unavailable";
    if (listed.code !== 0) return listed.code === null ? "unavailable" : "denied";
    let parsed: z.infer<typeof listSchema>;
    try {
      parsed = listSchema.parse(JSON.parse(listed.stdout));
    } catch {
      return "unavailable";
    }
    const found: Array<{ id: string; username: string }> = [];
    for (const item of parsed) {
      const username = item.additional_information?.trim();
      // Exact origin only: a login for another site, or another scheme or port, is never offered.
      if (username && (item.urls ?? []).some((url) => sameOrigin(url.href, target.origin))) found.push({ id: item.id, username });
      if (found.length >= MAX_ACCOUNTS) break;
    }
    return found;
  };
  return {
    info: { kind: "password-manager", label: ONE_PASSWORD_LABEL },
    async accounts(target) {
      const found = await entries(target);
      return typeof found === "string" ? [] : found.map((entry) => entry.username);
    },
    async password(target, account): Promise<SavedPasswordResult> {
      const found = await entries(target);
      if (typeof found === "string") return { ok: false, reason: found };
      const entry = found.find((candidate) => candidate.username === account);
      if (!entry) return { ok: false, reason: "not_found" };
      const revealed = await runCli(options.executable, ["item", "get", entry.id, "--fields", "label=password", "--reveal"], options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS, options.home);
      if (revealed.timedOut) return { ok: false, reason: "unavailable" };
      if (revealed.code === null) return { ok: false, reason: "unavailable" };
      // A non-zero exit is the manager refusing: the user declined its prompt, or the vault is locked.
      if (revealed.code !== 0) return { ok: false, reason: "denied" };
      const value = revealed.stdout.replace(/\r?\n$/u, "");
      return value.length > 0 && value.length <= 4096 ? { ok: true, value } : { ok: false, reason: "not_found" };
    },
  };
}

const enabledSchema = z.object({ version: z.literal(1), enabled: z.array(z.enum(PASSWORD_MANAGER_IDS)).max(8) }).strict();

/** Which managers the user turned on: `{userData}/browser-password-managers.json`, no secret, off by default. */
export class PasswordManagerChoice {
  private enabled: PasswordManagerId[] | null = null;
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly filePath: string) {}

  private async load(): Promise<PasswordManagerId[]> {
    if (this.enabled) return this.enabled;
    try {
      const parsed = enabledSchema.safeParse(JSON.parse(await readFile(this.filePath, "utf8")));
      this.enabled = parsed.success ? parsed.data.enabled : [];
    } catch {
      this.enabled = [];
    }
    return this.enabled;
  }

  async isEnabled(id: PasswordManagerId): Promise<boolean> {
    await this.chain;
    return (await this.load()).includes(id);
  }

  set(id: PasswordManagerId, enabled: boolean): Promise<void> {
    const run = this.chain.then(async () => {
      const current = (await this.load()).filter((candidate) => candidate !== id);
      const next = enabled ? [...current, id] : current;
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, enabled: next }), { mode: 0o600 });
      await rename(temporary, this.filePath);
      this.enabled = next;
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}

/** The `op` executable: an absolute test override in an unpackaged build, else a known install location. */
export async function findOnePasswordCli(input: { isPackaged: boolean; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): Promise<string | null> {
  const override = input.env[PASSWORD_MANAGER_TEST_CLI_ENV]?.trim();
  const candidates = !input.isPackaged && override && isAbsolute(override) ? [override] : input.platform === "darwin" ? OP_CANDIDATES : [];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next
    }
  }
  return null;
}

export interface PasswordManagerRegistry {
  states(): Promise<BrowserPasswordManagerState[]>;
  setEnabled(id: string, enabled: boolean): Promise<boolean>;
  /** The base source plus every enabled manager, resolved at each call so Settings applies at once. */
  compose(base: SavedPasswordSource | null): SavedPasswordSource | null;
}

export function createPasswordManagerRegistry(options: { choice: PasswordManagerChoice; findOnePassword(): Promise<string | null>; home: string }): PasswordManagerRegistry {
  const onePassword = async (): Promise<SavedPasswordSource | null> => {
    if (!(await options.choice.isEnabled("1password"))) return null;
    const executable = await options.findOnePassword();
    return executable ? createOnePasswordSource({ executable, home: options.home }) : null;
  };
  return {
    async states() {
      return [{ id: "1password", label: ONE_PASSWORD_LABEL, available: (await options.findOnePassword()) !== null, enabled: await options.choice.isEnabled("1password") }];
    },
    async setEnabled(id, enabled) {
      if (!(PASSWORD_MANAGER_IDS as readonly string[]).includes(id)) return false;
      await options.choice.set(id as PasswordManagerId, enabled);
      return true;
    },
    compose(base) {
      return {
        get info(): BrowserPasswordsSourceInfo {
          return base?.info ?? { kind: "password-manager", label: ONE_PASSWORD_LABEL };
        },
        async accounts(target) {
          const [own, manager] = await Promise.all([base ? base.accounts(target).catch(() => []) : Promise.resolve([]), (async () => (await onePassword())?.accounts(target).catch(() => []) ?? [])()]);
          return [...own, ...manager.map((account) => `${account}${ACCOUNT_SUFFIX}`)].slice(0, MAX_ACCOUNTS * 2);
        },
        async password(target, account) {
          if (account.endsWith(ACCOUNT_SUFFIX)) {
            const source = await onePassword();
            if (!source) return { ok: false, reason: "unavailable" };
            return await source.password(target, account.slice(0, -ACCOUNT_SUFFIX.length));
          }
          return base ? await base.password(target, account) : { ok: false, reason: "not_found" };
        },
      };
    },
  };
}

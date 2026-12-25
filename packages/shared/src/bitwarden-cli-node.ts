// The Bitwarden CLI boundary (row 3241; specs/bitwarden-vault-row3241.md). One bounded process per
// request, arguments as an array (never a shell), the session only in the child environment, and
// only a validated field returned. Nothing here logs stdout, stderr, the session or the item.
import { execFile } from "node:child_process";
import { z } from "zod";
import {
  BITWARDEN_MAX_OUTPUT_BYTES,
  BITWARDEN_MAX_VALUE_CHARS,
  BITWARDEN_READ_TIMEOUT_MS,
  BITWARDEN_STATUS_TIMEOUT_MS,
  isBitwardenFieldSelector,
  isBitwardenItemName,
  isBitwardenSession,
  type BitwardenFieldSelector,
} from "./bitwarden-vault.js";

export type BitwardenRunOutcome =
  | { kind: "exit"; code: number; stdout: string; stderr: string }
  | { kind: "unavailable" }
  | { kind: "aborted" }
  | { kind: "overflow" };

export type RunBitwarden = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) => Promise<BitwardenRunOutcome>;

/** Runs the user's own `bw`; missing executables, signals and output bounds are outcomes, not throws. */
export function runBitwardenCli(bwPath = "bw", maxOutputBytes = BITWARDEN_MAX_OUTPUT_BYTES): RunBitwarden {
  return (args, env, signal) =>
    new Promise((resolve) => {
      execFile(
        bwPath,
        [...args],
        { env, signal, killSignal: "SIGKILL", maxBuffer: maxOutputBytes, windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : "";
          const err = typeof stderr === "string" ? stderr : "";
          if (!error) {
            resolve({ kind: "exit", code: 0, stdout: out, stderr: err });
            return;
          }
          const code = (error as { code?: unknown }).code;
          if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            resolve({ kind: "overflow" });
            return;
          }
          if (signal.aborted || (error as { killed?: boolean }).killed === true || code === "ABORT_ERR") {
            resolve({ kind: "aborted" });
            return;
          }
          if (typeof code === "number") {
            resolve({ kind: "exit", code, stdout: out, stderr: err });
            return;
          }
          // ENOENT, EACCES and other spawn failures: no usable process ran.
          resolve({ kind: "unavailable" });
        },
      );
    });
}

const statusSchema = z.object({ status: z.enum(["unlocked", "locked", "unauthenticated"]) }).passthrough();

const itemSchema = z
  .object({
    object: z.string().optional(),
    name: z.string().optional(),
    login: z
      .object({ username: z.string().nullish(), password: z.string().nullish() })
      .passthrough()
      .optional(),
    notes: z.string().nullish(),
    fields: z
      .array(
        z
          .object({ name: z.string().nullish(), value: z.string().nullish(), type: z.number().optional() })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

export type BitwardenStatusResult =
  | { ok: true; status: "unlocked" | "locked" | "unauthenticated" }
  | { ok: false; code: "unavailable" | "malformed" | "timeout" };

export type BitwardenReadFailure = "locked" | "unauthenticated" | "notFound" | "malformed" | "unavailable" | "timeout" | "overflow";

export type BitwardenReadResult = { ok: true; value: string } | { ok: false; code: BitwardenReadFailure };

export interface BitwardenCli {
  /** One bounded `bw status`; validates that the pasted session is usable now. */
  status(session: string): Promise<BitwardenStatusResult>;
  /** One bounded `bw get item <name>`; returns only the requested field. */
  readItem(request: { name: string; field: BitwardenFieldSelector; session: string }): Promise<BitwardenReadResult>;
}

/** Removes ambient Bitwarden credentials, then sets exactly this session for the child. */
function childEnvironment(base: NodeJS.ProcessEnv, session: string): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(child)) if (key.startsWith("BW_")) delete child[key];
  child.BW_SESSION = session;
  return child;
}

function classifyFailure(stderr: string, stdout: string): BitwardenReadFailure {
  // Fixed phrases only; the raw text stays local to this function and is never returned or logged.
  const text = `${stderr}\n${stdout}`.slice(0, 4_096).toLowerCase();
  if (text.includes("vault is locked") || text.includes("invalid session") || text.includes("session key")) return "locked";
  if (text.includes("not logged in") || text.includes("unauthenticated") || text.includes("not signed in")) return "unauthenticated";
  if (
    text.includes("not found") ||
    text.includes("no item") ||
    text.includes("more than one result") ||
    text.includes("multiple matching")
  ) {
    return "notFound";
  }
  return "unavailable";
}

function selectField(item: z.infer<typeof itemSchema>, field: BitwardenFieldSelector): string | undefined {
  if (field === "password") return item.login?.password ?? undefined;
  if (field === "username") return item.login?.username ?? undefined;
  if (field === "notes") return item.notes ?? undefined;
  const name = field.slice("custom:".length);
  const matches = (item.fields ?? []).filter((entry) => entry.name === name);
  // Ambiguous references are refused; a wrong value must never be returned.
  if (matches.length !== 1) return undefined;
  return matches[0]?.value ?? undefined;
}

export function createBitwardenCli(options: {
  run?: RunBitwarden;
  bwPath?: string;
  env?: NodeJS.ProcessEnv;
  readTimeoutMs?: number;
  statusTimeoutMs?: number;
  maxOutputBytes?: number;
} = {}): BitwardenCli {
  const run = options.run ?? runBitwardenCli(options.bwPath ?? "bw", options.maxOutputBytes ?? BITWARDEN_MAX_OUTPUT_BYTES);
  const env = options.env ?? process.env;
  const readTimeoutMs = options.readTimeoutMs ?? BITWARDEN_READ_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? BITWARDEN_STATUS_TIMEOUT_MS;

  const bounded = async (args: readonly string[], session: string, timeoutMs: number): Promise<BitwardenRunOutcome> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const aborted = new Promise<BitwardenRunOutcome>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
    });
    try {
      const running = run(args, childEnvironment(env, session), controller.signal).catch(
        (): BitwardenRunOutcome => ({ kind: "unavailable" }),
      );
      // The timer bounds the answer even if an injected runner ignores its signal; the real runner
      // also kills the child when the signal aborts.
      return await Promise.race([running, aborted]);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async status(session) {
      if (!isBitwardenSession(session)) return { ok: false, code: "malformed" };
      const outcome = await bounded(["status", "--nointeraction"], session, statusTimeoutMs);
      if (outcome.kind === "aborted") return { ok: false, code: "timeout" };
      if (outcome.kind !== "exit") return { ok: false, code: "unavailable" };
      if (outcome.code !== 0) return { ok: false, code: "unavailable" };
      let parsed: unknown;
      try {
        parsed = JSON.parse(outcome.stdout);
      } catch {
        return { ok: false, code: "malformed" };
      }
      const result = statusSchema.safeParse(parsed);
      if (!result.success) return { ok: false, code: "malformed" };
      return { ok: true, status: result.data.status };
    },

    async readItem(request) {
      if (!isBitwardenSession(request.session)) return { ok: false, code: "locked" };
      if (!isBitwardenItemName(request.name) || !isBitwardenFieldSelector(request.field)) {
        return { ok: false, code: "malformed" };
      }
      const outcome = await bounded(["get", "item", request.name, "--nointeraction"], request.session, readTimeoutMs);
      if (outcome.kind === "aborted") return { ok: false, code: "timeout" };
      if (outcome.kind === "overflow") return { ok: false, code: "overflow" };
      if (outcome.kind === "unavailable") return { ok: false, code: "unavailable" };
      if (outcome.code !== 0) return { ok: false, code: classifyFailure(outcome.stderr, outcome.stdout) };
      let parsed: unknown;
      try {
        parsed = JSON.parse(outcome.stdout);
      } catch {
        return { ok: false, code: "malformed" };
      }
      const item = itemSchema.safeParse(parsed);
      if (!item.success) return { ok: false, code: "malformed" };
      if (item.data.name !== request.name) return { ok: false, code: "notFound" };
      const value = selectField(item.data, request.field);
      if (value === undefined || value.length === 0) return { ok: false, code: "notFound" };
      if (value.length > BITWARDEN_MAX_VALUE_CHARS) return { ok: false, code: "overflow" };
      return { ok: true, value };
    },
  };
}

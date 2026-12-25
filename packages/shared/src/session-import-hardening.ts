import { z } from "zod";

const MAX_SESSION_CHARS = 20 * 1024 * 1024;
const transcriptMessage = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
});
const transcript = z.object({
  title: z.string().max(500).optional(),
  messages: z.array(transcriptMessage).max(50_000),
});

type RedactionReason = "approval" | "recipe" | "runtime-identity" | "unsupported";
type RedactionCounts = Record<RedactionReason, number>;

export type SessionImportResult =
  | { status: "ok"; payload: z.infer<typeof transcript>; redactions: RedactionCounts }
  | { status: "refused"; reason: "size" | "invalid-json" | "invalid-transcript" };

function countRedactions(
  record: Record<string, unknown>,
  allowed: readonly string[],
  counts: RedactionCounts,
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (/(approval|permission|grant)/.test(normalized)) counts.approval++;
    else if (/recipe/.test(normalized)) counts.recipe++;
    else if (/(session|runtime|container|provider|conversation|thread|turn|run)ids?$/.test(normalized)) {
      counts["runtime-identity"]++;
    } else counts.unsupported++;
  }
}

/** Projects an external document onto inert transcript fields for import, open or fork. */
export function sanitizeExternalSession(source: string): SessionImportResult {
  if (source.length > MAX_SESSION_CHARS) return { status: "refused", reason: "size" };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { status: "refused", reason: "invalid-json" };
  }
  const result = transcript.safeParse(raw);
  if (!result.success) return { status: "refused", reason: "invalid-transcript" };
  const record = raw as Record<string, unknown> & { messages: Record<string, unknown>[] };
  const redactions: RedactionCounts = { approval: 0, recipe: 0, "runtime-identity": 0, unsupported: 0 };
  countRedactions(record, ["title", "messages"], redactions);
  for (const message of record.messages) {
    countRedactions(message, ["role", "content"], redactions);
  }
  return { status: "ok", payload: result.data, redactions };
}

type Environment = Readonly<Record<string, string | undefined>>;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STARTUP_HOOK = /^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|LD_.*|DYLD_.*|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|ELECTRON_RUN_AS_NODE|DOTENV_.*)$/i;
const SECRET_KEY = /(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|CREDENTIAL|AUTH|COOKIE|DATABASE_URL|DSN)/i;

export interface DesktopEnvironmentResult {
  env: Record<string, string>;
  redactions: { unapproved: number; secret: number; invalid: number; startupHook: number };
}

/** Ambient values enter only through a trusted project allowlist. Base keys retain precedence. */
export function buildDesktopSpawnEnvironment(
  trustedBase: Environment,
  ambientDotenv: Environment,
  allowedDotenvKeys: readonly string[],
): DesktopEnvironmentResult {
  const env: Record<string, string> = Object.create(null);
  const redactions = { unapproved: 0, secret: 0, invalid: 0, startupHook: 0 };
  const approved = new Set(allowedDotenvKeys);
  const baseKeys = new Set<string>();
  for (const [key, value] of Object.entries(trustedBase)) {
    if (value === undefined) continue;
    if (!ENV_KEY.test(key) || typeof value !== "string" || value.includes("\0")) {
      redactions.invalid++;
      continue;
    }
    env[key] = value;
    baseKeys.add(key.toUpperCase());
  }
  for (const [key, value] of Object.entries(ambientDotenv)) {
    if (value === undefined) continue;
    if (!ENV_KEY.test(key) || typeof value !== "string" || value.includes("\0")) redactions.invalid++;
    else if (STARTUP_HOOK.test(key)) redactions.startupHook++;
    else if (baseKeys.has(key.toUpperCase()) || !approved.has(key)) {
      redactions[SECRET_KEY.test(key) ? "secret" : "unapproved"]++;
    } else {
      env[key] = value;
      baseKeys.add(key.toUpperCase());
    }
  }
  return { env, redactions };
}

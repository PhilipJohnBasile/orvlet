import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOnePasswordReference, SECRET_RESOLVE_TIMEOUT_MS } from "./secret-providers.js";

/**
 * Resolves `op://` references through the user's own 1Password CLI (`op`), on the machine that runs
 * the caller (rows 3128, 3201, 3305; specs/secret-providers.md). Nothing is sent to a service Orvlet
 * runs. `--cache=false` bypasses `op daemon` (which hangs on prompts a background process cannot
 * show), and multi-reference batches run one `op inject -i <temp-template>` first so every reference
 * shares a single Touch ID unlock (falling back cleanly to sequential-first then parallel `op read`
 * within the same 45-second deadline if `inject` fails). Results are cached until `refresh()`; a
 * failure is "unset", never an error that carries a value.
 */

export type RunOp = (args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<string>;

export const runOpCli: (opPath?: string) => RunOp = (opPath = "op") => (args, env, signal) =>
  new Promise((resolvePromise, reject) => {
    execFile(opPath, args, { env, signal, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolvePromise(stdout),
    );
  });

export type OnePasswordCheckOutcome =
  | { ok: true }
  | { ok: false; code: "invalid_syntax" | "provider_unavailable" | "empty_value" | "unresolved" };

export interface OnePasswordResolver {
  /** The values of the references that resolved; a reference that failed is absent (unset). */
  resolveMany(references: readonly string[]): Promise<Map<string, string>>;
  resolve(reference: string): Promise<string | undefined>;
  /**
   * Verifies that `reference` resolves without returning the secret value (Wave 1E).
   * Defaults to `fresh: true` so pre-save checks do not trust stale cached values.
   */
  check(reference: string, options?: { fresh?: boolean }): Promise<OnePasswordCheckOutcome>;
  /** Forgets every cached value; the next lookup asks 1Password again. */
  refresh(): void;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Surrounding whitespace can be part of a secret; empty or whitespace-only output is unset. */
function nonEmptySecret(value: string): string | undefined {
  return value.trim().length > 0 ? value : undefined;
}

export function createOnePasswordResolver(options: {
  run?: RunOp;
  provider?: { account?: string | undefined };
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): OnePasswordResolver {
  const run = options.run ?? runOpCli();
  const timeoutMs = options.timeoutMs ?? SECRET_RESOLVE_TIMEOUT_MS;
  const cache = new Map<string, string>();
  const pending = new Map<string, Promise<string | undefined>>();

  const accountArgs = () => (options.provider?.account ? ["--account", options.provider.account] : []);

  const buildReadArgs = (reference: string) => [
    "--cache=false",
    "read",
    "--no-newline",
    ...accountArgs(),
    reference,
  ];

  const buildInjectArgs = (templatePath: string) => [
    "--cache=false",
    "inject",
    ...accountArgs(),
    "-i",
    templatePath,
  ];

  const lookupOne = (reference: string, signal: AbortSignal): Promise<string | undefined> => {
    const cached = cache.get(reference);
    if (cached !== undefined) return Promise.resolve(cached);
    const inFlight = pending.get(reference);
    if (inFlight) return inFlight;
    const started = run(buildReadArgs(reference), options.env ?? process.env, signal)
      .then(
        (output) => {
          const secret = nonEmptySecret(output);
          if (secret === undefined) return undefined;
          cache.set(reference, secret);
          return secret;
        },
        () => undefined,
      )
      .finally(() => pending.delete(reference));
    pending.set(reference, started);
    return started;
  };

  /**
   * Resolves multiple `op://` references in a single `op --cache=false inject -i <template>` call
   * so Touch ID unlocks once. Uses a private 0700 temp folder and 0600 template file because `op`
   * ignores piped stdin from Node on some platforms; returns `undefined` on any error so callers
   * fall back to per-reference reads.
   */
  const injectTogether = async (
    references: readonly string[],
    signal: AbortSignal,
  ): Promise<Array<string | undefined> | undefined> => {
    const separator = `__orvlet-secret-${randomUUID()}__`;
    let tempDir: string | undefined;
    try {
      tempDir = await mkdtemp(join(tmpdir(), "orvlet-op-inject-"));
      await chmod(tempDir, 0o700);
      const templatePath = join(tempDir, "template.tpl");
      const template = references.map((reference) => `{{ ${reference} }}${separator}`).join("");
      await writeFile(templatePath, template, { encoding: "utf8", mode: 0o600 });
      const stdout = await run(buildInjectArgs(templatePath), options.env ?? process.env, signal);
      const rawValues = stdout.split(separator);
      const trailing = rawValues.pop();
      if (
        rawValues.length !== references.length ||
        trailing === undefined ||
        trailing.trim().length > 0
      ) {
        return undefined;
      }
      return rawValues.map((rawValue, index) => {
        const secret = nonEmptySecret(rawValue);
        if (secret !== undefined) {
          cache.set(references[index]!, secret);
        }
        return secret;
      });
    } catch {
      return undefined;
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  };

  const resolveMany = async (references: readonly string[]): Promise<Map<string, string>> => {
    const unique = [...new Set(references)].filter(isOnePasswordReference);
    const values = new Map<string, string>();
    if (unique.length === 0) return values;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const needed = unique.filter((reference) => !cache.has(reference));
      for (const reference of unique) {
        if (cache.has(reference)) values.set(reference, cache.get(reference)!);
      }
      if (needed.length > 1) {
        const batched = await injectTogether(needed, controller.signal);
        if (batched !== undefined) {
          for (const [index, secret] of batched.entries()) {
            if (secret !== undefined) values.set(needed[index]!, secret);
          }
          return values;
        }
      }
      if (needed.length > 0 && !controller.signal.aborted) {
        // Fallback (or single-reference lookup): first lookup alone so a locked vault asks once,
        // then the rest together.
        const [first, ...rest] = needed;
        const firstValue = await lookupOne(first!, controller.signal);
        if (firstValue !== undefined) values.set(first!, firstValue);
        const others = await Promise.all(
          rest.map(async (reference) => [reference, await lookupOne(reference, controller.signal)] as const),
        );
        for (const [reference, value] of others) {
          if (value !== undefined) values.set(reference, value);
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return values;
  };

  return {
    resolveMany,
    async resolve(reference) {
      return (await resolveMany([reference])).get(reference);
    },
    async check(reference, checkOptions) {
      if (!isOnePasswordReference(reference)) return { ok: false, code: "invalid_syntax" };
      const fresh = checkOptions?.fresh !== false;
      if (!fresh && cache.has(reference)) {
        const cached = cache.get(reference)!;
        return cached.trim().length > 0 ? { ok: true } : { ok: false, code: "empty_value" };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const output = await run(buildReadArgs(reference), options.env ?? process.env, controller.signal);
        const secret = nonEmptySecret(output);
        if (secret === undefined) {
          cache.delete(reference);
          return { ok: false, code: "empty_value" };
        }
        cache.set(reference, secret);
        return { ok: true };
      } catch (error) {
        cache.delete(reference);
        const code = errorCodeOf(error);
        if (code === "ENOENT" || code === "EACCES") {
          return { ok: false, code: "provider_unavailable" };
        }
        return { ok: false, code: "unresolved" };
      } finally {
        clearTimeout(timer);
      }
    },
    refresh() {
      cache.clear();
    },
  };
}

/**
 * An environment whose `op://` values are replaced by the secrets they reference (one batch, one
 * unlock). A reference that cannot be resolved removes its variable, so a missing secret behaves as
 * unset. Values that are not references pass through untouched.
 */
export async function resolveEnvSecretReferences(
  env: Readonly<Record<string, string>>,
  resolver: OnePasswordResolver,
): Promise<Record<string, string>> {
  const references = Object.values(env).filter((value) => value.startsWith("op://"));
  if (references.length === 0) return { ...env };
  const values = await resolver.resolveMany(references);
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!value.startsWith("op://")) resolved[name] = value;
    else {
      const secret = values.get(value);
      if (secret !== undefined) resolved[name] = secret;
    }
  }
  return resolved;
}

import { execFile } from "node:child_process";
import { parseCommandSecretReference, SECRET_RESOLVE_TIMEOUT_MS } from "./secret-providers.js";

/**
 * Resolves `cmd://<provider>/<key>` through the user's own local command provider (rows 3201;
 * specs/secret-providers.md). The command is run without a shell as `<command> read <key>`; stdout
 * is the secret, with one trailing newline removed. Results are cached until `refresh()`; a failure
 * is "unset", never an error that carries a value.
 */

export type RunSecretCommand = (command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<string>;

export const runSecretCommand: RunSecretCommand = (command, args, env, signal) =>
  new Promise((resolvePromise, reject) => {
    execFile(command, args, { env, signal, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolvePromise(stdout)));
  });

export type CommandSecretCheckOutcome =
  | { ok: true }
  | {
      ok: false;
      code:
        | "invalid_syntax"
        | "provider_not_configured"
        | "provider_unavailable"
        | "empty_value"
        | "unresolved";
    };

export interface CommandSecretResolver {
  resolve(reference: string): Promise<string | undefined>;
  /**
   * Verifies that `reference` resolves without returning the secret value (Wave 1E).
   * Defaults to `fresh: true` so pre-save checks do not trust stale cached values.
   */
  check(reference: string, options?: { fresh?: boolean }): Promise<CommandSecretCheckOutcome>;
  refresh(): void;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function createCommandSecretResolver(options: {
  lookup: (providerId: string) => { command: string } | undefined;
  run?: RunSecretCommand;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): CommandSecretResolver {
  const run = options.run ?? runSecretCommand;
  const timeoutMs = options.timeoutMs ?? SECRET_RESOLVE_TIMEOUT_MS;
  const cache = new Map<string, string>();
  const pending = new Map<string, Promise<string | undefined>>();

  const lookup = (reference: string, signal: AbortSignal): Promise<string | undefined> => {
    const parsed = parseCommandSecretReference(reference);
    if (!parsed) return Promise.resolve(undefined);
    const cached = cache.get(reference);
    if (cached !== undefined) return Promise.resolve(cached);
    const inFlight = pending.get(reference);
    if (inFlight) return inFlight;
    const provider = options.lookup(parsed.providerId);
    if (!provider) return Promise.resolve(undefined);
    const started = run(provider.command, ["read", parsed.key], options.env ?? process.env, signal)
      .then(
        (output) => {
          const value = output.endsWith("\n") ? output.slice(0, -1) : output;
          if (value.length === 0) return undefined;
          cache.set(reference, value);
          return value;
        },
        () => undefined,
      )
      .finally(() => pending.delete(reference));
    pending.set(reference, started);
    return started;
  };

  return {
    async resolve(reference) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await lookup(reference, controller.signal);
      } finally {
        clearTimeout(timer);
      }
    },
    async check(reference, checkOptions) {
      const parsed = parseCommandSecretReference(reference);
      if (!parsed) return { ok: false, code: "invalid_syntax" };
      const provider = options.lookup(parsed.providerId);
      if (!provider) return { ok: false, code: "provider_not_configured" };
      const fresh = checkOptions?.fresh !== false;
      if (!fresh && cache.has(reference)) {
        const cached = cache.get(reference)!;
        return cached.trim().length > 0 ? { ok: true } : { ok: false, code: "empty_value" };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const output = await run(provider.command, ["read", parsed.key], options.env ?? process.env, controller.signal);
        const value = output.endsWith("\n") ? output.slice(0, -1) : output;
        if (value.trim().length === 0) {
          cache.delete(reference);
          return { ok: false, code: "empty_value" };
        }
        cache.set(reference, value);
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

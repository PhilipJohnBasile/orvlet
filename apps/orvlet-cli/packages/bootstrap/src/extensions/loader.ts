// Loads one extension into its own V8 context (specs/extensions.md, "Loading and isolation").
// The context separates extensions from each other and from the runtime's globals; it is not a
// security boundary (an enabled extension is code the user chose to run). Every call into the
// extension is bounded: its synchronous part by the vm timeout, its promise by a timer, and every
// failure is recorded for the extension instead of reaching the runtime.
import { isBuiltin } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import vm from "node:vm";
import { transpileTypeScriptSource } from "@orvlet/dynamic-workflow";
import type { ExtensionInterception, ExtensionSessionInstructionsApi } from "@orvlet/core";
import type { ExtensionCandidate, ExtensionSourceFiles } from "./discovery.js";
import { isInside } from "./discovery.js";
import { createExtensionDatabaseApi } from "./plugin-database.js";
import { createTestIsolation, type ExtensionTestIsolation } from "./test-isolation.js";
import {
  createExtensionApi,
  emptyRegistrations,
  type ExtensionRegistrations,
} from "./registrations.js";

export const EXTENSION_LOAD_SYNC_TIMEOUT_MS = 2_000;
export const EXTENSION_LOAD_ASYNC_TIMEOUT_MS = 5_000;
export const EXTENSION_EVENT_TIMEOUT_MS = 5_000;
export const EXTENSION_CONTEXT_PROVIDER_TIMEOUT_MS = 2_000;
export const EXTENSION_COMPACTION_TIMEOUT_MS = 30_000;
export const EXTENSION_COMMAND_TIMEOUT_MS = 30_000;
// Built-in modules only; `import.meta` is not available in the CommonJS agent bundle.
const loadBuiltinModule = (specifier: string): unknown => {
  const getBuiltinModule = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const loaded = getBuiltinModule?.(specifier);
  if (loaded === undefined) throw new Error(`require("${specifier}"): this Node runtime cannot load it.`);
  return loaded;
};

export type ExtensionErrorPhase =
  | "load"
  | "tool"
  | "command"
  | "event"
  | "context"
  | "compaction"
  | "timer"
  | "async"
  | "route"
  | "widget"
  | "model";

export interface ExtensionHooks {
  recordError(phase: ExtensionErrorPhase, message: string): void;
  log(message: string): void;
}

export type GuardedResult<T> = { ok: true; value: T } | { ok: false; message: string; cancelled?: boolean };

export interface LoadedExtension {
  candidate: ExtensionCandidate;
  hash: string;
  registrations: ExtensionRegistrations;
  /**
   * Calls an extension function with a bounded synchronous part and a bounded promise. Never
   * throws; failures (not cancellations) are recorded with `phase`.
   */
  invoke<T = unknown>(
    phase: ExtensionErrorPhase,
    handler: (...args: unknown[]) => unknown,
    args: unknown[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<GuardedResult<T>>;
  /** Whether a rejected promise or thrown value came from this extension's code. */
  owns(reason: unknown, promise?: unknown): boolean;
  dispose(): void;
}

export type ExtensionLoadResult =
  | { ok: true; extension: LoadedExtension }
  | { ok: false; message: string };

export async function loadExtension(
  candidate: ExtensionCandidate,
  sources: ExtensionSourceFiles,
  hooks: ExtensionHooks,
  /**
   * `env` locates the plugin database folder (`orvlet.database`). `test` loads the extension for
   * the offline test harness (specs/extension-test-harness.md): no network, no environment, no
   * plugin database and file access only inside the extension's folder.
   */
  options: {
    env?: NodeJS.ProcessEnv;
    test?: boolean;
    /** `orvlet.sessionInstructions` for this extension (plugin extensions only). */
    sessionInstructions?: Readonly<ExtensionSessionInstructionsApi>;
  } = {},
): Promise<ExtensionLoadResult> {
  const isolation: ExtensionTestIsolation | undefined = options.test
    ? createTestIsolation(candidate.folder ?? dirname(candidate.path))
    : undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const immediates = new Set<ReturnType<typeof setImmediate>>();
  let disposed = false;
  let activated = false;
  let callSequence = 0;
  const registrations: ExtensionRegistrations = emptyRegistrations();
  const sourcePaths = [...sources.files.keys()];

  const guardCallback =
    (callback: unknown) =>
    (...args: unknown[]): void => {
      if (disposed || typeof callback !== "function") return;
      try {
        const result = (callback as (...values: unknown[]) => unknown)(...args);
        if (isThenable(result)) {
          result.then(undefined, (error: unknown) => hooks.recordError("timer", describeError(error)));
        }
      } catch (error) {
        hooks.recordError("timer", describeError(error));
      }
    };

  const log = (...values: unknown[]) => hooks.log(values.map(formatValue).join(" "));
  const extensionConsole = Object.freeze({ log, info: log, warn: log, error: log, debug: log });

  // Extensions may read the process (env, platform, versions) but not end it or move its folder.
  const processFacade = new Proxy(process, {
    get(target, key) {
      if (key === "exit" || key === "abort" || key === "reallyExit" || key === "chdir") {
        return () => {
          throw new Error(`process.${String(key)} is not available to extensions.`);
        };
      }
      if (isolation && key === "env") return isolation.env;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const globals: Record<string, unknown> = {
    console: extensionConsole,
    process: processFacade,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    Event,
    EventTarget,
    Headers,
    Request,
    Response,
    FormData,
    Blob,
    structuredClone,
    queueMicrotask,
    performance,
    crypto: globalThis.crypto,
    atob,
    btoa,
    setTimeout: (callback: unknown, delay?: number, ...args: unknown[]) => {
      const handle = setTimeout(
        (...values: unknown[]) => {
          timers.delete(handle);
          guardCallback(callback)(...values);
        },
        delay,
        ...args,
      );
      timers.add(handle);
      return handle;
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle);
      clearTimeout(handle);
    },
    setInterval: (callback: unknown, delay?: number, ...args: unknown[]) => {
      const handle = setInterval(guardCallback(callback), delay, ...args);
      intervals.add(handle);
      return handle;
    },
    clearInterval: (handle: ReturnType<typeof setInterval>) => {
      intervals.delete(handle);
      clearInterval(handle);
    },
    setImmediate: (callback: unknown, ...args: unknown[]) => {
      const handle = setImmediate((...values: unknown[]) => {
        immediates.delete(handle);
        guardCallback(callback)(...values);
      }, ...args);
      immediates.add(handle);
      return handle;
    },
    clearImmediate: (handle: ReturnType<typeof setImmediate>) => {
      immediates.delete(handle);
      clearImmediate(handle);
    },
  };
  const context = vm.createContext(globals, { name: `extension ${candidate.id}` });
  const contextPromise = vm.runInContext("Promise", context) as PromiseConstructor;
  // Promises made by `fetch` belong to the extension's realm, so a rejection nobody handles can be
  // attributed to the extension.
  globals.fetch = (...args: Parameters<typeof fetch>) =>
    new contextPromise<Response>((resolveFetch, rejectFetch) => {
      if (isolation) {
        rejectFetch(new Error(isolation.networkRefusal));
        return;
      }
      fetch(...args).then(resolveFetch, rejectFetch);
    });

  const callInContext = (fn: unknown, args: unknown[], timeoutMs: number): unknown => {
    callSequence += 1;
    const key = `__orvletCall${callSequence}`;
    (context as Record<string, unknown>)[key] = { fn, args };
    try {
      return vm.runInContext(`${key}.fn.apply(undefined, ${key}.args)`, context, {
        filename: `${candidate.id} (call)`,
        timeout: Math.max(1, Math.trunc(timeoutMs)),
      });
    } finally {
      delete (context as Record<string, unknown>)[key];
    }
  };

  const moduleCache = new Map<string, { exports: unknown }>();
  const evaluateModule = (path: string): unknown => {
    const cached = moduleCache.get(path);
    if (cached) return cached.exports;
    const source = sources.files.get(path);
    if (source === undefined) throw new Error(`${displayPath(candidate, path)} is not part of the extension.`);
    const module = { exports: {} as unknown };
    moduleCache.set(path, module);
    if (extname(path) === ".json") {
      module.exports = JSON.parse(source);
      return module.exports;
    }
    const transpiled = transpileTypeScriptSource(source, { fileName: path, module: "commonjs" });
    if (transpiled.diagnostics.length > 0) {
      const first = transpiled.diagnostics[0]!;
      throw new SyntaxError(
        `${displayPath(candidate, path)}${first.line === undefined ? "" : `:${first.line}`}: ${first.message}`,
      );
    }
    const wrapper = vm.runInContext(
      `(function (exports, require, module, __filename, __dirname) {\n${transpiled.code}\n})`,
      context,
      { filename: path, lineOffset: -1, timeout: EXTENSION_LOAD_SYNC_TIMEOUT_MS },
    );
    const requireFromHere = (specifier: unknown) => requireModule(String(specifier), path);
    callInContext(wrapper, [module.exports, requireFromHere, module, path, dirname(path)], EXTENSION_LOAD_SYNC_TIMEOUT_MS);
    return module.exports;
  };

  const requireModule = (specifier: string, fromPath: string): unknown => {
    if (specifier.startsWith("node:") || isBuiltin(specifier)) {
      return isolation ? isolation.builtin(specifier, loadBuiltinModule) : loadBuiltinModule(specifier);
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      if (!candidate.folder) {
        throw new Error(`require("${specifier}"): only an extension in a folder can load its own files.`);
      }
      const target = resolveOwnFile(resolve(dirname(fromPath), specifier), sources, candidate.folder);
      if (!target) throw new Error(`require("${specifier}"): no such file in the extension folder.`);
      return evaluateModule(target);
    }
    throw new Error(`require("${specifier}"): extensions can only load node: modules and their own files.`);
  };

  const isDisposed = () => disposed;
  const database = isolation
    ? isolation.database(contextPromise)
    : createExtensionDatabaseApi({ candidate, env: options.env, isDisposed, contextPromise });
  const api = createExtensionApi({
    candidate,
    registrations,
    isActivated: () => activated,
    log,
    database,
    sessionInstructions: options.sessionInstructions ?? refusedSessionInstructions(candidate),
  });

  const settle = <T>(value: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    if (!isThenable(value)) return Promise.resolve(value as T);
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let done = false;
      const finish = (action: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        action();
      };
      const timer = setTimeout(
        () => finish(() => rejectPromise(new ExtensionTimeoutError(timeoutMs))),
        Math.max(1, timeoutMs),
      );
      const onAbort = () => finish(() => rejectPromise(new ExtensionCancelledError()));
      signal?.addEventListener("abort", onAbort, { once: true });
      value.then(
        (result) => finish(() => resolvePromise(result as T)),
        (error: unknown) => finish(() => rejectPromise(error)),
      );
    });
  };

  const extension: LoadedExtension = {
    candidate,
    hash: sources.hash,
    registrations,
    async invoke<T>(
      phase: ExtensionErrorPhase,
      handler: (...args: unknown[]) => unknown,
      args: unknown[],
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<GuardedResult<T>> {
      if (disposed) return { ok: false, message: "The extension is no longer loaded." };
      if (signal?.aborted) return { ok: false, message: "Cancelled.", cancelled: true };
      try {
        const value = callInContext(handler, args, timeoutMs);
        return { ok: true, value: await settle<T>(value, timeoutMs, signal) };
      } catch (error) {
        if (error instanceof ExtensionCancelledError) return { ok: false, message: "Cancelled.", cancelled: true };
        const message = describeError(error);
        hooks.recordError(phase, message);
        return { ok: false, message };
      }
    },
    owns(reason: unknown, promise?: unknown): boolean {
      if (promise !== null && typeof promise === "object" && promise instanceof contextPromise) return true;
      const stack = reason !== null && typeof reason === "object" ? (reason as { stack?: unknown }).stack : undefined;
      return typeof stack === "string" && sourcePaths.some((path) => stack.includes(path));
    },
    dispose(): void {
      disposed = true;
      for (const handle of timers) clearTimeout(handle);
      for (const handle of intervals) clearInterval(handle);
      for (const handle of immediates) clearImmediate(handle);
      timers.clear();
      intervals.clear();
      immediates.clear();
    },
  };

  try {
    const exported = evaluateModule(candidate.path);
    const factory =
      typeof exported === "function"
        ? exported
        : exported !== null && typeof exported === "object" && typeof (exported as { default?: unknown }).default === "function"
          ? (exported as { default: unknown }).default
          : undefined;
    if (typeof factory !== "function") {
      throw new TypeError("The extension must export a function: export default function (orvlet) { … }.");
    }
    const returned = callInContext(factory, [api], EXTENSION_LOAD_SYNC_TIMEOUT_MS);
    await settle(returned, EXTENSION_LOAD_ASYNC_TIMEOUT_MS);
    activated = true;
    return { ok: true, extension };
  } catch (error) {
    extension.dispose();
    const message =
      error instanceof ExtensionTimeoutError
        ? `Loading took longer than ${EXTENSION_LOAD_ASYNC_TIMEOUT_MS / 1000} seconds.`
        : describeError(error);
    return { ok: false, message };
  }
}

function resolveOwnFile(base: string, sources: ExtensionSourceFiles, folder: string): string | undefined {
  const candidates = [
    base,
    ...[".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"].map((extension) => `${base}${extension}`),
    ...["index.ts", "index.js", "index.mts", "index.mjs"].map((file) => join(base, file)),
  ];
  return candidates.find((path) => isInside(path, folder) && sources.files.has(path));
}

function displayPath(candidate: ExtensionCandidate, path: string): string {
  return candidate.folder ? relative(candidate.folder, path) || path : path;
}

class ExtensionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Timed out after ${timeoutMs} ms.`);
    this.name = "ExtensionTimeoutError";
  }
}

class ExtensionCancelledError extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "ExtensionCancelledError";
  }
}

/**
 * A session is not attached when an extension is loaded for listing, the offline test harness or
 * a scratch context; session instructions are refused with the same sentence a plugin would get
 * before its task starts.
 */
function refusedSessionInstructions(candidate: ExtensionCandidate): ExtensionSessionInstructionsApi {
  const refusal =
    candidate.source === "plugin"
      ? "The task session is not running."
      : "Only an extension from a plugin can set session instructions.";
  return Object.freeze({
    set: () => refusal,
    remove: () => false,
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function describeError(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown };
    if (typeof record.message === "string") {
      const name = typeof record.name === "string" && record.name !== "Error" ? `${record.name}: ` : "";
      return `${name}${record.message}`.slice(0, 2_000);
    }
  }
  return String(error).slice(0, 2_000);
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}


export type { ExtensionInterception };
export type {
  ExtensionCommandRegistration,
  ExtensionCompactionProviderRegistration,
  ExtensionContextProviderRegistration,
  ExtensionEventRegistration,
  ExtensionRegistrations,
  ExtensionToolRegistration,
} from "./registrations.js";

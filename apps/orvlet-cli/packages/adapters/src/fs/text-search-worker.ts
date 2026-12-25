import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { resolveOrvletRuntimeEnv } from "@orvlet/shared";
import { RipgrepRuntimeFailure, RipgrepTimeoutFailure, createAbortError, isAbortError } from "./fs-errors.js";
import { DEFAULT_RIPGREP_TIMEOUT_MS } from "./fs-policy.js";
import {
  NativeRipgrepUnavailable,
  resolveFirstPartyNativeSearchBinary,
  resolveNativeRipgrepBinary,
  runNativeRipgrep,
} from "./native-ripgrep.js";
import { ripgrep as runFirstPartyFallbackSearch } from "./native-search-fallback.js";
import type {
  RgArg,
  RipgrepBufferedResult,
  RipgrepWorker,
  RipgrepWorkerData,
  SerializedWorkerError,
  RipgrepWorkerMessage,
  RipgrepWorkerFactory,
} from "./text-search-types.js";

let ripgrepWorkerFactoryForTests: RipgrepWorkerFactory | undefined;
let ripgrepTimeoutMsForTests: number | undefined;

const RIPGREP_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");

function serializeError(error) {
  if (!(error instanceof Error)) {
    return { message: String(error), name: "Error" };
  }
  return {
    code: "code" in error ? error.code : undefined,
    message: error.message,
    name: error.name,
    stack: error.stack,
  };
}

(async () => {
  try {
    const { ripgrep } = await import(workerData.ripgrepModule);
    const result = await ripgrep(workerData.args, {
      buffer: true,
      env: {},
      nodeWasi: false,
      preopens: workerData.preopens,
      returnOnExit: true,
    });
    parentPort.postMessage({ type: "result", result });
  } catch (error) {
    parentPort.postMessage({ type: "error", error: serializeError(error) });
  }
})();
`;

export function setRipgrepWorkerFactoryForTests(
  factory: RipgrepWorkerFactory | undefined,
): () => void {
  const previous = ripgrepWorkerFactoryForTests;
  ripgrepWorkerFactoryForTests = factory;
  return () => {
    ripgrepWorkerFactoryForTests = previous;
  };
}

export function setRipgrepTimeoutMsForTests(timeoutMs: number | undefined): () => void {
  const previous = ripgrepTimeoutMsForTests;
  ripgrepTimeoutMsForTests = timeoutMs;
  return () => {
    ripgrepTimeoutMsForTests = previous;
  };
}

export async function runBundledRipgrep(
  args: readonly RgArg[],
  preopens: Record<string, string>,
  options: { signal?: AbortSignal } = {},
): Promise<RipgrepBufferedResult> {
  try {
    const searchRoot = preopens["."];
    if (searchRoot && !ripgrepWorkerFactoryForTests) {
      const configured = resolveNativeRipgrepBinary();
      // Resolve the second candidate only if the Host's tool is absent or fails to start.
      const tryNative = async (binary: string) => {
        try {
          return await runNativeRipgrep(binary, args.map(String), searchRoot, {
            signal: options.signal,
            timeoutMs: ripgrepTimeoutMsForTests ?? DEFAULT_RIPGREP_TIMEOUT_MS,
          });
        } catch (error) {
          if (!(error instanceof NativeRipgrepUnavailable)) throw error;
          return undefined;
        }
      };
      if (configured) {
        const result = await tryNative(configured);
        if (result) return result;
      }
      const helper = await resolveFirstPartyNativeSearchBinary();
      if (helper && helper !== configured) {
        const result = await tryNative(helper);
        if (result) return result;
      }
    }
    return await runBundledRipgrepWorker(args, preopens, {
      signal: options.signal,
      timeoutMs: ripgrepTimeoutMsForTests ?? DEFAULT_RIPGREP_TIMEOUT_MS,
    });
  } catch (error) {
    if (isAbortError(error) || error instanceof RipgrepTimeoutFailure) {
      throw error;
    }
    throw new RipgrepRuntimeFailure(error);
  }
}

export function runBundledRipgrepWorker(
  args: readonly RgArg[],
  preopens: Record<string, string>,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<RipgrepBufferedResult> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError("ripgrep search was cancelled before it started"));
  }

  if (!ripgrepWorkerFactoryForTests) {
    // Run first-party pure-JS fallback search directly with timeout & abort handling (zero ripgrep@0.3.1 WASM).
    return new Promise<RipgrepBufferedResult>((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(createAbortError("ripgrep search was cancelled"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(new RipgrepTimeoutFailure(options.timeoutMs));
      }, options.timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      runFirstPartyFallbackSearch(args.map(String), { preopens })
        .then((res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(res);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(err);
        });
    });
  }

  const ripgrepModule = resolveRipgrepModule();
  if (!ripgrepModule) {
    return Promise.reject(new Error("The bundled ripgrep module is not available"));
  }
  const worker = createRipgrepWorker({
    args: args.map(String),
    preopens,
    ripgrepModule,
  });

  return new Promise<RipgrepBufferedResult>((resolve, reject) => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const terminateWorker = (): void => {
      const termination = worker.terminate();
      if (typeof termination === "object" && termination !== null && "catch" in termination) {
        void termination.catch(() => undefined);
      }
    };

    const cleanup = (): void => {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      options.signal?.removeEventListener("abort", handleAbort);
    };

    const settle = (settler: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      settler();
    };

    const handleAbort = (): void => {
      terminateWorker();
      settle(() => reject(createAbortError("ripgrep search was cancelled")));
    };

    options.signal?.addEventListener("abort", handleAbort, { once: true });
    timeoutId = setTimeout(() => {
      terminateWorker();
      settle(() => reject(new RipgrepTimeoutFailure(options.timeoutMs)));
    }, options.timeoutMs);

    worker.once("message", (message: unknown) => {
      settle(() => {
        const parsed = message as Partial<RipgrepWorkerMessage>;
        if (parsed.type === "result" && parsed.result) {
          resolve(parsed.result);
          return;
        }
        if (parsed.type === "error") {
          reject(deserializeWorkerError(parsed.error));
          return;
        }
        reject(new Error("ripgrep worker returned an unknown message"));
      });
    });

    worker.once("error", (error: Error) => {
      settle(() => reject(error));
    });

    worker.once("exit", (code: number) => {
      if (settled) return;
      settle(() => reject(new Error(`ripgrep worker exited before returning a result: ${code}`)));
    });
  });
}

let resolvedRipgrepModule: string | undefined;

/**
 * The worker runs from source text, so a bare `import("ripgrep")` inside it resolves against the
 * process's working directory: in a workspace without its own node_modules/ripgrep every search fell
 * back to JavaScript (specs/in-process-search.md). Resolve from this module's location instead: the
 * source file in development, orvlet.cjs (with the staged node_modules/ripgrep beside it) when bundled.
 *
 * When that fails, only a development runtime falls back to the bare specifier. Outside development
 * it would load `node_modules/ripgrep` from whatever (possibly hostile) checkout the agent runs in
 * (specs/standalone-desktop.md, "Agent and helper discovery"), so it returns undefined and the search
 * runs in JavaScript.
 */
export function resolveRipgrepModule(
  options: {
    env?: Record<string, string | undefined>;
    resolveFromOwnLocation?: () => string;
  } = {},
): string | undefined {
  const usesDefaults = options.env === undefined && options.resolveFromOwnLocation === undefined;
  if (usesDefaults && resolvedRipgrepModule) return resolvedRipgrepModule;
  try {
    const resolveFromOwnLocation =
      options.resolveFromOwnLocation ??
      (() => {
        const base = typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url);
        const dir = dirname(base);
        const jsPath = resolve(dir, "native-search-fallback.js");
        if (existsSync(jsPath)) return jsPath;
        const tsPath = resolve(dir, "native-search-fallback.ts");
        if (existsSync(tsPath)) return tsPath;
        throw new Error("First-party native-search-fallback module not found");
      });
    const resolved = pathToFileURL(resolveFromOwnLocation()).href;
    if (usesDefaults) resolvedRipgrepModule = resolved;
    return resolved;
  } catch {
    return resolveOrvletRuntimeEnv(options.env ?? process.env) === "development"
      ? "ripgrep"
      : undefined;
  }
}

export function createRipgrepWorker(workerData: RipgrepWorkerData): RipgrepWorker {
  return (
    ripgrepWorkerFactoryForTests?.(workerData) ??
    new Worker(RIPGREP_WORKER_SOURCE, {
      eval: true,
      workerData,
    })
  );
}

export function deserializeWorkerError(serialized: SerializedWorkerError | undefined): Error {
  const error = new Error(serialized?.message ?? "ripgrep worker failed");
  error.name = serialized?.name ?? "Error";
  if (serialized?.stack) {
    error.stack = serialized.stack;
  }
  if (serialized && "code" in serialized) {
    Object.assign(error, { code: serialized.code });
  }
  return error;
}

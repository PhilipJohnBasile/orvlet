import { runInContext, type Context } from "node:vm";
import {
  instrumentForContextPersistence,
  parseReplCode,
  rewriteDynamicImportsForRepl,
} from "./instrument.js";

/**
 * ReplExecutor — "Execution + structured result (structural-ready)."
 *
 * NodeReplSession.run delegates only to executor.run, which is the routing point:
 * - Route B (current): IifeContextExecutor — instruments top-level statements → async IIFE → runInContext.
 * - Route A (future, requires --experimental-vm-modules): SourceTextModuleExecutor — collects the instrumented source
 *   → SourceTextModule.evaluate → gets the namespace. The subject does not move; only this implementation is replaced.
 *
 * Contract: return the completion value; errors are thrown (structured by NodeReplSession's try/catch).
 * signal supports cancellation (timeout/stop).
 */
export interface ReplExecutor {
  run(
    code: string,
    context: Context,
    signal?: AbortSignal,
    syncTimeoutMs?: number,
  ): Promise<unknown>;
}

/**
 * Route B execution: parse the user code, instrument the top-level declarations so they are copied into the persistent context (globalThis),
 * repackage as an async IIFE to support top-level await, then runInContext in the persistent context.
 *
 * Parse failure → return the original code (ensures that, without instrumentation, top-level const/let are not persistent but can still execute).
 */
export class IifeContextExecutor implements ReplExecutor {
  async run(
    code: string,
    context: Context,
    signal?: AbortSignal,
    syncTimeoutMs = 5_000,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    // instrument: inject the globalThis values after the top-level statements. Returns on parse failure.
    const rewrittenCode = rewriteDynamicImportsForRepl(code);
    const rewrittenParsed = parseReplCode(rewrittenCode);
    const effectiveCode =
      "ast" in rewrittenParsed
        ? instrumentForContextPersistence(rewrittenCode, rewrittenParsed.ast)
        : rewrittenCode;

    // Wrap in an async IIFE to support top-level await. Dynamic loading via the injected importModule (see NodeReplSession.buildContext),
    // not passing importModuleDynamically, so as not to trigger vm's --experimental-vm-modules requirement.
    const wrapped = `(async () => {\n${effectiveCode}\n})()`;
    // Promise race cancellation of the control that has been returned event loop the code of the expression;`while(true){}`
    // sets agent The thread is permanently occupied, so that the outer layer is occupied timeout/AbortSignal of timer There is no chance to implement.
    // vm Your own budget is synchronized V8 interrupt The inspection achievement can really break the synchronization dead cycle. budget only covers
    // runInContext The synchronization, await The aftermath of waiting remains AbortSignal race and responsible.
    const promise = runInContext(wrapped, context, {
      timeout: Math.max(1, Math.trunc(syncTimeoutMs)),
    }) as Promise<unknown>;

    return signal ? await raceAbort(promise, signal) : await promise;
  }
}

function abortReason(signal: AbortSignal): unknown {
  // AbortSignal.timeout of reason is TimeoutError. Rewrite the unified AbortError will give
  // MCP hard timeout With the user’s initiative stop cannot be distinguished, nor can it be given accurate kernel reset Restore the guidance.
  const reason = signal.reason;
  if (reason && typeof reason === "object" && "name" in reason) return reason;
  return new DOMException(typeof reason === "string" ? reason : "aborted", "AbortError");
}

/** will promise and signal.abort The Race: aborted immediately reject signal.reason, Otherwise communicate promise The result. */
function raceAbort(promise: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise<unknown>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

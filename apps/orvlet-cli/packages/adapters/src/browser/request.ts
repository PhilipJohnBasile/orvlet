import type { BrowserCommand, BrowserCommandResult, BrowserErrorCode } from "@orvlet/contracts";

export function abortError(): Error {
  return new DOMException("Browser command cancelled", "AbortError");
}

export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function hasSideEffects(command: BrowserCommand): boolean {
  if (command.method === "playwright" && command.action.name === "locator") {
    return ["click", "dblclick", "fill", "press", "selectOption", "setChecked"].includes(
      command.action.operation,
    );
  }
  if (command.method === "playwright" && command.action.name === "evaluate") return true;
  return [
    "navigate",
    "back",
    "forward",
    "reload",
    "click",
    "fill",
    "type",
    "press",
    "cuaKeypress",
    "scroll",
    "cuaScroll",
    "domCuaScroll",
    "hover",
    "select",
    "check",
    "drag",
    "cuaDrag",
    "handleDialog",
    "close",
    "newTab",
    "evaluate",
  ].includes(command.method);
}

export function classifyError(error: unknown): BrowserErrorCode {
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error instanceof Error && /unavailable|closed|disconnected/iu.test(error.message)) {
    return "backend_unavailable";
  }
  return "execution_error";
}

export function waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(completed);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    void promise.then(
      () => finish(true),
      () => finish(true),
    );
  });
}

export function browserCommandErrorResult(
  code: BrowserErrorCode,
  message: string,
  startedAt: number,
  sideEffect?: "uncertain",
): BrowserCommandResult {
  return {
    ok: false,
    error: { code, message, ...(sideEffect ? { sideEffect } : {}) },
    elapsedMs: Date.now() - startedAt,
  };
}

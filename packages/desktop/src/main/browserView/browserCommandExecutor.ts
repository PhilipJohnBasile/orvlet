import type { BrowserCommand, BrowserCommandResult } from "@orvlet/shared";
import {
  handleCheck,
  handleClick,
  handleCuaDrag,
  handleCuaKeypress,
  handleCuaScroll,
  handleDomCuaScroll,
  handleDrag,
  handleElementInfo,
  handleHover,
  handlePress,
  handleScroll,
  handleSelect,
  handleType,
} from "./browserCommandInteractionHandlers.js";
import {
  handleEvaluate,
  handleGetState,
  handleNavigate,
  handleScreenshot,
  handleSnapshot,
} from "./browserCommandPageHandlers.js";
import { now, readState } from "./browserCommandState.js";
import { handlePageImages } from "./browserPageImages.js";
import { handleExtractData } from "./browserPageExtraction.js";
import type { ControlledView } from "./browserCommandTypes.js";
import { handlePlaywrightAction } from "./browserPlaywrightExecutor.js";
import { checkBrowserAccountAction, type BrowserAccountActionContext } from "./browserAccountActionGate.js";
import { classifyIabPlaywrightLocatorAccountAction } from "./browserPlaywrightLocatorExecutor.js";

export { isAllowedBrowserUrl } from "./browserCommandState.js";
export type {
  BrowserPoint,
  ControlledView,
  ControlledViewCdp,
  ControlledViewWebContents,
} from "./browserCommandTypes.js";

/**
 * The core group: navigate / getState / screenshot / snapshot / click / type / press / scroll;
 * The rest ( fill/waitFor/capabilities)return capability_unsupported; playwrightWaitForTimeout by
 * BrowserGuestManager in the test scope/tab After processing, not entering the page executor.
 * Wrong structuring back, no throw (guaranteed host↔main The bridge can get the result.
 */
export async function executeBrowserCommandOnView(
  view: ControlledView,
  command: BrowserCommand,
  opts?: {
    navigateSettleMs?: number;
    signal?: AbortSignal;
    /**
     * The owner of the command and a returned approval (specs/browser-account-actions-v153-row-1374.md).
     * Without it a sensitive account step is refused, never run.
     */
    accountAction?: BrowserAccountActionContext;
  },
): Promise<BrowserCommandResult> {
  const startedAt = now();
  const done = (partial: Omit<BrowserCommandResult, "elapsedMs">): BrowserCommandResult => ({
    ...partial,
    elapsedMs: now() - startedAt,
  });

  try {
    // Account steps stay with the user: a sensitive step is held here, before any page effect.
    const held = await checkBrowserAccountAction(view, command, opts?.accountAction, (target, spec) =>
      classifyIabPlaywrightLocatorAccountAction(target, spec, 5_000, opts?.signal),
    );
    if (held) return done(held);
    switch (command.method) {
      case "navigate":
        return await handleNavigate(view, command, done, opts);
      case "getState":
        return await handleGetState(view, done);
      case "back":
        view.webContents.goBack();
        return done({ ok: true, state: readState(view.webContents) });
      case "forward":
        view.webContents.goForward();
        return done({ ok: true, state: readState(view.webContents) });
      case "reload":
        view.webContents.reload();
        return done({ ok: true, state: readState(view.webContents) });
      case "screenshot":
        return await handleScreenshot(view, command, done);
      case "snapshot":
        return await handleSnapshot(view, command, done);
      case "click":
        return await handleClick(view, command, done);
      case "type":
        return await handleType(view, command, done);
      case "press":
        return await handlePress(view, command, done);
      case "cuaKeypress":
        return await handleCuaKeypress(view, command, done);
      case "scroll":
        return await handleScroll(view, command, done);
      case "cuaScroll":
        return await handleCuaScroll(view, command, done);
      case "domCuaScroll":
        return await handleDomCuaScroll(view, command, done);
      case "hover":
        return await handleHover(view, command, done);
      case "select":
        return await handleSelect(view, command, done);
      case "check":
        return await handleCheck(view, command, done);
      case "drag":
        return await handleDrag(view, command, done);
      case "cuaDrag":
        return await handleCuaDrag(view, command, done);
      case "elementInfo":
        return await handleElementInfo(view, command, done);
      case "evaluate":
        return await handleEvaluate(view, command, done);
      case "pageImages":
        return await handlePageImages(view, command, done);
      case "extractData":
        return await handleExtractData(view, command, done);
      case "playwright":
        return await handlePlaywrightAction(view, command.action, done, opts?.signal);
      default:
        // fill/waitFor/capabilities/getDialog/handleDialog/close/list/playwrightWaitForTimeout
        // Not in Ben executor It is realized (by manager level or subsequent increase processing).
        return done({
          ok: false,
          error: {
            code: "capability_unsupported",
            message: `command ${command.method} is not supported by executor (available: navigate/getState/back/forward/reload/screenshot/snapshot/click/type/press/scroll/hover/select/check/drag/elementInfo/evaluate)`,
          },
        });
    }
  } catch (error) {
    // AbortError Calling the party to terminate the current generation. United packaging execution_error,
    // It will make the upper layer errors as a page or Playwright Execution failed, it was not possible to clean the request according to the cancellation of the life cycle.
    const cancelled =
      opts?.signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
    const timedOut =
      !cancelled &&
      error instanceof Error &&
      (error.name === "TimeoutError" || /\b(?:timed out|timeout exceeded)\b/iu.test(error.message));
    return done({
      ok: false,
      error: {
        code: cancelled ? "cancelled" : timedOut ? "timeout" : "execution_error",
        message: cancelled
          ? "Browser command cancelled"
          : error instanceof Error
            ? error.message
            : String(error),
      },
    });
  }
}

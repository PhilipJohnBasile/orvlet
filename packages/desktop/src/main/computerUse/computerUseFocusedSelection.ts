import type { SelectedTextAiReplaceUnavailableReason } from "@orvlet/shared/selected-text-ai-actions";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";

/**
 * Selected-text AI actions (specs/selected-text-ai-actions-v153-row-1409.md, "Replacing only the
 * reviewed selection"): one read-only reading of an app's focused selection through the Computer Use
 * helper. Accessibility is only preflighted, never requested; the helper returns the selected text's
 * SHA-256, never the text.
 */

export type FocusedSelectionReading =
  | {
      kind: "selection";
      pid: number;
      appName: string;
      element: string;
      location: number;
      length: number;
      sha256: string;
    }
  | { kind: "unavailable"; reason: SelectedTextAiReplaceUnavailableReason; appName?: string };

interface FrontApp {
  name?: string;
  bundleId?: string;
  pid?: number;
}

const READ_TIMEOUT_MS = 5_000;

/**
 * Reads the focused selection of the app `target` (by pid), or of the app in front when no target
 * is given. Every failure is a reason, never an exception.
 */
export async function readFocusedSelectionWith(
  helper: ComputerUseHelperClient,
  policy: { isOrvlet(app: FrontApp): boolean },
  target?: { pid: number; appName: string },
): Promise<FocusedSelectionReading> {
  let appName = target?.appName;
  try {
    const permissions = (await helper.request("permissions", {}, { timeoutMs: READ_TIMEOUT_MS })) as { accessibility?: unknown };
    let pid = target?.pid;
    if (pid === undefined) {
      // Reading the app in front needs no permission (the window list only).
      const front = (await helper.request("frontmostWindow", {}, { timeoutMs: READ_TIMEOUT_MS })) as { app?: FrontApp };
      const app = front.app ?? {};
      appName = app.name ?? undefined;
      if (policy.isOrvlet(app)) return unavailable("orvlet_frontmost", appName);
      if (typeof app.pid !== "number") return unavailable("no_selection", appName);
      pid = app.pid;
    }
    if (permissions.accessibility !== true) return unavailable("accessibility_missing", appName);
    const reading = (await helper.request("focusedSelection", { app: `pid:${pid}` }, { timeoutMs: READ_TIMEOUT_MS })) as {
      state?: unknown;
      element?: unknown;
      location?: unknown;
      length?: unknown;
      sha256?: unknown;
    };
    if (reading.state === "secure") return unavailable("secure", appName);
    if (
      reading.state !== "selection" ||
      typeof reading.element !== "string" ||
      typeof reading.location !== "number" ||
      typeof reading.length !== "number" ||
      typeof reading.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(reading.sha256)
    ) {
      return unavailable("no_selection", appName);
    }
    return {
      kind: "selection",
      pid,
      appName: appName ?? "The app",
      element: reading.element,
      location: reading.location,
      length: reading.length,
      sha256: reading.sha256,
    };
  } catch (error) {
    if (error instanceof ComputerUseHelperError && error.code === "accessibility_permission_missing") {
      return unavailable("accessibility_missing", appName);
    }
    // An older helper answers `unknown_method`; a missing or failed helper cannot confirm anything.
    return unavailable("helper_unavailable", appName);
  }
}

function unavailable(reason: SelectedTextAiReplaceUnavailableReason, appName: string | undefined): FocusedSelectionReading {
  return { kind: "unavailable", reason, ...(appName ? { appName } : {}) };
}

/** Whether two readings name the same element with the same selected range and text. Pure. */
export function sameFocusedSelection(
  witness: Extract<FocusedSelectionReading, { kind: "selection" }>,
  current: FocusedSelectionReading,
): boolean {
  return (
    current.kind === "selection" &&
    current.pid === witness.pid &&
    current.element === witness.element &&
    current.location === witness.location &&
    current.length === witness.length &&
    current.sha256 === witness.sha256
  );
}

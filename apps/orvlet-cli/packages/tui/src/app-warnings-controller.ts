// The warnings viewer's state (specs/tui-warnings-viewer.md): collected warnings, the open viewer,
// and the kept/dismissed record the CLI persists beside the TUI preferences.
import type { SessionEvent, TuiWarningsState } from "@orvlet/contracts";
import type { KeyEvent } from "@mbears/opentui-core";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  addWarning,
  handleWarningsKey,
  openWarningsViewer,
  warningFromEvent,
  warningsFromStore,
  warningsStateToStore,
  warningsStatus,
  type TuiWarning,
  type TuiWarningsViewer,
} from "./app-warnings.js";

export interface TuiWarningsController {
  warnings: readonly TuiWarning[];
  viewer: TuiWarningsViewer | undefined;
  /** A one-line note shown while the viewer is closed ("No warnings to review."). */
  notice: string | undefined;
  /** Collects the warning an event stands for (other events are ignored). */
  observe(event: SessionEvent): void;
  open(): void;
  handleKey(key: KeyEvent): void;
  /** A new session starts with an empty list. */
  reset(): void;
}

export interface TuiWarningsPersistence {
  /** Kept warnings and dismissed ids read from the local store before the first frame. */
  initial?: TuiWarningsState;
  /** Writes the record; failures leave the in-memory list untouched. */
  save?: (state: TuiWarningsState) => void;
}

type State = {
  warnings: readonly TuiWarning[];
  viewer: TuiWarningsViewer | undefined;
  notice?: string;
  dismissed: readonly string[];
};

export function useWarnings(setStatus: (status: string) => void, persistence: TuiWarningsPersistence = {}): TuiWarningsController {
  const [state, setState] = useState<State>(() => ({
    warnings: warningsFromStore(persistence.initial),
    viewer: undefined,
    dismissed: persistence.initial?.dismissed ?? [],
  }));
  const ref = useRef<State>(state);
  const statusRef = useRef(setStatus);
  statusRef.current = setStatus;
  const saveRef = useRef(persistence.save);
  saveRef.current = persistence.save;
  const persist = useCallback((next: Pick<State, "warnings" | "dismissed">) => {
    try {
      saveRef.current?.(warningsStateToStore(next.warnings, next.dismissed));
    } catch {
      // Persistence is a convenience; the screen keeps working.
    }
  }, []);
  const update = useCallback((next: State) => {
    ref.current = next;
    setState(next);
  }, []);
  const observe = useCallback(
    (event: SessionEvent) => {
      const warning = warningFromEvent(event);
      if (!warning || ref.current.dismissed.includes(warning.id)) return;
      const warnings = addWarning(ref.current.warnings, warning);
      if (warnings === ref.current.warnings) return;
      const next = { ...ref.current, warnings, notice: undefined };
      update(next);
      persist(next);
      statusRef.current(warningsStatus(warnings.length));
    },
    [persist, update],
  );
  const open = useCallback(() => {
    const viewer = openWarningsViewer(ref.current.warnings);
    if (!viewer) {
      statusRef.current("No warnings to review.");
      update({ ...ref.current, notice: "No warnings to review." });
      return;
    }
    update({ ...ref.current, viewer, notice: undefined });
    statusRef.current("Warnings: Up/Down choose, Enter expands, K keeps, D dismisses, Esc closes.");
  }, [update]);
  const handleKey = useCallback(
    (key: KeyEvent) => {
      const current = ref.current;
      if (!current.viewer) return;
      const result = handleWarningsKey(current.warnings, current.viewer, key);
      const remaining = new Set(result.warnings.map((entry) => entry.id));
      const removed = current.warnings.filter((entry) => !remaining.has(entry.id)).map((entry) => entry.id);
      const next: State = {
        warnings: result.warnings,
        viewer: result.viewer,
        dismissed: [...current.dismissed, ...removed],
      };
      update(next);
      persist(next);
      if (!result.viewer) {
        statusRef.current(
          result.warnings.length > 0
            ? `Warnings closed; ${result.warnings.length} kept.`
            : "Warnings closed.",
        );
      }
    },
    [persist, update],
  );
  const reset = useCallback(() => {
    const next: State = { warnings: [], viewer: undefined, dismissed: [] };
    update(next);
    persist(next);
  }, [persist, update]);
  return useMemo(
    () => ({ warnings: state.warnings, viewer: state.viewer, notice: state.notice, observe, open, handleKey, reset }),
    [state, observe, open, handleKey, reset],
  );
}

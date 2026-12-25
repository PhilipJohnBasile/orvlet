// Undo and redo of the last app-level action (specs/app-ui-refresh-2026-10.md §4, ledger row
// 1833). A bounded, per-window, in-memory history of the sidebar actions that already offer an Undo
// toast (archive, pin, collection moves). It only calls the same inverse and forward service
// operations those toasts use; it never touches file contents.

export const APP_ACTION_HISTORY_LIMIT = 50;

export interface AppActionInput {
  kind: string;
  label: string;
  /** The inverse service call (what the toast's Undo runs). */
  undo: () => Promise<void>;
  /** Re-applies the action after an undo; absent when the action cannot be repeated safely. */
  redo?: () => Promise<void>;
}

export type AppActionState = "done" | "undone";

export interface AppActionEntry extends AppActionInput {
  id: number;
  state: AppActionState;
}

export type AppActionOutcome =
  | { status: "applied"; entry: AppActionEntry }
  | { status: "empty" }
  | { status: "failed"; entry: AppActionEntry; error: unknown };

export class AppActionHistory {
  private entries: AppActionEntry[] = [];
  private nextId = 1;
  private busy = false;

  constructor(private readonly limit: number = APP_ACTION_HISTORY_LIMIT) {}

  /** A new action clears everything that could have been redone. */
  record(input: AppActionInput): AppActionEntry {
    const entry: AppActionEntry = { ...input, id: this.nextId++, state: "done" };
    this.entries = [...this.entries.filter((candidate) => candidate.state === "done"), entry];
    if (this.entries.length > this.limit) this.entries = this.entries.slice(-this.limit);
    return entry;
  }

  get(id: number): AppActionEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  canUndo(): boolean {
    return this.entries.some((entry) => entry.state === "done");
  }

  canRedo(): boolean {
    return this.nextRedo() !== undefined;
  }

  size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries = [];
  }

  private nextUndo(): AppActionEntry | undefined {
    return [...this.entries].reverse().find((entry) => entry.state === "done");
  }

  private nextRedo(): AppActionEntry | undefined {
    // The most recently undone entry is the one just after the last done entry.
    const lastDone = this.entries.map((entry) => entry.state).lastIndexOf("done");
    const candidate = this.entries.slice(lastDone + 1).find((entry) => entry.state === "undone");
    return candidate?.redo ? candidate : undefined;
  }

  /** Undoes the newest done entry (or a specific done entry, as the toast button does). */
  async undo(id?: number): Promise<AppActionOutcome> {
    const entry = id === undefined ? this.nextUndo() : this.get(id);
    if (!entry || entry.state !== "done" || this.busy) return { status: "empty" };
    this.busy = true;
    try {
      await entry.undo();
      entry.state = "undone";
      return { status: "applied", entry };
    } catch (error) {
      return { status: "failed", entry, error };
    } finally {
      this.busy = false;
    }
  }

  async redo(): Promise<AppActionOutcome> {
    const entry = this.nextRedo();
    if (!entry?.redo || this.busy) return { status: "empty" };
    this.busy = true;
    try {
      await entry.redo();
      entry.state = "done";
      return { status: "applied", entry };
    } catch (error) {
      return { status: "failed", entry, error };
    } finally {
      this.busy = false;
    }
  }
}

/** The window's history. */
export const appActionHistory = new AppActionHistory();

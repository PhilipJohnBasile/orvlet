// Writes the macOS widget snapshot (specs/macos-widgets.md). Only when a signed build carries an
// app group (ORVLET_WIDGET_APP_GROUP or Contents/Resources/widget-app-group.txt); otherwise the
// writer does not exist and nothing is written. The file lives in that group's container, is
// written atomically with mode 0600, debounced, and rewritten only when its content changes.
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildWidgetSnapshot,
  isValidWidgetAppGroup,
  WIDGET_SNAPSHOT_FILE,
  type WidgetLimit,
} from "@orvlet/shared/widget-snapshot";
import type { WindowTaskMenuSummary } from "@orvlet/shared";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export const WIDGET_SNAPSHOT_DEBOUNCE_MS = 2_000;

/** The configured app group, or null (then widgets are not part of this build). */
export function resolveWidgetAppGroup(options: { env: NodeJS.ProcessEnv; resourcesPath?: string }): string | null {
  const fromEnv = options.env.ORVLET_WIDGET_APP_GROUP?.trim();
  if (fromEnv) return isValidWidgetAppGroup(fromEnv) ? fromEnv : null;
  if (!options.resourcesPath) return null;
  try {
    const value = readFileSync(join(options.resourcesPath, "widget-app-group.txt"), "utf8").trim();
    return isValidWidgetAppGroup(value) ? value : null;
  } catch {
    return null;
  }
}

export function widgetSnapshotPath(homeDir: string, appGroup: string): string {
  return join(homeDir, "Library", "Group Containers", appGroup, "Library", "Application Support", "Orvlet", WIDGET_SNAPSHOT_FILE);
}

export function createWidgetSnapshotWriter(options: {
  path: string;
  logger: Logger;
  now?: () => Date;
  debounceMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}) {
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let pending: { summary: WindowTaskMenuSummary; locked: boolean; limits: readonly WidgetLimit[] } | null = null;
  let timer: unknown = null;
  let lastWritten = "";
  let writing: Promise<void> = Promise.resolve();

  const flush = async () => {
    timer = null;
    if (!pending) return;
    const snapshot = buildWidgetSnapshot({ ...pending, now: now() });
    pending = null;
    // Compare without the timestamp so an unchanged list is not rewritten.
    const key = JSON.stringify({ ...snapshot, generatedAt: "" });
    if (key === lastWritten) return;
    lastWritten = key;
    const directory = join(options.path, "..");
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${options.path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      await rename(temporary, options.path);
    } catch (error) {
      lastWritten = "";
      options.logger.warn("[widgets] could not write the widget snapshot", error instanceof Error ? error.message : String(error));
    }
  };

  return {
    update(input: { summary: WindowTaskMenuSummary; locked: boolean; limits?: readonly WidgetLimit[] }) {
      pending = { summary: input.summary, locked: input.locked, limits: input.limits ?? [] };
      if (timer !== null) return;
      timer = setTimer(() => {
        writing = writing.then(flush);
      }, options.debounceMs ?? WIDGET_SNAPSHOT_DEBOUNCE_MS);
    },
    /** Quit: write what is pending now. */
    async flushNow() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      writing = writing.then(flush);
      await writing;
    },
  };
}

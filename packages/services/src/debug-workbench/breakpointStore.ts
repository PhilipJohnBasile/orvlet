// Persisted user breakpoints per workspace key (specs/debug-workbench.md, "Breakpoints").
// `<data root>/debug-workbench/breakpoints.json`, written asynchronously and atomically.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { DEBUG_WORKBENCH_LIMITS } from "@orvlet/shared/debug-workbench";

const SAVE_DEBOUNCE_MS = 250;

export interface StoredBreakpoint {
  path: string;
  line: number;
  condition?: string;
}

const fileSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(
    z.string(),
    z.array(z.object({ path: z.string().min(1), line: z.number().int().min(1), condition: z.string().optional() })).max(DEBUG_WORKBENCH_LIMITS.breakpointsPerWorkspace),
  ),
});

export class BreakpointStore {
  private workspaces = new Map<string, StoredBreakpoint[]>();
  private loading: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  /** A problem reading the file, reported once. */
  warning: string | undefined;

  constructor(private readonly filePath: () => string) {}

  load(): Promise<void> {
    this.loading ??= (async () => {
      let text: string;
      try {
        text = await readFile(this.filePath(), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warning = `Saved breakpoints could not be read: ${(error as Error).message}`;
        return;
      }
      try {
        const parsed = fileSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          this.warning = "Saved breakpoints were not in the expected format; they are replaced when you change a breakpoint.";
          return;
        }
        for (const [key, list] of Object.entries(parsed.data.workspaces)) {
          this.workspaces.set(
            key,
            list.map((entry) => ({ path: entry.path, line: entry.line, ...(entry.condition ? { condition: entry.condition } : {}) })),
          );
        }
      } catch {
        this.warning = "Saved breakpoints were not valid JSON; they are replaced when you change a breakpoint.";
      }
    })();
    return this.loading;
  }

  get(key: string): StoredBreakpoint[] {
    return this.workspaces.get(key) ?? [];
  }

  set(key: string, list: readonly StoredBreakpoint[]): void {
    if (list.length === 0) this.workspaces.delete(key);
    else this.workspaces.set(key, [...list]);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Writes pending changes now (Host shutdown, tests). */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.save();
    }
    await this.saving;
  }

  private save(): Promise<void> {
    const snapshot = { version: 1 as const, workspaces: Object.fromEntries(this.workspaces) };
    this.saving = this.saving.then(async () => {
      const path = this.filePath();
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
        await rename(temporary, path);
        this.warning = undefined;
      } catch (error) {
        this.warning = `Breakpoints could not be saved: ${(error as Error).message}`;
      }
    });
    return this.saving;
  }
}

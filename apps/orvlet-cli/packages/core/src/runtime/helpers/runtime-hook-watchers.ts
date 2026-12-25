// Event sources of the FileChanged, ConfigChange and WorkspaceFolderAdded hooks (specs/hooks.md,
// "Runtime events"). Files are watched with the operating system's directory watcher only while a
// hook is configured for the event; nothing is read from the files (only their existence and
// timestamps). The set of watched files follows the task's working folder and the hook matchers,
// and is refreshed at the start of every turn. The watchers stop with the task.
import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { HookEventName } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveRuntimeProjectFolders } from "./project-folders.js";
import { startRuntimeEventHook } from "../methods/hooks-runtime-events.js";

/** Watched files per event; names beyond this are ignored. */
export const RUNTIME_HOOK_WATCH_MAX_FILES = 32;
/** Wait after an event before checking (editors write in several steps). */
export const RUNTIME_HOOK_WATCH_SETTLE_MS = 150;

interface Target {
  path: string;
  kind: "file" | "user_settings" | "project_settings";
  present: boolean;
  signature: string;
}

async function signatureOf(path: string): Promise<{ present: boolean; signature: string }> {
  try {
    const info = await stat(path);
    return { present: true, signature: `${info.mtimeMs}:${info.size}` };
  } catch {
    return { present: false, signature: "" };
  }
}

/** A matcher of a FileChanged hook is a list of file names (`.envrc|.env`) relative to the working folder. */
function fileNamesFromMatchers(matchers: readonly string[]): string[] {
  const names = new Set<string>();
  for (const matcher of matchers) {
    for (const raw of matcher.split("|")) {
      const name = raw.trim();
      if (!name || name === "*" || /[*?^$()[\]{}\\\0]/u.test(name) || name.includes("..")) continue;
      names.add(name);
    }
  }
  return [...names].slice(0, RUNTIME_HOOK_WATCH_MAX_FILES);
}

export class RuntimeHookWatchers {
  private readonly targets = new Map<string, Target>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private knownFolders: Set<string> | undefined;
  private stopped = false;

  constructor(private readonly runtime: AgentRuntimeInternal) {}

  /** Brings the watched set in line with the configured hooks and the working folder. */
  async sync(): Promise<void> {
    if (this.stopped) return;
    const runner = this.runtime.hookRunner;
    const wanted = new Map<string, Pick<Target, "kind">>();
    if (runner?.matchersFor) {
      const cwd = this.runtime.workingDirectory;
      for (const name of fileNamesFromMatchers(runner.matchersFor(HookEventName.FileChanged))) {
        const path = isAbsolute(name) ? name : resolve(cwd, name);
        wanted.set(path, { kind: "file" });
      }
      if (runner.matchersFor(HookEventName.ConfigChange).length > 0) {
        const files = this.runtime.config.settingsFiles;
        if (files?.user) wanted.set(resolve(files.user), { kind: "user_settings" });
        if (files?.project) wanted.set(resolve(files.project), { kind: "project_settings" });
      }
    }
    for (const [path] of this.targets) {
      if (!wanted.has(path)) this.targets.delete(path);
    }
    for (const [path, { kind }] of wanted) {
      if (this.targets.has(path)) continue;
      this.targets.set(path, { path, kind, ...(await signatureOf(path)) });
    }
    this.refreshWatchers();
    await this.syncFolders();
  }

  private refreshWatchers(): void {
    const dirs = new Set([...this.targets.keys()].map((path) => dirname(path)));
    for (const [dir, watcher] of this.watchers) {
      if (!dirs.has(dir)) {
        watcher.close();
        this.watchers.delete(dir);
      }
    }
    for (const dir of dirs) {
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, { persistent: false }, (_event, filename) => {
          if (typeof filename === "string") this.schedule(resolve(dir, filename));
        });
        watcher.on("error", () => {
          watcher.close();
          this.watchers.delete(dir);
        });
        this.watchers.set(dir, watcher);
      } catch {
        // A folder that does not exist yet or cannot be watched: retried at the next turn.
      }
    }
  }

  private schedule(path: string): void {
    if (this.stopped || !this.targets.has(path)) return;
    clearTimeout(this.timers.get(path));
    const timer = setTimeout(() => {
      this.timers.delete(path);
      void this.check(path);
    }, RUNTIME_HOOK_WATCH_SETTLE_MS);
    timer.unref?.();
    this.timers.set(path, timer);
  }

  private async check(path: string): Promise<void> {
    const target = this.targets.get(path);
    if (!target || this.stopped) return;
    const now = await signatureOf(path);
    if (now.present === target.present && now.signature === target.signature) return;
    const event = !target.present ? "add" : !now.present ? "unlink" : "change";
    target.present = now.present;
    target.signature = now.signature;
    if (target.kind === "file") {
      void startRuntimeEventHook(
        this.runtime,
        { hookEventName: HookEventName.FileChanged, filePath: path, event },
        { matchValue: basename(path) },
      );
    } else {
      void startRuntimeEventHook(
        this.runtime,
        { hookEventName: HookEventName.ConfigChange, source: target.kind, filePath: path },
        { matchValue: target.kind },
      );
    }
  }

  /** WorkspaceFolderAdded: a project folder the task did not have before. The first read only records. */
  private async syncFolders(): Promise<void> {
    if (!this.runtime.hookRunner?.matchersFor?.(HookEventName.WorkspaceFolderAdded).length) return;
    const folders = new Set(await resolveRuntimeProjectFolders(this.runtime));
    const known = this.knownFolders;
    this.knownFolders = folders;
    if (!known) return;
    for (const folder of folders) {
      if (known.has(folder)) continue;
      void startRuntimeEventHook(this.runtime, {
        hookEventName: HookEventName.WorkspaceFolderAdded,
        folderPath: folder,
      });
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const watcher of this.watchers.values()) watcher.close();
    this.timers.clear();
    this.watchers.clear();
    this.targets.clear();
  }
}

/** Starts the task's watchers on first use and refreshes them; a failure never fails the turn. */
export async function syncRuntimeHookWatchers(runtime: AgentRuntimeInternal): Promise<void> {
  if (runtime.shuttingDown || runtime.config.taskType === "subagent_child") return;
  try {
    runtime.hookWatchers ??= new RuntimeHookWatchers(runtime);
    await runtime.hookWatchers.sync();
  } catch (error) {
    runtime.logger?.warn("Hook watcher refresh failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "hook.watchers.failed",
      module: "core.hooks",
    });
  }
}

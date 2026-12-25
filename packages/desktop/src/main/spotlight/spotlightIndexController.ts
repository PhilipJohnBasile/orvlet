// The opt-in Spotlight index of recent task titles (specs/shortcuts-and-spotlight.md, "Spotlight").
// Main owns the switch, the ledger of what it indexed and the helper; windows report what they
// already show. Electron-free: the helper is behind `SpotlightIndexTransport`, so tests never
// touch the real Spotlight index.
//
// Event order: a report (or the switch) → plan against the ledger → helper `index`/`delete` →
// ledger written. The ledger holds task ids, their project key and a hash of the indexed text,
// never titles. A failed helper call leaves the ledger unchanged, so the next report retries.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import {
  SPOTLIGHT_CONTENT_PREFIXES,
  SPOTLIGHT_ITEM_PREFIX,
  SPOTLIGHT_MAX_ITEMS,
  spotlightConfigSchema,
  spotlightContentItemId,
  spotlightItemId,
  spotlightTaskReportSchema,
  type SpotlightContentScope,
  type SpotlightProjectReport,
  type SpotlightState,
} from "@orvlet/shared/shortcuts-spotlight";

export interface SpotlightIndexItem {
  /** A fixed Orvlet category prefix followed by its source identifier. */
  id: string;
  title: string;
  projectName: string;
  updatedAt?: number;
}

/** The helper, or a test double. Each call resolves once the index accepted it. */
export interface SpotlightIndexTransport {
  readonly available: boolean;
  index(items: SpotlightIndexItem[], scope?: SpotlightContentScope): Promise<void>;
  remove(ids: string[], scope?: SpotlightContentScope): Promise<void>;
  removeAll(scope?: SpotlightContentScope): Promise<void>;
}

interface LedgerEntry {
  project: string;
  hash: string;
}

interface Ledger {
  version: 1;
  items: Record<string, LedgerEntry>;
}

export interface SpotlightPlan {
  index: SpotlightIndexItem[];
  remove: string[];
  ledger: Ledger;
}

const EMPTY_LEDGER: Ledger = { version: 1, items: {} };
const CONTENT_SCOPES = Object.keys(SPOTLIGHT_CONTENT_PREFIXES) as SpotlightContentScope[];
const INDEX_SCOPES = [...CONTENT_SCOPES, undefined];

function scopePrefix(scope?: SpotlightContentScope): string {
  return scope ? SPOTLIGHT_CONTENT_PREFIXES[scope] : SPOTLIGHT_ITEM_PREFIX;
}

function isRemoteContentWorkspaceKey(workspaceKey: string): boolean {
  const trimmed = workspaceKey.trim();
  return trimmed.startsWith("remote:") || isRemoteWorkspaceIdentity(trimmed);
}

function hashItem(item: SpotlightIndexItem): string {
  return createHash("sha256").update(`${item.title}\u0000${item.projectName}`).digest("hex").slice(0, 16);
}

/**
 * Plans one report (pure). For each reported project, the window's list is complete: indexed tasks
 * of that project that another live window does not still report are removed; new or changed
 * titles are indexed. The total stays at most SPOTLIGHT_MAX_ITEMS (the oldest reported items are
 * left out).
 */
export function planSpotlightReport(
  ledger: Ledger,
  projects: readonly SpotlightProjectReport[],
  stillReportedElsewhere: (project: string, taskId: string) => boolean,
  scope?: SpotlightContentScope,
): SpotlightPlan {
  const next: Ledger = { version: 1, items: { ...ledger.items } };
  const index: SpotlightIndexItem[] = [];
  const remove: string[] = [];
  const prefix = scopePrefix(scope);
  const makeId = scope ? (id: string) => spotlightContentItemId(scope, id) : spotlightItemId;
  let indexedCount = Object.keys(next.items).filter((id) => id.startsWith(prefix)).length;
  for (const project of projects) {
    const reported = new Set(project.tasks.map((task) => makeId(task.taskId)));
    for (const [id, entry] of Object.entries(next.items)) {
      if (!id.startsWith(prefix) || entry.project !== project.workspaceKey || reported.has(id)) continue;
      const taskId = id.slice(prefix.length);
      if (stillReportedElsewhere(project.workspaceKey, taskId)) continue;
      remove.push(id);
      delete next.items[id];
      indexedCount -= 1;
    }
    for (const task of project.tasks) {
      const item: SpotlightIndexItem = {
        id: makeId(task.taskId),
        title: task.title.trim() || (scope ? "Untitled" : "Untitled task"),
        projectName: project.projectName,
        ...(task.updatedAt !== undefined ? { updatedAt: task.updatedAt } : {}),
      };
      const hash = hashItem(item);
      const known = next.items[item.id];
      if (known && known.hash === hash && known.project === project.workspaceKey) continue;
      if (!known) {
        if (indexedCount >= SPOTLIGHT_MAX_ITEMS) continue;
        indexedCount += 1;
      }
      index.push(item);
      next.items[item.id] = { project: project.workspaceKey, hash };
    }
  }
  return { index, remove, ledger: next };
}

export interface SpotlightIndexControllerDeps {
  /** `{home}/.orvlet/v2/spotlight.json`: `{ "version": 1, "enabled": boolean }`. */
  settingsPath: string;
  /** `{home}/.orvlet/v2/spotlight-index.json`: the ledger (ids, project keys, hashes). */
  ledgerPath: string;
  transport: SpotlightIndexTransport;
  onStateChanged(state: SpotlightState): void;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

export class SpotlightIndexController {
  private enabled = false;
  private includeContent = false;
  private contentRevision = 0;
  private ledger: Ledger = EMPTY_LEDGER;
  private error: string | undefined;
  /** The last report of each window, per scope and source key. */
  private readonly reports = new Map<number, Map<string, Set<string>>>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SpotlightIndexControllerDeps) {}

  async initialize(): Promise<void> {
    const settings = await this.readConfig();
    this.enabled = settings.enabled;
    this.includeContent = this.enabled && settings.includeContent === true;
    this.ledger = await this.readLedger();
    const staleScopes = this.enabled ? (this.includeContent ? [] : CONTENT_SCOPES) : INDEX_SCOPES;
    const indexed = staleScopes.filter((scope) => this.itemCount(scope) > 0);
    if (indexed.length > 0) await this.enqueue(() => this.clearIndexes(indexed));
  }

  getState(): SpotlightState {
    return {
      available: this.deps.transport.available,
      enabled: this.enabled,
      ...(this.includeContent ? { includeContent: true } : {}),
      indexedCount: this.itemCount(),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async configure(raw: unknown): Promise<SpotlightState> {
    const config = spotlightConfigSchema.parse(raw);
    await this.enqueue(async () => {
      if (config.enabled && !this.deps.transport.available) {
        throw new Error("Spotlight indexing is not available in this installation.");
      }
      const wasIncludingContent = this.includeContent;
      const includeContent = config.enabled && (config.includeContent ?? this.includeContent);
      await this.writeJson(this.deps.settingsPath, { version: 1, enabled: config.enabled, includeContent });
      this.enabled = config.enabled;
      this.includeContent = includeContent;
      if (includeContent !== wasIncludingContent) this.contentRevision += 1;
      const removals: Array<SpotlightContentScope | undefined> = [];
      if (!this.enabled) this.reports.clear();
      if (!includeContent) {
        for (const scope of CONTENT_SCOPES) {
          const prefix = scopePrefix(scope);
          for (const report of this.reports.values()) {
            for (const key of report.keys()) if (key.startsWith(prefix)) report.delete(key);
          }
          if (wasIncludingContent || this.itemCount(scope) > 0) removals.push(scope);
        }
      }
      if (!this.enabled) removals.push(undefined);
      if (removals.length > 0) await this.clearIndexes(removals);
    });
    this.publish();
    return this.getState();
  }

  /** A window's projection; content is considered only after its separate opt-in. */
  async report(windowId: number, raw: unknown): Promise<void> {
    if (!this.enabled) return;
    const parsed = spotlightTaskReportSchema.safeParse(raw);
    if (!parsed.success) {
      this.deps.logger.warn("[spotlight] invalid report ignored");
      return;
    }
    const contentRevision = this.contentRevision;
    const windowReports = this.reports.get(windowId) ?? new Map<string, Set<string>>();
    const scopes: Array<[scope: SpotlightContentScope | undefined, projects: SpotlightProjectReport[]]> = [
      [undefined, parsed.data.projects],
    ];
    if (this.includeContent && parsed.data.content) {
      for (const scope of CONTENT_SCOPES) {
        const projects = parsed.data.content[scope]?.filter(
          (project) => !isRemoteContentWorkspaceKey(project.workspaceKey),
        );
        if (projects && projects.length > 0) scopes.push([scope, projects]);
      }
    }
    for (const [scope, projects] of scopes) {
      for (const project of projects) {
        windowReports.set(scopePrefix(scope) + project.workspaceKey, new Set(project.tasks.map((item) => item.taskId)));
      }
    }
    this.reports.set(windowId, windowReports);
    await this.enqueue(async () => {
      if (!this.enabled) return;
      for (const [scope, projects] of scopes) {
        if (scope && (!this.includeContent || this.contentRevision !== contentRevision)) continue;
        const plan = planSpotlightReport(this.ledger, projects, (project, taskId) =>
          [...this.reports.entries()].some(([otherWindow, byProject]) =>
            otherWindow !== windowId && byProject.get(scopePrefix(scope) + project)?.has(taskId) === true,
          ), scope);
        await this.apply(plan, scope);
      }
    });
  }

  /** Delete All Data clears each native domain, including entries left by a failed ledger write. */
  async removeEverything(): Promise<void> {
    await this.enqueue(async () => {
      this.enabled = false;
      this.includeContent = false;
      this.contentRevision += 1;
      this.reports.clear();
      await this.clearIndexes(INDEX_SCOPES);
    });
  }

  /** A closed window's reports stop counting; its items stay until a report or the switch removes them. */
  forgetWindow(windowId: number): void {
    this.reports.delete(windowId);
  }

  private async apply(plan: SpotlightPlan, scope?: SpotlightContentScope): Promise<void> {
    if (plan.index.length === 0 && plan.remove.length === 0) return;
    try {
      if (plan.remove.length > 0) await this.deps.transport.remove(plan.remove, scope);
      if (plan.index.length > 0) await this.deps.transport.index(plan.index, scope);
      this.ledger = plan.ledger;
      await this.writeLedger();
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message.slice(0, 300) : "Spotlight did not accept the change.";
      this.deps.logger.warn("[spotlight] index update failed", this.error);
    }
    this.publish();
  }

  private itemCount(scope?: SpotlightContentScope): number {
    return Object.keys(this.ledger.items).filter((id) => id.startsWith(scopePrefix(scope))).length;
  }

  private async clearIndexes(scopes: readonly (SpotlightContentScope | undefined)[]): Promise<void> {
    let error: string | undefined;
    for (const scope of scopes) {
      this.error = undefined;
      await this.clearIndex(scope);
      error ??= this.error;
    }
    this.error = error;
  }

  private async clearIndex(scope?: SpotlightContentScope): Promise<void> {
    if (!this.deps.transport.available) {
      // Nothing can remove the items without the helper; keep the ledger so a later run can.
      if (this.itemCount(scope) > 0) this.error = "Spotlight items could not be removed: the helper is missing.";
      return;
    }
    try {
      await this.deps.transport.removeAll(scope);
      const items = Object.fromEntries(Object.entries(this.ledger.items).filter(([id]) => !id.startsWith(scopePrefix(scope))));
      this.ledger = { version: 1, items };
      if (Object.keys(items).length > 0) await this.writeLedger();
      else await rm(this.deps.ledgerPath, { force: true });
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message.slice(0, 300) : "Spotlight items could not be removed.";
      this.deps.logger.warn("[spotlight] removing all items failed", this.error);
    }
  }

  private publish(): void {
    this.deps.onStateChanged(this.getState());
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.queue.then(step, step);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async readConfig(): Promise<{ enabled: boolean; includeContent?: boolean }> {
    try {
      const stored = JSON.parse(await readFile(this.deps.settingsPath, "utf8"));
      const { version, enabled, includeContent } = stored as Record<string, unknown>;
      const parsed = spotlightConfigSchema.safeParse({ enabled, includeContent });
      if (version === 1 && parsed.success) return parsed.data;
    } catch {
      // Missing and invalid settings leave the index disabled.
    }
    return { enabled: false };
  }

  private async readLedger(): Promise<Ledger> {
    try {
      const stored = JSON.parse(await readFile(this.deps.ledgerPath, "utf8")) as Partial<Ledger>;
      if (stored.version !== 1 || typeof stored.items !== "object" || stored.items === null) return EMPTY_LEDGER;
      const items: Record<string, LedgerEntry> = {};
      for (const [id, entry] of Object.entries(stored.items)) {
        if (typeof entry?.project === "string" && typeof entry.hash === "string" && INDEX_SCOPES.some((scope) => id.startsWith(scopePrefix(scope)))) {
          items[id] = { project: entry.project, hash: entry.hash };
        }
      }
      return { version: 1, items };
    } catch {
      return EMPTY_LEDGER;
    }
  }

  private async writeLedger(): Promise<void> {
    await this.writeJson(this.deps.ledgerPath, this.ledger);
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporary, path).catch(async (error: unknown) => {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    });
  }
}

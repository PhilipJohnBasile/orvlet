// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bidirectional thread↔issue link persistence and per-project standalone tracker bindings
// (specs/unified-issues-hub.md). Workspace partitions are keyed by `workspaceIdentity?.trim() || workspacePath`.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  THREAD_ISSUES_MAX_PER_TASK,
  canonicalIssueKey,
  issueLinkedThreadSchema,
  issueProjectWorkspaceKey,
  standaloneTrackerProjectBindingSchema,
  threadIssueKeysEqual,
  threadIssueLinkSchema,
  type IssueLinkedThread,
  type StandaloneTrackerProjectBinding,
  type ThreadIssueLink,
  type ThreadIssueLinkKey,
} from "@orvlet/shared/unified-issues";
import { z } from "zod";
import { getOrvletDataRootDir } from "../paths.js";

const workspaceLinksFileSchema = z
  .object({
    version: z.literal(1),
    tasks: z.record(z.string(), z.array(threadIssueLinkSchema).max(THREAD_ISSUES_MAX_PER_TASK)),
  })
  .strict();

const reverseIndexFileSchema = z
  .object({
    version: z.literal(1),
    issues: z.record(z.string(), z.array(issueLinkedThreadSchema)),
  })
  .strict();

const bindingsFileSchema = z
  .object({
    version: z.literal(1),
    bindings: z.record(z.string(), standaloneTrackerProjectBindingSchema),
  })
  .strict();

type WorkspaceLinksFile = z.infer<typeof workspaceLinksFileSchema>;
type ReverseIndexFile = z.infer<typeof reverseIndexFileSchema>;
type BindingsFile = z.infer<typeof bindingsFileSchema>;

export interface ThreadIssuesStore {
  listTaskIssues(target: { workspacePath: string; workspaceIdentity?: string; taskId: string }): Promise<ThreadIssueLink[]>;
  listIssueThreads(key: ThreadIssueLinkKey): Promise<IssueLinkedThread[]>;
  link(link: ThreadIssueLink): Promise<{ link: ThreadIssueLink; alreadyLinked: boolean }>;
  unlink(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    key: ThreadIssueLinkKey;
  }): Promise<{ wasLinked: boolean; removed?: ThreadIssueLink }>;
}

export interface ProjectTrackerBindingsStore {
  list(): Promise<StandaloneTrackerProjectBinding[]>;
  get(projectId: string): Promise<StandaloneTrackerProjectBinding | null>;
  set(
    projectId: string,
    binding: { tracker: "linear"; scope: string; additionalScopes?: string[] } | null,
    target?: { workspaceKey: string; allowLegacy: boolean },
  ): Promise<StandaloneTrackerProjectBinding | null>;
  removeTracker(tracker: "linear"): Promise<void>;
}

function sameThreadRef(
  a: { taskId: string; workspacePath: string; workspaceIdentity?: string },
  b: { taskId: string; workspacePath: string; workspaceIdentity?: string },
): boolean {
  return a.taskId === b.taskId && issueProjectWorkspaceKey(a) === issueProjectWorkspaceKey(b);
}

function toLinkedThread(link: ThreadIssueLink): IssueLinkedThread {
  return {
    taskId: link.taskId,
    taskTitle: link.taskTitle?.trim() || link.taskId,
    projectId: link.projectId,
    workspacePath: link.workspacePath,
    ...(link.workspaceIdentity ? { workspaceIdentity: link.workspaceIdentity } : {}),
    source: link.source,
    linkedAt: link.linkedAt,
  };
}

export function createMemoryThreadIssuesStore(): ThreadIssuesStore {
  const byWorkspace = new Map<string, Map<string, ThreadIssueLink[]>>();
  const byIssue = new Map<string, IssueLinkedThread[]>();

  return {
    async listTaskIssues(target) {
      const wsKey = issueProjectWorkspaceKey(target);
      return structuredClone(byWorkspace.get(wsKey)?.get(target.taskId) ?? []);
    },
    async listIssueThreads(key) {
      return structuredClone(byIssue.get(canonicalIssueKey(key)) ?? []).sort(
        (a, b) => b.linkedAt - a.linkedAt || a.taskId.localeCompare(b.taskId),
      );
    },
    async link(raw) {
      const parsed = threadIssueLinkSchema.parse(raw);
      const wsKey = issueProjectWorkspaceKey(parsed);
      let tasks = byWorkspace.get(wsKey);
      if (!tasks) {
        tasks = new Map();
        byWorkspace.set(wsKey, tasks);
      }
      const list = tasks.get(parsed.taskId) ?? [];
      const existing = list.find((item) => threadIssueKeysEqual(item, parsed));
      if (existing) return { link: structuredClone(existing), alreadyLinked: true };
      if (list.length >= THREAD_ISSUES_MAX_PER_TASK) {
        throw new Error(`A task can link at most ${THREAD_ISSUES_MAX_PER_TASK} issues.`);
      }
      const nextList = [...list, parsed];
      tasks.set(parsed.taskId, nextList);

      const issueKey = canonicalIssueKey(parsed);
      const threads = (byIssue.get(issueKey) ?? []).filter((entry) => !sameThreadRef(entry, parsed));
      threads.push(toLinkedThread(parsed));
      byIssue.set(issueKey, threads);
      return { link: structuredClone(parsed), alreadyLinked: false };
    },
    async unlink(target) {
      const wsKey = issueProjectWorkspaceKey(target);
      const tasks = byWorkspace.get(wsKey);
      const list = tasks?.get(target.taskId) ?? [];
      const existing = list.find((item) => threadIssueKeysEqual(item, target.key));
      if (!existing) return { wasLinked: false };
      tasks?.set(
        target.taskId,
        list.filter((item) => !threadIssueKeysEqual(item, target.key)),
      );
      const issueKey = canonicalIssueKey(target.key);
      const remaining = (byIssue.get(issueKey) ?? []).filter((entry) => !sameThreadRef(entry, target));
      if (remaining.length === 0) byIssue.delete(issueKey);
      else byIssue.set(issueKey, remaining);
      return { wasLinked: true, removed: structuredClone(existing) };
    },
  };
}

export function createFileThreadIssuesStore(
  options: { dataRoot?: () => string } = {},
): ThreadIssuesStore {
  const dataRoot = options.dataRoot ?? getOrvletDataRootDir;
  const baseDir = () => join(dataRoot(), "thread-issues", "v1");
  const workspaceFile = (target: { workspacePath: string; workspaceIdentity?: string }) => {
    const wsKey = issueProjectWorkspaceKey(target);
    const hash = createHash("sha256").update(wsKey).digest("hex");
    return join(baseDir(), `${hash}.json`);
  };
  const reverseFile = () => join(baseDir(), "reverse-index.json");
  const storeLock = () => join(baseDir(), "store.lock");

  async function readWorkspace(path: string): Promise<WorkspaceLinksFile> {
    try {
      return workspaceLinksFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: {} };
      throw new Error("Linked issues data is invalid; the original file was preserved.", { cause: error });
    }
  }

  async function readReverse(): Promise<ReverseIndexFile> {
    try {
      return reverseIndexFileSchema.parse(JSON.parse(await readFile(reverseFile(), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, issues: {} };
      throw new Error("Reverse issue link index is invalid; the original file was preserved.", { cause: error });
    }
  }

  return {
    async listTaskIssues(target) {
      const record = await readWorkspace(workspaceFile(target));
      return record.tasks[target.taskId] ?? [];
    },
    async listIssueThreads(key) {
      const reverse = await readReverse();
      return [...(reverse.issues[canonicalIssueKey(key)] ?? [])].sort(
        (a, b) => b.linkedAt - a.linkedAt || a.taskId.localeCompare(b.taskId),
      );
    },
    async link(raw) {
      const parsed = threadIssueLinkSchema.parse(raw);
      return withFileLock(storeLock(), async () => {
        const wsPath = workspaceFile(parsed);
        const wsRecord = await readWorkspace(wsPath);
        const list = wsRecord.tasks[parsed.taskId] ?? [];
        const existing = list.find((item) => threadIssueKeysEqual(item, parsed));
        if (existing) return { link: existing, alreadyLinked: true };
        if (list.length >= THREAD_ISSUES_MAX_PER_TASK) {
          throw new Error(`A task can link at most ${THREAD_ISSUES_MAX_PER_TASK} issues.`);
        }
        wsRecord.tasks[parsed.taskId] = [...list, parsed];
        await atomicWritePrivateTextFile(wsPath, `${JSON.stringify(wsRecord, null, 2)}\n`);

        const reverse = await readReverse();
        const issueKey = canonicalIssueKey(parsed);
        const threads = (reverse.issues[issueKey] ?? []).filter((entry) => !sameThreadRef(entry, parsed));
        threads.push(toLinkedThread(parsed));
        reverse.issues[issueKey] = threads;
        await atomicWritePrivateTextFile(reverseFile(), `${JSON.stringify(reverse, null, 2)}\n`);
        return { link: parsed, alreadyLinked: false };
      });
    },
    async unlink(target) {
      return withFileLock(storeLock(), async () => {
        const wsPath = workspaceFile(target);
        const wsRecord = await readWorkspace(wsPath);
        const list = wsRecord.tasks[target.taskId] ?? [];
        const existing = list.find((item) => threadIssueKeysEqual(item, target.key));
        if (!existing) return { wasLinked: false };
        const nextList = list.filter((item) => !threadIssueKeysEqual(item, target.key));
        if (nextList.length === 0) delete wsRecord.tasks[target.taskId];
        else wsRecord.tasks[target.taskId] = nextList;
        await atomicWritePrivateTextFile(wsPath, `${JSON.stringify(wsRecord, null, 2)}\n`);

        const reverse = await readReverse();
        const issueKey = canonicalIssueKey(target.key);
        const remaining = (reverse.issues[issueKey] ?? []).filter((entry) => !sameThreadRef(entry, target));
        if (remaining.length === 0) delete reverse.issues[issueKey];
        else reverse.issues[issueKey] = remaining;
        await atomicWritePrivateTextFile(reverseFile(), `${JSON.stringify(reverse, null, 2)}\n`);
        return { wasLinked: true, removed: existing };
      });
    },
  };
}

export function createMemoryProjectTrackerBindingsStore(
  initial: readonly StandaloneTrackerProjectBinding[] = [],
  now: () => number = Date.now,
): ProjectTrackerBindingsStore {
  const byProject = new Map(initial.map((entry) => [entry.workspaceKey ?? entry.projectId, structuredClone(entry)]));
  return {
    async list() {
      return [...byProject.values()].map((entry) => structuredClone(entry));
    },
    async get(projectId) {
      const found = byProject.get(projectId);
      return found ? structuredClone(found) : null;
    },
    async set(projectId, binding, target) {
      if (binding === null) {
        byProject.delete(target?.workspaceKey ?? projectId);
        if (target?.allowLegacy && !byProject.get(projectId)?.workspaceKey) byProject.delete(projectId);
        return null;
      }
      const next = standaloneTrackerProjectBindingSchema.parse({
        projectId,
        tracker: binding.tracker,
        scope: binding.scope.trim().toUpperCase(),
        ...(binding.additionalScopes ? { additionalScopes: binding.additionalScopes.map((scope) => scope.trim().toUpperCase()) } : {}),
        ...(target ? { workspaceKey: target.workspaceKey } : {}),
        updatedAt: new Date(now()).toISOString(),
      });
      byProject.set(next.workspaceKey ?? projectId, next);
      return structuredClone(next);
    },
    async removeTracker(tracker) {
      for (const [projectId, entry] of [...byProject.entries()]) {
        if (entry.tracker === tracker) byProject.delete(projectId);
      }
    },
  };
}

export function createFileProjectTrackerBindingsStore(
  options: { dataRoot?: () => string; now?: () => number } = {},
): ProjectTrackerBindingsStore {
  const dataRoot = options.dataRoot ?? getOrvletDataRootDir;
  const now = options.now ?? Date.now;
  const filePath = () => join(dataRoot(), "issue-tracker-bindings", "v1", "bindings.json");

  async function readFileRecord(): Promise<BindingsFile> {
    try {
      return bindingsFileSchema.parse(JSON.parse(await readFile(filePath(), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, bindings: {} };
      throw new Error("Project tracker bindings file is invalid; the original file was preserved.", { cause: error });
    }
  }

  return {
    async list() {
      return Object.values((await readFileRecord()).bindings);
    },
    async get(projectId) {
      return (await readFileRecord()).bindings[projectId] ?? null;
    },
    async set(projectId, binding, target) {
      return withFileLock(`${filePath()}.lock`, async () => {
        const record = await readFileRecord();
        if (binding === null) {
          delete record.bindings[target?.workspaceKey ?? projectId];
          if (target?.allowLegacy && !record.bindings[projectId]?.workspaceKey) delete record.bindings[projectId];
          await atomicWritePrivateTextFile(filePath(), `${JSON.stringify(record, null, 2)}\n`);
          return null;
        }
        const next = standaloneTrackerProjectBindingSchema.parse({
          projectId,
          tracker: binding.tracker,
          scope: binding.scope.trim().toUpperCase(),
          ...(binding.additionalScopes ? { additionalScopes: binding.additionalScopes.map((scope) => scope.trim().toUpperCase()) } : {}),
          ...(target ? { workspaceKey: target.workspaceKey } : {}),
          updatedAt: new Date(now()).toISOString(),
        });
        record.bindings[next.workspaceKey ?? projectId] = next;
        await atomicWritePrivateTextFile(filePath(), `${JSON.stringify(record, null, 2)}\n`);
        return next;
      });
    },
    async removeTracker(tracker) {
      await withFileLock(`${filePath()}.lock`, async () => {
        const record = await readFileRecord();
        let changed = false;
        for (const [projectId, entry] of Object.entries(record.bindings)) {
          if (entry.tracker === tracker) {
            delete record.bindings[projectId];
            changed = true;
          }
        }
        if (changed) {
          await atomicWritePrivateTextFile(filePath(), `${JSON.stringify(record, null, 2)}\n`);
        }
      });
    },
  };
}

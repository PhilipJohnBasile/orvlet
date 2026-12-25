// Host side of Settings → Memory → Reorganize memory (specs/memory-reorganize.md, "Host and
// Settings"): one background job per project, the task picker, accept, discard and cancel.
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelSelection } from "@orvlet/shared";
import type {
  MemoryReorganizeJobState,
  MemoryReorganizeTarget,
  MemoryReorganizeTaskOption,
} from "./memory.js";
import {
  acceptReorganizeCandidate,
  discardReorganizeCandidate,
  REORGANIZE_MAX_TASKS,
  runMemoryReorganizeJob,
  type ReorganizeCandidate,
} from "./memoryReorganize.js";
import {
  createWorkspaceCompletion,
  listProjectTasks,
  projectKey,
  projectMemoryDir,
  readMemoryExclusions,
  readTaskMessages,
  taskConversationText,
  type HistoryAgent,
} from "./projectHistoryHost.js";

const TASK_PICKER_LIMIT = 100;

interface RunningJob {
  state: MemoryReorganizeJobState;
  abort: AbortController;
}

export interface MemoryReorganizeHost {
  listReorganizeTasks(target: MemoryReorganizeTarget): Promise<MemoryReorganizeTaskOption[]>;
  startMemoryReorganize(params: MemoryReorganizeTarget & { taskIds: string[]; instructions?: string }): Promise<MemoryReorganizeJobState>;
  getMemoryReorganize(target: MemoryReorganizeTarget): Promise<MemoryReorganizeJobState | null>;
  cancelMemoryReorganize(target: MemoryReorganizeTarget): Promise<void>;
  acceptMemoryReorganize(
    params: MemoryReorganizeTarget & { jobId: string; entryIds: string[] | "all" },
  ): Promise<{ written: string[]; archived: string[] }>;
  discardMemoryReorganize(params: MemoryReorganizeTarget & { jobId: string }): Promise<void>;
}

/** The newest candidate left by an earlier job of this project (it survives a restart). */
async function newestCandidate(memoryDir: string): Promise<ReorganizeCandidate | null> {
  const dir = join(dirname(memoryDir), ".memory-candidates");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name));
  } catch {
    return null;
  }
  let newest: ReorganizeCandidate | null = null;
  for (const name of names) {
    try {
      const candidate = JSON.parse(await readFile(join(dir, name), "utf8")) as ReorganizeCandidate;
      if (!newest || candidate.createdAt > newest.createdAt) newest = candidate;
    } catch {
      // An unreadable candidate is not offered.
    }
  }
  return newest;
}

export function createMemoryReorganizeHost(deps: {
  agent: HistoryAgent;
  dataRoot: () => string;
  readSelection: () => Promise<ModelSelection | null | undefined>;
  now?: () => number;
}): MemoryReorganizeHost {
  const jobs = new Map<string, RunningJob>();
  const now = deps.now ?? Date.now;
  const memoryDirOf = (target: MemoryReorganizeTarget) => projectMemoryDir(deps.dataRoot(), target);

  async function listReorganizeTasks(target: MemoryReorganizeTarget): Promise<MemoryReorganizeTaskOption[]> {
    const [sessions, exclusions] = await Promise.all([
      listProjectTasks(deps.agent, target, TASK_PICKER_LIMIT),
      readMemoryExclusions(memoryDirOf(target)),
    ]);
    return sessions.map((session) => ({
      taskId: session.sessionId,
      title: session.title || "Untitled task",
      updatedAt: session.updatedAt,
      hidden: exclusions.taskIds.has(session.sessionId),
    }));
  }

  async function run(job: RunningJob, target: MemoryReorganizeTarget, taskIds: string[], titles: Map<string, string>, instructions?: string) {
    const memoryDir = memoryDirOf(target);
    const signal = job.abort.signal;
    try {
      const exclusions = await readMemoryExclusions(memoryDir);
      const tasks = [];
      for (const taskId of taskIds) {
        signal.throwIfAborted();
        const messages = await readTaskMessages(deps.agent, target, taskId);
        tasks.push({ taskId, title: titles.get(taskId) ?? "", text: taskConversationText(messages) });
      }
      signal.throwIfAborted();
      job.state = { ...job.state, status: "asking-model" };
      const complete = createWorkspaceCompletion({
        agent: deps.agent,
        target,
        readSelection: deps.readSelection,
        querySource: "memory-reorganize",
      });
      let model: string | undefined;
      const candidate = await runMemoryReorganizeJob({
        memoryDir,
        tasks,
        ...(instructions ? { instructions } : {}),
        excludedPhrases: exclusions.phrases,
        signal,
        now,
        complete: async (request) => {
          const result = await complete({ ...request, maxOutputTokens: 4_000 });
          model = `${result.selection.providerId}/${result.selection.modelId}`;
          return result.text;
        },
      });
      job.state = { ...job.state, status: "ready", candidate, ...(model ? { model } : {}) };
    } catch (error) {
      job.state = signal.aborted
        ? { ...job.state, status: "cancelled" }
        : { ...job.state, status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    listReorganizeTasks,
    async startMemoryReorganize(params) {
      const key = projectKey(params);
      const existing = jobs.get(key);
      if (existing && (existing.state.status === "reading" || existing.state.status === "asking-model")) {
        throw new Error("A reorganization of this project's memory is already running.");
      }
      const taskIds = [...new Set(params.taskIds)];
      if (taskIds.length === 0) throw new Error("Choose at least one saved task.");
      if (taskIds.length > REORGANIZE_MAX_TASKS) throw new Error(`Choose at most ${REORGANIZE_MAX_TASKS} tasks.`);
      const options = new Map((await listReorganizeTasks(params)).map((option) => [option.taskId, option]));
      for (const taskId of taskIds) {
        const option = options.get(taskId);
        if (!option) throw new Error("A chosen task is not a saved task of this project.");
        if (option.hidden) throw new Error(`"${option.title}" is hidden from memory and cannot be used.`);
      }
      const job: RunningJob = {
        abort: new AbortController(),
        state: { runId: randomUUID(), status: "reading", startedAt: now(), taskIds },
      };
      jobs.set(key, job);
      const titles = new Map([...options].map(([taskId, option]) => [taskId, option.title]));
      void run(job, params, taskIds, titles, params.instructions?.slice(0, 2_000));
      return job.state;
    },
    async getMemoryReorganize(target) {
      const job = jobs.get(projectKey(target));
      if (job && job.state.status !== "ready") return job.state;
      const candidate = await newestCandidate(memoryDirOf(target));
      if (!candidate) return job && job.state.status !== "ready" ? job.state : null;
      return { ...(job?.state ?? { runId: candidate.jobId, startedAt: candidate.createdAt, taskIds: candidate.taskIds }), status: "ready", candidate };
    },
    async cancelMemoryReorganize(target) {
      jobs.get(projectKey(target))?.abort.abort();
    },
    async acceptMemoryReorganize(params) {
      const result = await acceptReorganizeCandidate({ memoryDir: memoryDirOf(params), jobId: params.jobId, entryIds: params.entryIds });
      jobs.delete(projectKey(params));
      return result;
    },
    async discardMemoryReorganize(params) {
      await discardReorganizeCandidate(memoryDirOf(params), params.jobId);
      jobs.delete(projectKey(params));
    },
  };
}

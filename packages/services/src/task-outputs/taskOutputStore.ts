import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { resolveArtifactTaskKey } from "../artifacts/artifactStore.js";
import { deriveTaskOutputs, type MessageLike } from "./deriveTaskOutputs.js";
import type {
  ITaskOutputService,
  SaveTaskOutputsResult,
  TaskOutput,
  TaskOutputKind,
  TaskOutputSearchResult,
  TaskOutputsRecord,
} from "./taskOutputs.js";

/** `<root>/<workspaceHash>/<taskKey>.json` (specs/present-deliverables.md, "Storage"). */

const SAVE_LIMIT_BYTES = 100 * 1024 * 1024;
const SEARCH_LIMIT_MAX = 500;

const outputSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["file", "artifact", "image", "document", "link", "report", "diff"]),
    title: z.string(),
    path: z.string().optional(),
    url: z.string().optional(),
    description: z.string().optional(),
    action: z.enum(["created", "modified", "deleted"]).optional(),
    source: z.enum(["present", "write", "image", "document"]),
    toolCallId: z.string(),
    createdAt: z.number(),
  })
  .strict();

const fileSchema = z
  .object({
    version: z.literal(1),
    workspaceKey: z.string(),
    taskId: z.string(),
    title: z.string(),
    updatedAt: z.number(),
    outputs: z.array(outputSchema),
  })
  .strict();

type TaskOutputsFile = z.infer<typeof fileSchema>;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function workspaceOutputsKey(workspaceKey: string): string {
  if (typeof workspaceKey !== "string" || !workspaceKey.trim()) throw new Error("Workspace is missing");
  return sha256Hex(`workspace\0${workspaceKey.trim()}`).slice(0, 32);
}

/** Title words for a folder name: letters, digits and dashes only. */
export function outputFolderSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || "task";
}

function dateStamp(time: number): string {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function buildDeliverablesMarkdown(record: TaskOutputsRecord, copied: ReadonlySet<string>): string {
  const lines = [`# ${record.title || "Task"}`, "", `Saved by Orvlet on ${new Date().toISOString()}.`, ""];
  for (const output of record.outputs) {
    const target = output.path
      ? copied.has(output.path)
        ? `[${output.path}](${encodeURI(output.path)})`
        : `${output.path} (not copied)`
      : output.url
        ? `<${output.url}>`
        : "";
    const action = output.action ? ` (${output.action})` : "";
    lines.push(`- **${output.title.replace(/[*_`[\]]/g, "\\$&")}**${action}${target ? `: ${target}` : ""}`);
    if (output.description) lines.push(`  ${output.description.replace(/\n+/g, " ")}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface TaskOutputStore extends ITaskOutputService {
  /** Called by the task index syncer only. Returns false when nothing changed. */
  syncFromTranscript(params: {
    workspaceKey: string;
    workspacePath: string;
    taskId: string;
    title: string;
    messages: readonly MessageLike[];
  }): Promise<boolean>;
  removeTask(params: { workspaceKey: string; taskId: string }): Promise<void>;
}

export function createTaskOutputStore(options: {
  rootDir: string | (() => string);
  now?: () => number;
  onWarning?: (message: string) => void;
  /** Deleted tasks of the workspace (from the task index); their outputs are dropped from search and removed. */
  listDeletedTaskIds?: (workspaceKey: string) => Promise<string[]>;
  /** The task's scratch folder (specs/task-scratch.md); files written there are never outputs. */
  scratchDirFor?: (workspaceKey: string, taskId: string) => string;
}): TaskOutputStore {
  const now = options.now ?? Date.now;
  const warn = options.onWarning ?? (() => {});
  const rootDir = () => (typeof options.rootDir === "string" ? options.rootDir : options.rootDir());
  const workspaceDir = (workspaceKey: string) => join(rootDir(), workspaceOutputsKey(workspaceKey));
  const filePath = (workspaceKey: string, taskId: string) =>
    join(workspaceDir(workspaceKey), `${resolveArtifactTaskKey(taskId)}.json`);
  const queues = new Map<string, Promise<unknown>>();

  function serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, tail);
    void tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    return next;
  }

  async function readFileRecord(path: string): Promise<TaskOutputsFile | null> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return fileSchema.parse(JSON.parse(raw));
    } catch {
      const aside = `${path}.corrupt-${now()}`;
      warn(`Task outputs file ${path} is unreadable; set aside as ${aside}`);
      await rename(path, aside).catch(() => undefined);
      return null;
    }
  }

  async function writeFileRecord(path: string, value: TaskOutputsFile): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temp, path);
  }

  const toRecord = (file: TaskOutputsFile): TaskOutputsRecord => ({
    taskId: file.taskId,
    title: file.title,
    updatedAt: file.updatedAt,
    outputs: file.outputs as TaskOutput[],
  });

  async function listTaskOutputs(params: { workspaceKey: string; taskId: string }) {
    const file = await readFileRecord(filePath(params.workspaceKey, params.taskId));
    return file && file.workspaceKey === params.workspaceKey.trim() ? toRecord(file) : null;
  }

  return {
    listTaskOutputs,

    async syncFromTranscript(params) {
      const workspaceKey = params.workspaceKey.trim();
      const path = filePath(workspaceKey, params.taskId);
      return serial(path, async () => {
        const scratchDir = options.scratchDirFor?.(workspaceKey, params.taskId);
        const outputs = deriveTaskOutputs(params.messages, params.workspacePath, scratchDir ? { scratchDir } : {});
        const existing = await readFileRecord(path);
        if (outputs.length === 0 && !existing) return false;
        if (
          existing &&
          existing.title === params.title &&
          JSON.stringify(existing.outputs) === JSON.stringify(outputs)
        ) {
          return false;
        }
        await writeFileRecord(path, {
          version: 1,
          workspaceKey,
          taskId: params.taskId,
          title: params.title,
          updatedAt: now(),
          outputs,
        });
        return true;
      });
    },

    async removeTask(params) {
      const path = filePath(params.workspaceKey, params.taskId);
      await serial(path, () => rm(path, { force: true }));
    },

    async searchOutputs(params) {
      const workspaceKey = params.workspaceKey.trim();
      const limit = Math.max(1, Math.min(SEARCH_LIMIT_MAX, Math.floor(params.limit ?? 200)));
      const kinds = params.kinds && params.kinds.length > 0 ? new Set<TaskOutputKind>(params.kinds) : null;
      const words = (params.query ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 16);
      let names: string[];
      try {
        names = (await readdir(workspaceDir(workspaceKey))).filter((name) => name.endsWith(".json"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const deleted = new Set(
        options.listDeletedTaskIds
          ? await options.listDeletedTaskIds(workspaceKey).catch(() => [] as string[])
          : [],
      );
      const results: TaskOutputSearchResult[] = [];
      for (const name of names) {
        const path = join(workspaceDir(workspaceKey), name);
        const file = await readFileRecord(path);
        if (!file || file.workspaceKey !== workspaceKey) continue;
        if (deleted.has(file.taskId)) {
          await serial(path, () => rm(path, { force: true }));
          continue;
        }
        for (const output of file.outputs as TaskOutput[]) {
          if (kinds && !kinds.has(output.kind)) continue;
          if (words.length > 0) {
            const haystack = [output.title, output.path, output.url, output.description, file.title]
              .filter(Boolean)
              .join("\n")
              .toLowerCase();
            if (!words.every((word) => haystack.includes(word))) continue;
          }
          results.push({ ...output, taskId: file.taskId, taskTitle: file.title });
        }
      }
      results.sort((a, b) => b.createdAt - a.createdAt);
      return results.slice(0, limit);
    },

    async saveTaskOutputsToFolder(params): Promise<SaveTaskOutputsResult> {
      if (!isAbsolute(params.destination)) throw new Error("Choose a folder to save into");
      if (!isAbsolute(params.workspacePath)) throw new Error("Save to folder needs a local project");
      const record = await listTaskOutputs(params);
      if (!record) throw new Error("This task has no outputs yet");
      const destinationStat = await stat(params.destination).catch(() => null);
      if (!destinationStat?.isDirectory()) throw new Error("The chosen folder does not exist");
      const workspaceRoot = await realpath(params.workspacePath);
      const base = `${outputFolderSlug(record.title)}-${dateStamp(now())}`;
      let folder = join(params.destination, base);
      for (let attempt = 2; ; attempt += 1) {
        try {
          await mkdir(folder);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 999) throw error;
          folder = join(params.destination, `${base}-${attempt}`);
        }
      }
      const copied: string[] = [];
      const skipped: SaveTaskOutputsResult["skipped"] = [];
      let total = 0;
      for (const output of record.outputs) {
        if (!output.path || output.action === "deleted") continue;
        const source = resolve(workspaceRoot, output.path);
        let real: string;
        try {
          real = await realpath(source);
        } catch {
          skipped.push({ title: output.title, path: output.path, reason: "missing" });
          continue;
        }
        if (!isInside(workspaceRoot, real) || real === workspaceRoot) {
          skipped.push({ title: output.title, path: output.path, reason: "outside the project" });
          continue;
        }
        const info = await lstat(real);
        if (!info.isFile()) {
          skipped.push({ title: output.title, path: output.path, reason: "not a file" });
          continue;
        }
        if (total + info.size > SAVE_LIMIT_BYTES) {
          skipped.push({ title: output.title, path: output.path, reason: "over the 100 MiB limit" });
          continue;
        }
        const relativePath = relative(workspaceRoot, real);
        const target = join(folder, relativePath);
        if (!isInside(folder, target)) {
          skipped.push({ title: output.title, path: output.path, reason: "outside the project" });
          continue;
        }
        await mkdir(dirname(target), { recursive: true });
        await copyFile(real, target, constants.COPYFILE_EXCL);
        total += info.size;
        copied.push(relativePath.split(sep).join("/"));
      }
      const copiedSet = new Set(
        record.outputs
          .filter((output) => output.path && copied.includes(output.path.replace(/^\.\//, "")))
          .map((output) => output.path!),
      );
      const indexName = copied.includes("deliverables.md") ? "orvlet-deliverables.md" : "deliverables.md";
      await writeFile(join(folder, indexName), buildDeliverablesMarkdown(record, copiedSet), {
        flag: "wx",
      });
      return { folder, copied, skipped };
    },
  };
}

/**
 * Project-declared custom `worktreeLayout` and its Host-owned approvals (specs/multi-folder-projects.md,
 * "Configuring and approving a custom worktreeLayout"). The project file never approves itself; only the
 * Host's approvals file does, keyed by project key and bound to the exact command hash.
 */
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { checkTaskDirectory, pathInfo, readTaskFolderFile } from "./taskFolderSafety.js";
import { dirname, join } from "node:path";
import { z } from "zod";
import { getAppConfigDir } from "../paths.js";
import {
  computeWorktreeLayoutHash,
  createWorktreeLayoutApproval,
  worktreeLayoutCommandSpecSchema,
  type WorktreeLayoutConfig,
} from "@orvlet/shared/task-folders";

export const TASK_FOLDER_LAYOUT_FILE = join(".orvlet", "worktree-layout.json");
const MAX_LAYOUT_FILE_BYTES = 64 * 1024;
const APPROVALS_FILE_NAME = "task-folder-layout-approvals.json";

const projectLayoutFileSchema = z.strictObject({
  create: worktreeLayoutCommandSpecSchema,
  remove: worktreeLayoutCommandSpecSchema.optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
});
const approvalsFileSchema = z.strictObject({
  version: z.literal(1),
  approvals: z.record(z.string().min(1).max(4096), z.strictObject({
    commandHash: z.string().regex(/^[0-9a-f]{64}$/u),
    approvedAt: z.string().max(40),
  })),
});
type ApprovalsFile = z.infer<typeof approvalsFileSchema>;

export type ProjectLayoutRead =
  | { kind: "none" }
  | { kind: "error"; file: string; message: string }
  | { kind: "layout"; file: string; layout: WorktreeLayoutConfig; commandHash: string };

/** Reads `<projectRoot>/.orvlet/worktree-layout.json`; a file carrying `approval` is refused. */
export async function readProjectLayout(projectRoot: string): Promise<ProjectLayoutRead> {
  const file = join(projectRoot, TASK_FOLDER_LAYOUT_FILE);
  let raw: unknown;
  try {
    await checkTaskDirectory(projectRoot, dirname(file));
    if (!await pathInfo(file)) return { kind: "none" };
    raw = JSON.parse(await readTaskFolderFile(file, MAX_LAYOUT_FILE_BYTES));
  } catch {
    return { kind: "error", file, message: "The layout must be a regular JSON file of at most 64 KiB with no links." };
  }
  if (raw && typeof raw === "object" && "approval" in raw) {
    return { kind: "error", file, message: "The layout file cannot approve itself; remove \"approval\". Approve it in Orvlet instead." };
  }
  const parsed = projectLayoutFileSchema.safeParse(raw);
  if (!parsed.success) return { kind: "error", file, message: `The layout file is invalid: ${parsed.error.issues[0]?.message ?? "unknown error"}` };
  const layout: WorktreeLayoutConfig = { ...parsed.data, create: parsed.data.create };
  return { kind: "layout", file, layout, commandHash: computeWorktreeLayoutHash(layout) };
}

export function createTaskFolderLayoutApprovals(options: { filePath?: string } = {}) {
  const filePath = options.filePath ?? join(getAppConfigDir(), APPROVALS_FILE_NAME);
  async function load(): Promise<ApprovalsFile> {
    await checkTaskDirectory(dirname(filePath), dirname(filePath));
    if (!await pathInfo(filePath)) return { version: 1, approvals: {} };
    try {
      return approvalsFileSchema.parse(JSON.parse(await readTaskFolderFile(filePath, 8 * 1024 * 1024)));
    } catch {
      throw new Error("The task-folder approvals file is unreadable or invalid. No approvals were changed.");
    }
  }
  async function save(next: ApprovalsFile): Promise<void> {
    const text = `${JSON.stringify(approvalsFileSchema.parse(next), null, 2)}\n`;
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("The task-folder approvals file is full.");
    await atomicWritePrivateTextFile(filePath, text);
  }
  const serial = <T>(fn: () => Promise<T>): Promise<T> => withFileLock(filePath, fn);

  return {
    filePath,
    async approvedHash(projectKey: string): Promise<string | undefined> {
      return load().then((file) => file.approvals[projectKey]?.commandHash, () => undefined);
    },
    approve(projectKey: string, commandHash: string, now = new Date()): Promise<void> {
      return serial(async () => {
        const current = await load();
        await save({ version: 1, approvals: { ...current.approvals, [projectKey]: { commandHash, approvedAt: now.toISOString() } } });
      });
    },
    revoke(projectKey: string): Promise<void> {
      return serial(async () => {
        const current = await load();
        const { [projectKey]: _removed, ...rest } = current.approvals;
        await save({ version: 1, approvals: rest });
      });
    },
  };
}

/** The grant `runWorktreeLayout` checks, rebuilt from the Host's stored approval of this exact layout. */
export const layoutGrantFor = (layout: WorktreeLayoutConfig, approvedAt?: string) =>
  createWorktreeLayoutApproval(layout, { approvedBy: "host", ...(approvedAt ? { approvedAt } : {}) });

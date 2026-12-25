import { isAbsolute, relative, resolve, sep } from "node:path";
import { createPatch } from "diff";
import type { BashInput, BashOutput, FileSystemStatResult } from "@orvlet/contracts";
import { isOrvletPrivateStatePath } from "@orvlet/shared";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { findLatestReadFileState } from "../read-file-state.js";
import type { ToolExecutionContext } from "../types.js";
import { beginBashChangeDiscovery } from "./bash-change-discovery.js";

type Observation = NonNullable<BashOutput["fileObservations"]>;
type FileObservation = Observation["files"][number];
interface Snapshot { content: string; fileId: string }
interface Activity { ambiguous: boolean }
const activities = new Map<string, Set<Activity>>();
const MAX_BYTES = 32 * 1024;
function inside(root: string, path: string) { const part = relative(root, path); return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part); }
function unavailable(path: string, reason: string): FileObservation { return { path, status: "unavailable", reason }; }

/** Shares the existing Read executor and its derived cache; this helper never reads file bytes. */
export async function beginBashFileObservations(input: BashInput, context: ToolExecutionContext) {
  const key = resolve(context.workspaceRoot), active = activities.get(key) ?? new Set<Activity>();
  const activity: Activity = { ambiguous: active.size > 0 };
  for (const other of active) other.ambiguous = true;
  active.add(activity); activities.set(key, active);
  const startedAt = new Date().toISOString();
  const requested = [...new Set(input.diff_paths ?? [])];
  const before = new Map<string, Snapshot>(), failures = new Map<string, FileObservation>();
  let root: FileSystemStatResult | undefined;
  async function capture(path: string): Promise<Snapshot> {
    const fs = context.fileSystemPort, calls = context.nestedToolCalls, state = context.readFileState;
    if (!fs || !calls || !state || !calls.tools.some((tool) => tool.name === "Read")) throw new Error("Read capability is unavailable.");
    if (!inside(key, path) || isSecretFilePath(path) || isOrvletPrivateStatePath(path)) throw new Error("Only nonsecret workspace text files can be observed.");
    const currentRoot = await fs.stat({ path: key });
    if (!root) root = currentRoot;
    if (!root.realPath || !root.fileId || currentRoot.realPath !== root.realPath || currentRoot.fileId !== root.fileId) throw new Error("The workspace identity is unavailable or changed.");
    const expected = resolve(root.realPath, relative(key, path));
    const valid = (facts: FileSystemStatResult) => facts.kind === "file" && facts.fileId && facts.linkCount === 1
      && facts.realPath === expected && inside(root!.realPath!, expected) && !isSecretFilePath(expected)
      && !isOrvletPrivateStatePath(expected) && facts.sizeBytes <= MAX_BYTES;
    const facts = await fs.stat({ path });
    if (!valid(facts)) throw new Error("The path is missing, linked, private, nonregular or exceeds 32 KiB.");
    const readStarted = Date.now();
    // A cached earlier Read is never promoted to a fresh command baseline.
    for (const [cacheKey, entry] of state) if (resolve(entry.path) === path) state.delete(cacheKey);
    const read = await calls.call("Read", { file_path: path }, context.abortSignal);
    if (!read.ok) throw new Error("The separate Read request was denied or failed.");
    const entry = findLatestReadFileState(state, path), after = await fs.stat({ path });
    const finalRoot = await fs.stat({ path: key });
    if (!valid(after) || after.fileId !== facts.fileId || after.mtimeMs !== facts.mtimeMs || after.sizeBytes !== facts.sizeBytes
      || finalRoot.fileId !== root.fileId || finalRoot.realPath !== root.realPath) throw new Error("The path changed during the approved read.");
    if (!entry || entry.sourceTool !== "Read" || entry.readAt.getTime() < readStarted || entry.isPartialView
      || entry.offset !== undefined || entry.limit !== undefined || entry.content === undefined
      || entry.content.includes("\0") || Buffer.byteLength(entry.content, "utf8") !== after.sizeBytes
      || after.sizeBytes > MAX_BYTES)
      throw new Error("A fresh complete UTF-8/LF text snapshot was unavailable.");
    return { content: entry.content, fileId: after.fileId! };
  }
  const paths = requested.map((path) => resolve(context.workingDirectory, path));
  // Names of changed files from status metadata (no content), for every foreground command.
  const discovery = await beginBashChangeDiscovery(input, context);
  for (const path of paths) {
    try {
      if (input.run_in_background || input.dangerouslyDisableSandbox) throw new Error("Background or escaped commands do not produce file observations.");
      before.set(path, await capture(path));
    } catch (error) { failures.set(path, unavailable(path, error instanceof Error ? error.message.slice(0, 512) : "The snapshot was unavailable.")); }
  }
  let closed = false;
  function close() { if (closed) return; closed = true; active.delete(activity); if (active.size === 0 && activities.get(key) === active) activities.delete(key); }
  return {
    close,
    /** `settled`: the command ended on its own (any exit code), not cancelled, timed out or retried. */
    async finish(eligible: boolean, settled = eligible): Promise<Observation | undefined> {
      try {
        const discovered = await discovery.finish(settled, activity.ambiguous);
        if (!paths.length) {
          return discovered ? { toolCallId: String(context.toolCallId), attribution: "observed_interval", startedAt,
            completedAt: new Date().toISOString(), files: [], discovered } : undefined;
        }
        const files: FileObservation[] = [];
        for (const path of paths) {
          const old = before.get(path);
          if (!eligible || context.abortSignal.aborted || activity.ambiguous) { files.push(unavailable(path, "The command failed, was interrupted, retried or overlapped another shell invocation. No diff is attributed.")); continue; }
          if (!old) { files.push(failures.get(path)!); continue; }
          try {
            const after = await capture(path);
            if (after.fileId !== old.fileId) throw new Error("The file identity changed during the command.");
            if (old.content === after.content) { files.push({ path, status: "unchanged" }); continue; }
            const patch = createPatch(relative(key, path), old.content, after.content, "before command observation", "after command observation", { context: 3, timeout: 250 });
            if (patch === undefined) throw new Error("The diff calculation exceeded its time limit.");
            files.push({ path, status: "changed", patch: patch.slice(0, 8192), ...(patch.length > 8192 ? { truncated: true } : {}) });
          } catch (error) { files.push(unavailable(path, error instanceof Error ? error.message.slice(0, 512) : "The snapshot was unavailable.")); }
        }
        // An overlapping invocation can start while the final Read asks for approval.
        return { toolCallId: String(context.toolCallId), attribution: "observed_interval", startedAt, completedAt: new Date().toISOString(),
          files: activity.ambiguous ? paths.map((path) => unavailable(path, "Another shell invocation overlapped this observation. No diff is attributed.")) : files,
          ...(discovered ? { discovered } : {}) };
      } finally { close(); }
    },
  };
}

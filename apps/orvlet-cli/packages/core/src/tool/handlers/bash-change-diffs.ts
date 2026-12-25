// Automatic bounded content diffs for the files Git discovery lists around a foreground Bash command
// (specs/shell-command-diffs.md, "Automatic content diffs"). Before contents come from the commit
// HEAD named before the command (clean paths) or a bounded disk read of dirty paths taken before the
// command; after contents from disk. Only small non-secret regular text files inside the Git root,
// and only where the project's Read deny rules allow reading the path. Display only: the diff text is
// never added to the model-visible result.
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createPatch } from "diff";
import { isOrvletPrivateStatePath } from "@orvlet/shared";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import type { ToolExecutionContext } from "../types.js";

export const SHELL_CHANGE_DIFF_MAX_FILE_BYTES = 32 * 1024;
export const SHELL_CHANGE_DIFF_MAX_PATCH_CHARS = 8192;
export const SHELL_CHANGE_DIFF_MAX_FILES = 20;
export const SHELL_CHANGE_DIFF_MAX_TOTAL_CHARS = 64 * 1024;
export const SHELL_CHANGE_DIFF_MAX_BEFORE_FILES = 64;
export const SHELL_CHANGE_DIFF_MAX_BEFORE_BYTES = 1024 * 1024;

/** A file's content, or why it cannot be diffed. */
export type ContentRead = { ok: true; text: string } | { ok: false; reason: string };

const decoder = new TextDecoder("utf-8", { fatal: true });

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

/** Decodes bounded bytes as UTF-8 text; NUL or invalid UTF-8 is binary. Exported for tests. */
export function decodeDiffText(bytes: Uint8Array): ContentRead {
  if (bytes.byteLength > SHELL_CHANGE_DIFF_MAX_FILE_BYTES) return { ok: false, reason: "The file is larger than 32 KiB." };
  if (bytes.includes(0)) return { ok: false, reason: "The file is binary." };
  try {
    return { ok: true, text: decoder.decode(bytes) };
  } catch {
    return { ok: false, reason: "The file is binary." };
  }
}

/** Whether the path may be read for a diff at all: not secret, not private, Read not denied. */
async function pathAllowed(context: ToolExecutionContext, absolute: string): Promise<string | null> {
  if (isSecretFilePath(absolute) || isOrvletPrivateStatePath(absolute)) return "The file may contain secrets, so its content is not shown.";
  const denied = context.isPeerToolDenied ? await context.isPeerToolDenied("Read", { file_path: absolute }).catch(() => true) : true;
  return denied ? "Reading this file is not allowed by the project's rules, so its content is not shown." : null;
}

/** Reads a workspace file from disk for a diff, with every eligibility check. */
export async function readDiskForDiff(context: ToolExecutionContext, root: string, path: string): Promise<ContentRead> {
  const absolute = resolve(root, path);
  if (!inside(root, absolute)) return { ok: false, reason: "The path is outside the Git work tree." };
  const refusal = await pathAllowed(context, absolute);
  if (refusal) return { ok: false, reason: refusal };
  const fs = context.fileSystemPort;
  if (!fs) return { ok: false, reason: "The file cannot be read in this session." };
  try {
    const facts = await fs.stat({ path: absolute });
    if (facts.kind === "symlink") return { ok: false, reason: "The path is a symbolic link." };
    if (facts.kind !== "file") return { ok: false, reason: "The path is not a regular file." };
    if (facts.sizeBytes > SHELL_CHANGE_DIFF_MAX_FILE_BYTES) return { ok: false, reason: "The file is larger than 32 KiB." };
    // The port's stat follows links: a real path other than the plain one means a symbolic link on
    // the way (the file itself or a folder). Without a real path the check fails closed.
    const realRoot = (await fs.stat({ path: root })).realPath;
    if (!facts.realPath || !realRoot) return { ok: false, reason: "The file's location cannot be checked." };
    if (facts.realPath !== resolve(realRoot, relative(root, absolute))) return { ok: false, reason: "The path is a symbolic link." };
    const read = await fs.readBinaryFile({ path: absolute, maxBytes: SHELL_CHANGE_DIFF_MAX_FILE_BYTES });
    return decodeDiffText(read.content);
  } catch {
    return { ok: false, reason: "The file could not be read." };
  }
}

/** The blob of `path` in `commit` through the read-only Git route. */
export async function readCommittedForDiff(context: ToolExecutionContext, root: string, commit: string, path: string): Promise<ContentRead> {
  const absolute = resolve(root, path);
  if (!inside(root, absolute)) return { ok: false, reason: "The path is outside the Git work tree." };
  const refusal = await pathAllowed(context, absolute);
  if (refusal) return { ok: false, reason: refusal };
  const spec = `${commit}:${path}`;
  const size = await runReadOnlyGit(context, ["cat-file", "-s", spec], { toolName: "Bash", maxBytes: 1024 });
  if (!size.ok || size.exitCode !== 0) return { ok: false, reason: "The committed version could not be read." };
  if (Number(size.stdout.trim()) > SHELL_CHANGE_DIFF_MAX_FILE_BYTES) return { ok: false, reason: "The file is larger than 32 KiB." };
  const blob = await runReadOnlyGit(context, ["cat-file", "blob", spec], { toolName: "Bash", maxBytes: SHELL_CHANGE_DIFF_MAX_FILE_BYTES + 1 });
  if (!blob.ok || blob.exitCode !== 0) return { ok: false, reason: "The committed version could not be read." };
  if (blob.stdout.includes("\0") || blob.stdout.includes("�")) return { ok: false, reason: "The file is binary." };
  return { ok: true, text: blob.stdout };
}

/** One bounded unified diff, or null when the contents are equal. Pure; exported for tests. */
export function boundedPatch(path: string, before: string, after: string, budget: number): { patch: string; truncated?: true } | null {
  if (before === after) return null;
  const patch = createPatch(path, before, after, "before command", "after command", { context: 3, timeout: 250 });
  if (patch === undefined) return null;
  const limit = Math.max(0, Math.min(SHELL_CHANGE_DIFF_MAX_PATCH_CHARS, budget));
  return patch.length > limit ? { patch: patch.slice(0, limit), truncated: true } : { patch };
}

/**
 * Both versions of a changed image as bytes (specs/review-and-diff.md, "Image diff"). Git runs
 * with an argument array; each side is capped at 10 MiB and typed from its leading bytes.
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  detectImageMimeType,
  type GitDiffQuery,
  type GitImageDiffResult,
  type GitImageDiffSide,
} from "@orvlet/shared";
import { runGuardedGit } from "./providers/gitCommandProvider.js";
import { createGitEnvironmentProvider, type GitEnvironmentProvider } from "./providers/gitEnvironmentProvider.js";

export const IMAGE_DIFF_MAX_BYTES = 10 * 1024 * 1024;
const GIT_BLOB_TIMEOUT_MS = 10_000;

type BlobRead = { kind: "bytes"; bytes: Buffer } | { kind: "too-large"; byteLength: number } | { kind: "missing" };

async function runGitBytes(
  gitBinary: string,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  maxBytes: number,
): Promise<{ code: number | null; stdout: Buffer; overflow: boolean; stderr: string }> {
  // Hardened at `read` and under the private-state guard on macOS (specs/git-hardening.md).
  const result = await runGuardedGit(cwd, args, {
    trust: "read",
    baseEnv: env,
    gitBinary,
    timeoutMs: GIT_BLOB_TIMEOUT_MS,
    maxOutputBytes: maxBytes,
  }).catch(() => null);
  if (!result) return { code: null, stdout: Buffer.alloc(0), overflow: false, stderr: "" };
  return {
    code: result.timedOut || result.truncated ? null : result.exitCode,
    stdout: result.stdoutBytes,
    overflow: result.truncated,
    stderr: result.stderr.slice(0, 4096),
  };
}

function toSide(read: BlobRead, path: string): GitImageDiffSide | null {
  if (read.kind === "missing") return null;
  if (read.kind === "too-large") return { kind: "too-large", byteLength: read.byteLength };
  const mimeType = detectImageMimeType(read.bytes, path);
  if (!mimeType) return { kind: "not-image", byteLength: read.bytes.length };
  return { kind: "image", mimeType, base64: read.bytes.toString("base64"), byteLength: read.bytes.length };
}

export interface GitImageDiffReader {
  getImageDiff(params: GitDiffQuery): Promise<GitImageDiffResult>;
}

export function createGitImageDiffReader(options: { environmentProvider?: GitEnvironmentProvider; maxBytes?: number } = {}): GitImageDiffReader {
  const environment = options.environmentProvider ?? createGitEnvironmentProvider();
  const maxBytes = options.maxBytes ?? IMAGE_DIFF_MAX_BYTES;

  return {
    async getImageDiff(params) {
      const absolutePath = isAbsolute(params.path)
        ? params.path
        : resolve(params.workspacePath, params.path.split("/").join(sep));
      const empty: GitImageDiffResult = { path: absolutePath, before: null, after: null };
      const gitBinary = await environment.resolveGitBinary();
      if (!gitBinary) return { ...empty, error: "Git is not available." };
      const env = environment.createCommandEnv();

      const location = await runGitBytes(
        gitBinary,
        params.workspacePath,
        ["rev-parse", "--show-toplevel", "--show-prefix"],
        env,
        64 * 1024,
      );
      if (location.code !== 0) return { ...empty, error: "The workspace is not inside a Git repository." };
      const [repoRoot = "", prefix = ""] = location.stdout.toString("utf8").split("\n");
      // Relative to the workspace, then prefixed: avoids comparing a symlinked workspace path with Git's real path.
      const isInside = (value: string) => Boolean(value) && !value.startsWith("../") && value !== ".." && !isAbsolute(value);
      const workspaceRelative = relative(params.workspacePath, absolutePath).split(sep).join("/");
      // The Review pane passes paths under Git's own (real) top level; accept those too.
      const rootRelative = relative(repoRoot, absolutePath).split(sep).join("/");
      const repoRelative = isInside(workspaceRelative)
        ? `${prefix}${workspaceRelative}`
        : isInside(rootRelative)
          ? rootRelative
          : null;
      if (!repoRelative) return { ...empty, error: "The file is outside the repository." };

      const readBlob = async (spec: string): Promise<BlobRead> => {
        // A size probe first, so an oversized blob is reported without being streamed.
        const size = await runGitBytes(gitBinary, repoRoot, ["cat-file", "-s", spec], env, 1024);
        if (size.code !== 0) return { kind: "missing" };
        const byteLength = Number(size.stdout.toString("utf8").trim());
        if (Number.isFinite(byteLength) && byteLength > maxBytes) return { kind: "too-large", byteLength };
        const blob = await runGitBytes(gitBinary, repoRoot, ["cat-file", "blob", spec], env, maxBytes);
        if (blob.overflow) return { kind: "too-large", byteLength };
        if (blob.code !== 0) return { kind: "missing" };
        return { kind: "bytes", bytes: blob.stdout };
      };
      const readWorkingFile = async (): Promise<BlobRead> => {
        try {
          const info = await stat(absolutePath);
          if (!info.isFile()) return { kind: "missing" };
          if (info.size > maxBytes) return { kind: "too-large", byteLength: info.size };
          return { kind: "bytes", bytes: await readFile(absolutePath) };
        } catch {
          return { kind: "missing" };
        }
      };

      let before: BlobRead;
      let after: BlobRead;
      if (params.sourceId === "branch") {
        const upstream = await runGitBytes(
          gitBinary,
          repoRoot,
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
          env,
          4096,
        );
        if (upstream.code !== 0) return { ...empty, error: "The current branch has no upstream branch." };
        const base = await runGitBytes(
          gitBinary,
          repoRoot,
          ["merge-base", upstream.stdout.toString("utf8").trim(), "HEAD"],
          env,
          4096,
        );
        const baseRev = base.code === 0 ? base.stdout.toString("utf8").trim() : "";
        before = baseRev ? await readBlob(`${baseRev}:${repoRelative}`) : { kind: "missing" };
        after = await readBlob(`HEAD:${repoRelative}`);
      } else if (params.staged || params.sourceId === "staged") {
        before = await readBlob(`HEAD:${repoRelative}`);
        after = await readBlob(`:${repoRelative}`);
      } else {
        before = await readBlob(`:${repoRelative}`);
        if (before.kind === "missing") before = await readBlob(`HEAD:${repoRelative}`);
        after = await readWorkingFile();
      }
      return { path: absolutePath, before: toSide(before, absolutePath), after: toSide(after, absolutePath) };
    },
  };
}

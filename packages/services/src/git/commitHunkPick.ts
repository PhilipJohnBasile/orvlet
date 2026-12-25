// Hunk-level cherry pick into a new commit (specs/visual-interactive-rebase.md, "Hunk picking").
// The Host recomputes the commit's patch, keeps the selected hunks by fingerprint and applies them
// with `git apply --index`; the renderer never supplies patch text.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  COMMIT_HUNKS_MAX_FILES,
  gitCommitHunksRequestSchema,
  gitCommitHunksResultSchema,
  gitPickCommitHunksRequestSchema,
  gitPickCommitHunksResultSchema,
  parseGitFilePatch,
  type GitCommitHunksRequest,
  type GitCommitHunksResult,
  type GitDiffFilePatch,
  type GitPickCommitHunksRequest,
} from "@orvlet/shared";
import { buildHunkPatch } from "./hunkPatch.js";
import { writeGitPatch } from "./providers/gitCommandProvider.js";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import { describeGitFailure, readHeadCommit, requireNoOperation } from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The patch of each file: the bytes from one `diff --git ` line to the next. */
function splitFilePatchBytes(output: Buffer): Buffer[] {
  const marker = Buffer.from("diff --git ");
  const starts: number[] = [];
  for (let at = output.indexOf(marker); at !== -1; at = output.indexOf(marker, at + 1)) {
    if (at === 0 || output[at - 1] === 0x0a) starts.push(at);
  }
  return starts.map((start, index) => output.subarray(start, starts[index + 1] ?? output.length));
}

async function readCommitPatches(repository: GitLocalRepository, commitId: string) {
  const parents = await repository.run(["rev-list", "--parents", "-n", "1", commitId]);
  gitLocalSuccess(parents, "reading the commit");
  const count = parents.stdout.trim().split(/\s+/u).length - 1;
  if (count === 0) throw new Error("The first commit of a repository has no parent to pick hunks against.");
  if (count > 1) throw new Error("Hunks cannot be picked from a merge commit.");
  const subject = await repository.run(["log", "-1", "--format=%s", commitId]);
  gitLocalSuccess(subject, "reading the commit");
  // Git writes the patch to a file and it is read as bytes: a file whose changes are not UTF-8 text
  // (for example Latin-1) is offered without hunks instead of being picked from a lossy decoding.
  const scratch = await mkdtemp(join(repository.gitDirectory, "orvlet-hunks-"));
  let bytes: Buffer;
  try {
    const output = join(scratch, "commit.patch");
    const args = [
      "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "show", "--format=", "--no-color", "--no-ext-diff",
      "--no-textconv", "--find-renames", "-U3", "--src-prefix=a/", "--dst-prefix=b/", commitId,
    ];
    const show = await writeGitPatch(output, (file) => repository.run(args, 64 * 1024, undefined, "read", file));
    gitLocalSuccess(show, "reading the commit's changes");
    if ((await stat(output)).size > 4 * 1024 * 1024) throw new Error("This commit's changes are too large to pick hunks from.");
    bytes = await readFile(output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const files = splitFilePatchBytes(bytes)
    .map((chunk) => {
      let text: string;
      let utf8 = true;
      try {
        text = STRICT_UTF8.decode(chunk);
      } catch {
        text = chunk.toString("latin1");
        utf8 = false;
      }
      const file = parseGitFilePatch(text);
      return file && !utf8 ? { ...file, isBinary: true, hunks: [] } : file;
    })
    .filter((file): file is GitDiffFilePatch => file !== null);
  return { subject: gitLocalText(subject.stdout.trim()).slice(0, 1024), files };
}

function filePath(file: GitDiffFilePatch): string {
  return file.newPath ?? file.oldPath ?? "";
}

export function createCommitHunkPickService(options: { resolve: ResolveRepository }) {
  return {
    async getCommitHunks(input: GitCommitHunksRequest): Promise<GitCommitHunksResult> {
      const { workspacePath, commitId } = gitCommitHunksRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const { subject, files } = await readCommitPatches(repository, commitId);
      return gitCommitHunksResultSchema.parse({
        commitId,
        subject,
        truncated: files.length > COMMIT_HUNKS_MAX_FILES,
        files: files.slice(0, COMMIT_HUNKS_MAX_FILES).map((file) => ({
          path: filePath(file),
          oldPath: file.isRename ? file.oldPath : null,
          isBinary: file.isBinary,
          isNewFile: file.isNewFile,
          isDeletedFile: file.isDeletedFile,
          hunks: file.hunks,
        })),
      });
    },

    async pickCommitHunks(input: GitPickCommitHunksRequest) {
      const request = gitPickCommitHunksRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      await requireNoOperation(repository.gitDirectory);
      const staged = await repository.run(["diff", "--cached", "--quiet"]);
      if (staged.exitCode === 1) throw new Error("Unstage your staged changes first; the new commit must contain only the picked hunks.");
      gitLocalSuccess(staged, "checking the index");
      const { files } = await readCommitPatches(repository, request.commitId);
      const patches: string[] = [];
      let picked = 0;
      for (const file of files) {
        const path = filePath(file);
        const wanted = request.hunks.filter((selection) => selection.path === path);
        if (wanted.length === 0) continue;
        const selections = wanted.map((selection) => {
          const hunk = file.hunks.find(
            (candidate) =>
              candidate.fingerprint === selection.fingerprint &&
              candidate.oldStart === selection.oldStart &&
              candidate.oldLines === selection.oldLines &&
              candidate.newStart === selection.newStart &&
              candidate.newLines === selection.newLines,
          );
          if (!hunk) throw new Error("A selected hunk no longer matches the commit. Reload the hunks.");
          return { hunk, lineIndices: null };
        });
        const built = buildHunkPatch({ file, selections, reverse: false });
        if (!built.ok) throw new Error(`${path}: ${built.message}`);
        patches.push(built.patch);
        picked += selections.length;
      }
      if (picked !== request.hunks.length) throw new Error("A selected hunk no longer matches the commit. Reload the hunks.");
      const before = await readHeadCommit(repository.run);
      const scratch = await mkdtemp(join(repository.gitDirectory, "orvlet-pick-"));
      try {
        const patchFile = join(scratch, "picked.patch");
        const messageFile = join(scratch, "message");
        await writeFile(patchFile, patches.join(""), "utf8");
        await writeFile(messageFile, `${request.message.trim()}\n`, "utf8");
        const check = await repository.run(["apply", "--check", "--index", "--whitespace=nowarn", patchFile], 1024 * 1024);
        if (check.exitCode !== 0) {
          throw new Error(`The selected hunks do not apply cleanly to the current branch. ${describeGitFailure(check.stderr)}`);
        }
        const applied = await repository.run(["apply", "--index", "--whitespace=nowarn", patchFile], 1024 * 1024);
        gitLocalSuccess(applied, "applying the selected hunks");
        const commit = await repository.run(["commit", "--no-verify", "--quiet", "-F", messageFile], 1024 * 1024, { GIT_EDITOR: ":" });
        if (commit.exitCode !== 0) {
          // Leave the working files as they are but unstage them, so nothing half-done is recorded.
          await repository.run(["reset", "--quiet", "--", "."]);
          throw new Error(`Git could not create the commit. ${describeGitFailure(commit.stderr, commit.stdout)}`);
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      const after = await readHeadCommit(repository.run);
      if (after === before) throw new Error("Git did not create a new commit.");
      return gitPickCommitHunksResultSchema.parse({ commitId: after, pickedHunks: picked });
    },
  };
}
export type CommitHunkPickService = ReturnType<typeof createCommitHunkPickService>;

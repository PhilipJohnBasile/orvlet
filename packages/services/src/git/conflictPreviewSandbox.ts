import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_CONFLICT_PREVIEW_OUTPUT_BYTES } from "@orvlet/shared";
import { getGitNullDevicePath } from "./config.js";
import {
  gitLocalSuccess,
  type GitLocalRepository,
  type GitLocalRun,
} from "./gitLocalRepository.js";
import { assertSupportedCommittedAttributes } from "./conflictPreviewPolicy.js";
import { parseGitConflictPreview } from "./conflictPreviewParser.js";

/** Git accepts C-quoted alternate paths, including separator/newline/quote characters. */
function alternatePath(path: string) {
  return `"${path.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\n/gu, "\\n").replace(/\r/gu, "\\r").replace(/\t/gu, "\\t")}"`;
}

export async function computeIsolatedConflictPreview(
  repository: GitLocalRepository,
  head: string,
  target: string,
  config: string[],
) {
  return await withIsolatedMergeStorage(repository, head, config, async (run) => {
    await assertSupportedCommittedAttributes(run, head, target);
    const result = await run([
      "merge-tree",
      "--write-tree",
      "--messages",
      "--name-only",
      "-z",
      head,
      target,
    ]);
    if (
      result.timedOut ||
      result.outputTruncated ||
      (result.exitCode !== 0 && result.exitCode !== 1)
    )
      gitLocalSuccess(
        result,
        "computing merge preview (required merge-tree options, complete local objects and related history must be available)",
      );
    return parseGitConflictPreview(result.stdout, result.exitCode!);
  });
}

/**
 * Runs `compute` against disposable bare storage whose objects borrow the repository's through
 * alternates. Nothing is written to the user's repository; the storage is removed afterwards
 * unless a Git process could not be confirmed stopped.
 */
export async function withIsolatedMergeStorage<T>(
  repository: GitLocalRepository,
  head: string,
  config: string[],
  compute: (run: GitLocalRun) => Promise<T>,
): Promise<T> {
  const format = await repository.run(["rev-parse", "--show-object-format"]);
  gitLocalSuccess(format, "checking Git object format");
  const objectFormat = format.stdout.slice(0, -1);
  if (!format.stdout.endsWith("\n") || !["sha1", "sha256"].includes(objectFormat))
    throw new Error("Unsupported Git object format.");
  const root = await mkdtemp(join(tmpdir(), "orvlet-merge-preview-"));
  const directory = join(root, "repository.git");
  const objects = join(directory, "objects");
  let orphaned = false;
  const env: NodeJS.ProcessEnv = {
    GIT_DIR: directory,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_QUARANTINE_PATH: undefined,
    GIT_INDEX_FILE: join(root, "index"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternatePath(join(repository.commonDirectory, "objects")),
    GIT_CONFIG_GLOBAL: getGitNullDevicePath(),
    GIT_CONFIG_SYSTEM: getGitNullDevicePath(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_ATTR_SOURCE: head,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_SHALLOW_FILE: undefined,
    GIT_TEMPLATE_DIR: join(root, "template"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  const run: GitLocalRun = async (args, limit = GIT_CONFLICT_PREVIEW_OUTPUT_BYTES) => {
    const result = await repository.run(
      ["-c", `core.attributesFile=${getGitNullDevicePath()}`, ...config, ...args],
      limit,
      env,
      // Orvlet-owned storage (specs/git-hardening.md): never the repository's programs.
      "internal-write",
    );
    orphaned ||= Boolean(result.orphaned);
    return result;
  };
  try {
    await mkdir(env.GIT_TEMPLATE_DIR!, { recursive: true });
    const init = await run([
      "init",
      "--bare",
      "--quiet",
      `--object-format=${objectFormat}`,
      "--template=",
      directory,
    ]);
    gitLocalSuccess(init, "creating isolated merge storage");
    // init creates only the disposable HEAD. Quarantine then forbids all ref updates during computation.
    env.GIT_QUARANTINE_PATH = objects;
    return await compute(run);
  } finally {
    // A provider cannot confirm process termination in its orphaned result. Do not remove live storage.
    if (!orphaned) await rm(root, { recursive: true, force: true });
  }
}

// SPDX-License-Identifier: Apache-2.0
// Pull request review for the optional Git pre-push hook (specs/headless-cli.md, row 3411).
// Git supplies one "<local ref> <local sha> <remote ref> <remote sha>" line per ref update.
// Each update reviews exactly the commits being pushed: the net diff from their merge base.
import type { ChangeReviewPriority } from "@orvlet/shared/change-review";
import { collectReviewDiff, GIT_EMPTY_TREE, ReviewSourceError, type RunGit } from "./git-diff.js";
import { requestLocalReview, type LocalReviewTarget } from "./local-review-model.js";
import { formatNothingToReview, formatReviewText, reviewReachesFailOn } from "./review-format.js";

const MAX_UPDATES = 20;
const MAX_INPUT_BYTES = 64 * 1024;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const ZERO = /^0+$/u;
const REF_NAME = /^[^\s\p{Cc}]{1,500}$/u;

export interface PushUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

export function parsePushUpdates(input: string): PushUpdate[] {
  if (Buffer.byteLength(input) > MAX_INPUT_BYTES) throw new ReviewSourceError("The push description is too large to review.");
  const updates: PushUpdate[] = [];
  for (const line of input.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    if (
      parts.length !== 4 || !localRef || !remoteRef || !REF_NAME.test(localRef) || !REF_NAME.test(remoteRef) ||
      !localSha || !remoteSha || !SHA.test(localSha) || !SHA.test(remoteSha)
    ) throw new ReviewSourceError("Git sent a push description that cannot be reviewed.");
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  if (updates.length > MAX_UPDATES) throw new ReviewSourceError(`More than ${MAX_UPDATES} refs are being pushed. Push fewer refs at a time.`);
  return updates;
}

export async function readPushInput(stdin: NodeJS.ReadableStream & { isTTY?: boolean }): Promise<string> {
  if (stdin.isTTY) throw new ReviewSourceError("--pre-push is run by Git's pre-push hook. Use --branch <ref> to review by hand.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_INPUT_BYTES) throw new ReviewSourceError("The push description is too large to review.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The commit the update would publish, or undefined for a deletion or a non-commit object. */
async function pushedCommit(runGit: RunGit, cwd: string, update: PushUpdate): Promise<string | undefined> {
  if (ZERO.test(update.localSha)) return undefined;
  const peeled = await runGit(["rev-parse", "--verify", "--quiet", `${update.localSha}^{commit}`], cwd);
  const sha = peeled.stdout.trim();
  return peeled.code === 0 && SHA.test(sha) ? sha : undefined;
}

/** The merge base of the pushed commit, or undefined when there is nothing new to review. */
async function mergeBase(runGit: RunGit, cwd: string, update: PushUpdate, commit: string): Promise<string | undefined> {
  if (!ZERO.test(update.remoteSha)) {
    const result = await runGit(["merge-base", update.remoteSha, commit], cwd);
    const base = result.stdout.trim();
    if (result.code === 0 && SHA.test(base)) return base === commit ? undefined : base;
    if (result.code === 1 && !base) return GIT_EMPTY_TREE;
    throw new ReviewSourceError(`The remote tip of ${update.remoteRef} is not available locally. Fetch it, or push with --no-verify.`);
  }
  const listed = await runGit(["rev-list", "--boundary", commit, "--not", "--remotes"], cwd);
  if (listed.code !== 0) throw new ReviewSourceError("Git could not list the commits being pushed.");
  const lines = listed.stdout.split("\n").filter(Boolean);
  if (!lines.some((line) => !line.startsWith("-"))) return undefined;
  const boundaries = lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
  if (boundaries.some((sha) => !SHA.test(sha))) throw new ReviewSourceError("Git returned an unexpected commit list.");
  if (boundaries.length === 0) return GIT_EMPTY_TREE;
  if (boundaries.length > 1) {
    throw new ReviewSourceError(`${update.localRef} branches from several commits that are not on a remote. Review it by hand, or push with --no-verify.`);
  }
  return boundaries[0];
}

export interface PushReviewResult {
  code: number;
  output: string;
}

export async function reviewPushUpdates(input: {
  cwd: string;
  updates: readonly PushUpdate[];
  target: LocalReviewTarget;
  failOn: ChangeReviewPriority | undefined;
  runGit: RunGit;
}): Promise<PushReviewResult> {
  const seen = new Set<string>();
  const sections: string[] = [];
  let blocked = false;
  for (const update of input.updates) {
    const commit = await pushedCommit(input.runGit, input.cwd, update);
    if (!commit) continue;
    const base = await mergeBase(input.runGit, input.cwd, update, commit);
    if (!base || seen.has(`${base}..${commit}`)) continue;
    seen.add(`${base}..${commit}`);
    const diff = await collectReviewDiff({
      cwd: input.cwd, source: { kind: "range", from: base, to: commit, symmetric: false },
      requireComplete: true, runGit: input.runGit,
    });
    const heading = `Pull request review for ${update.localRef} -> ${update.remoteRef}`;
    if (!diff.files.length) {
      sections.push(`${heading}\n${formatNothingToReview(diff, false)}`);
      continue;
    }
    const result = await requestLocalReview(input.target, diff.files);
    sections.push(`${heading}\n${formatReviewText(diff, result)}`);
    if (reviewReachesFailOn(result.findings, input.failOn)) blocked = true;
  }
  if (sections.length === 0) sections.push("No commits to review in this push.\n");
  if (blocked) sections.push(`A finding reached ${input.failOn}. The push was refused. Fix it, or push with --no-verify.\n`);
  return { code: blocked ? 2 : 0, output: sections.join("\n") };
}

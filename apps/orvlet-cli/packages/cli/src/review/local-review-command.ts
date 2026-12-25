// SPDX-License-Identifier: Apache-2.0
// Local model and hook commands are admitted before the general provider runtime.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkRef, collectReviewDiff, ReviewSourceError, runGitCommand, stagedReviewGit, type RunGit } from "./git-diff.js";
import { localReviewTarget, requestLocalReview, sensitiveReviewText } from "./local-review-model.js";
import {
  formatNothingToReview, formatReviewJson, formatReviewText,
  parseReviewFailOn, reviewReachesFailOn,
} from "./review-format.js";
import { runReviewHookCommand } from "./review-hook.js";
import { parsePushUpdates, readPushInput, reviewPushUpdates } from "./push-review.js";

const USAGE = `Usage:
  orvlet review (--staged | --branch <ref>) --local-model <id> --base-url http://127.0.0.1:<port>/v1
                [--fail-on P0|P1|P2|P3] [--json] [--cwd <dir>]
  orvlet review --pre-push --local-model <id> --base-url <url> [--fail-on P0|P1|P2|P3] [--cwd <dir>]
  orvlet review hook show|install|remove [--pre-push] [--local-model <id> --base-url <url> [--fail-on P1]] [--yes] [--cwd <dir>]

Local review sends just the selected patches to a running keyless loopback server you trust.
It uses no tools. A finding at or above --fail-on exits 2. Review errors exit 1.
The optional pre-commit hook defaults to P1 with a model and CPU-only offline rules without a model.
The optional --pre-push hook reviews the commits being pushed and always needs a model.
Skip it once with git push --no-verify.
`;

interface LocalReviewContext {
  argv: readonly string[];
  cwd: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  runGit?: RunGit;
}

function parseLocalArgs(argv: readonly string[]) {
  try {
    const parsed = parseArgs({
      args: [...argv], strict: true, allowPositionals: true, tokens: true,
      options: {
        "local-model": { type: "string" }, "base-url": { type: "string" },
        "fail-on": { type: "string" }, branch: { type: "string" },
        staged: { type: "boolean" }, "pre-push": { type: "boolean" }, json: { type: "boolean" },
        cwd: { type: "string" }, yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
      },
    });
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name)) throw new Error();
      seen.add(token.name);
    }
    if (parsed.values.cwd === "" || parsed.positionals[0] !== "review") throw new Error();
    return parsed;
  } catch {
    // parseArgs errors may include raw option values.
    throw new ReviewSourceError(USAGE);
  }
}

export async function runLocalReviewCommand(context: LocalReviewContext): Promise<number> {
  try {
    const { values, positionals } = parseLocalArgs(context.argv);
    if (values.help) {
      context.stdout.write(USAGE);
      return 0;
    }
    const cwd = resolve(context.cwd, values.cwd ?? ".");
    const failOn = parseReviewFailOn(values["fail-on"]);
    const model = values["local-model"];
    const baseUrl = values["base-url"];
    const prePush = values["pre-push"] === true;
    if (positionals[1] === "hook") {
      const action = positionals[2];
      if (
        positionals.length !== 3 || (action !== "install" && action !== "show" && action !== "remove") ||
        values.staged || values.branch !== undefined || values.json || (values.yes && action !== "install") ||
        (failOn && model === undefined) || (action === "remove" && (model !== undefined || baseUrl !== undefined)) ||
        (prePush && action === "install" && (model === undefined || baseUrl === undefined))
      ) throw new ReviewSourceError(USAGE);
      const target = model !== undefined || baseUrl !== undefined ? localReviewTarget(model, baseUrl) : undefined;
      return await runReviewHookCommand({
        ...context, cwd, action, yes: values.yes === true, target, failOn, event: prePush ? "pre-push" : "pre-commit",
      });
    }
    if (prePush) {
      if (positionals.length !== 1 || values.yes || values.staged || values.branch !== undefined || values.json) {
        throw new ReviewSourceError(USAGE);
      }
      const updates = parsePushUpdates(await readPushInput(context.stdin));
      const pushed = await reviewPushUpdates({
        cwd, updates, target: localReviewTarget(model, baseUrl), failOn, runGit: context.runGit ?? runGitCommand,
      });
      // Git shows a hook's standard error when it refuses a push.
      context.stderr.write(pushed.output);
      return pushed.code;
    }
    if (positionals.length !== 1 || values.yes || Boolean(values.staged) === (values.branch !== undefined)) {
      throw new ReviewSourceError(USAGE);
    }
    const target = localReviewTarget(model, baseUrl);
    const source = values.branch === undefined
      ? { kind: "staged" } as const
      : { kind: "base", ref: checkedBranch(values.branch) } as const;
    const git = context.runGit ?? runGitCommand;
    const bound = source.kind === "staged" ? await stagedReviewGit(cwd, git) : git;
    const runGit: RunGit = (args, root) => bound(args, root, { maxBuffer: 1024 * 1024 });
    const readDiff = () => collectReviewDiff({ cwd, source, requireComplete: true, runGit });
    const diff = await readDiff();
    if (!diff.files.length) {
      context.stdout.write(formatNothingToReview(diff, !!values.json));
      return 0;
    }
    const result = await requestLocalReview(target, diff.files);
    // A long inference can span another git add, reset or checkout. Never pass a different diff.
    if (JSON.stringify(await readDiff()) !== JSON.stringify(diff)) {
      throw new ReviewSourceError("The Git diff changed during review. Run the check again.");
    }
    context.stdout.write(values.json ? formatReviewJson(diff, result) : formatReviewText(diff, result));
    if (reviewReachesFailOn(result.findings, failOn)) {
      if (!values.json) context.stderr.write(`A finding reached ${failOn}. Exiting with status 2.\n`);
      return 2;
    }
    return 0;
  } catch (error) {
    const message = error instanceof ReviewSourceError ? error.message :
      "Local review failed. Check the Git worktree, hook permissions and local endpoint.";
    context.stderr.write(`orvlet review: ${message}\n`);
    return 1;
  }
}

function checkedBranch(value: string): string {
  try {
    if (sensitiveReviewText(value) || value.includes("..") || value.includes(":") || value.startsWith("^")) throw new Error();
    return checkRef(value);
  } catch {
    throw new ReviewSourceError("Use one Git ref for --branch.");
  }
}

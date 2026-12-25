// SPDX-License-Identifier: Apache-2.0
// Optional Git pre-commit and pre-push (pull request) checks (specs/headless-cli.md, row 3411).
// Install only the script shown to the user, using an exclusive link so another hook cannot
// be overwritten.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isSea } from "node:sea";
import {
  assertProfileCurrent,
  execGitFile,
  readRepositoryGitProfile,
  resolveHardenedGitBinary,
} from "@orvlet/shared/node/hardened-git";
import type { ChangeReviewPriority } from "@orvlet/shared/change-review";
import { ReviewSourceError } from "./git-diff.js";
import { localReviewTarget, type LocalReviewTarget } from "./local-review-model.js";
import { parseReviewFailOn } from "./review-format.js";

export type ReviewHookEvent = "pre-commit" | "pre-push";
const MARKERS: Record<ReviewHookEvent, string> = {
  "pre-commit": "# orvlet-review-hook v1",
  "pre-push": "# orvlet-review-hook v1 pre-push",
};
const MAX_SCRIPT_BYTES = 16 * 1024;

export interface ReviewHookOptions {
  event?: ReviewHookEvent;
  target?: LocalReviewTarget;
  failOn?: ChangeReviewPriority;
  executable: string;
  script?: string;
  electron?: boolean;
}

function shellQuote(value: string): string {
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw new ReviewSourceError("Unsafe hook argument.");
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function hash(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

export function renderReviewHook(options: ReviewHookOptions): string {
  const launch = [options.executable, ...(options.script ? [options.script] : [])];
  if (launch.some((path) => !isAbsolute(path))) throw new ReviewSourceError("Use an installed CLI with absolute paths.");
  const event = options.event ?? "pre-commit";
  if (event === "pre-push" && !options.target) throw new ReviewSourceError("The pre-push hook needs --local-model and --base-url.");
  const args = event === "pre-push" ? ["review", "--pre-push"] : ["review", "--staged"];
  if (options.target) {
    const { model, baseUrl } = localReviewTarget(options.target.model, options.target.baseUrl);
    args.push("--local-model", shellQuote(model), "--base-url", shellQuote(baseUrl), "--fail-on", parseReviewFailOn(options.failOn) ?? "P1");
  } else {
    args.push("--offline");
  }
  const command = [
    ...(options.electron ? ["export ELECTRON_RUN_AS_NODE=1"] : []),
    `exec ${launch.map(shellQuote).join(" ")} ${args.join(" ")}`,
    "",
  ].join("\n");
  return `#!/bin/sh\n${MARKERS[event]}\n# sha256 ${hash(command)}\n${command}`;
}

export function isOrvletReviewHook(text: string, event?: ReviewHookEvent): boolean {
  const [shell, marker, checksum, ...rest] = text.split("\n");
  const expected = event ? [MARKERS[event]] : Object.values(MARKERS);
  return shell === "#!/bin/sh" && marker !== undefined && expected.includes(marker) && checksum === `# sha256 ${hash(rest.join("\n"))}`;
}

async function readHook(path: string): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SCRIPT_BYTES) {
      throw new ReviewSourceError("An existing hook cannot be safely inspected. It was left unchanged.");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

interface HookContext {
  cwd: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  action: "show" | "install" | "remove";
  event?: ReviewHookEvent;
  yes: boolean;
  target?: LocalReviewTarget;
  failOn?: ChangeReviewPriority;
}

async function confirm(context: HookContext): Promise<boolean> {
  if (context.yes) return true;
  if (!context.stdin.isTTY) throw new ReviewSourceError("Pass --yes to install without a prompt.");
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    return /^(?:yes|y)$/iu.test((await reader.question(`Install this ${context.event ?? "pre-commit"} hook? [y/N] `)).trim());
  } finally {
    reader.close();
  }
}

export async function runReviewHookCommand(context: HookContext): Promise<number> {
  const gitBinary = await resolveHardenedGitBinary();
  if (!gitBinary) throw new ReviewSourceError("Git is unavailable.");
  const profile = await readRepositoryGitProfile({ gitBinary, cwd: context.cwd, exec: execGitFile, fresh: true });
  const location = profile.locations;
  if (!location?.topLevel) throw new ReviewSourceError("Run this command in a Git worktree.");
  if (profile.entries.some((entry) => !entry.submodule && entry.key === "core.hookspath")) {
    throw new ReviewSourceError("A custom core.hooksPath is configured. Manage that hook manually.");
  }
  const common = await realpath(location.commonDirectory);
  const hooks = join(common, "hooks");
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(hooks)) throw new ReviewSourceError("Unsafe Git hooks path.");
  const info = await lstat(hooks).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info && !info.isDirectory()) throw new ReviewSourceError("The Git hooks folder is not a regular directory.");
  const event = context.event ?? "pre-commit";
  const hookPath = join(hooks, event);
  const existing = await readHook(hookPath);
  const ours = existing !== undefined && isOrvletReviewHook(existing, event);
  if (context.action === "remove") {
    if (existing === undefined) {
      context.stdout.write(`No ${event} hook is installed.\n`);
      return 0;
    }
    if (!ours) throw new ReviewSourceError("The existing hook is unknown or modified. It was left unchanged.");
    await assertProfileCurrent(profile);
    if (await readHook(hookPath) !== existing) throw new ReviewSourceError("The hook changed during removal.");
    await unlink(hookPath);
    context.stdout.write("Removed Orvlet's review hook.\n");
    return 0;
  }
  const standalone = isSea();
  if (!standalone && !process.argv[1]) throw new ReviewSourceError("Cannot identify the CLI entry point.");
  const script = renderReviewHook({
    executable: process.execPath,
    script: standalone ? undefined : process.argv[1],
    electron: Boolean(process.versions.electron), event,
    target: context.target, failOn: context.failOn,
  });
  if (Buffer.byteLength(script) > MAX_SCRIPT_BYTES) throw new ReviewSourceError("The generated hook is too large.");
  if (context.action === "show") {
    const state = ours ? "Orvlet's review hook is installed" : existing === undefined ? "not installed" : "another hook is installed";
    context.stdout.write(`${hookPath} (${state})\n\nPreview for these options\n${script}`);
    return 0;
  }
  if (existing !== undefined) throw new ReviewSourceError(`A ${event} hook already exists. It was left unchanged.`);
  context.stdout.write(`This hook will be written to ${hookPath}\n\n${script}\n`);
  if (!(await confirm(context))) return 1;
  await assertProfileCurrent(profile);
  if (!info) await mkdir(hooks, { mode: 0o700 });
  const current = await lstat(hooks);
  if (!current.isDirectory() || (info && (info.dev !== current.dev || info.ino !== current.ino))) {
    throw new ReviewSourceError("The hooks directory changed.");
  }
  const temporary = join(hooks, `.orvlet-review-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o700);
  try {
    await handle.writeFile(script);
    await handle.chmod(0o700);
    await link(temporary, hookPath);
  } finally {
    await handle.close();
    await unlink(temporary);
  }
  context.stdout.write("Installed Orvlet's review hook.\n");
  return 0;
}

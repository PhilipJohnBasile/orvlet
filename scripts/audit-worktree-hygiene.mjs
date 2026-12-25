#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseArgs } from "node:util";

const execFileAsync = promisify(execFile);
const { values } = parseArgs({
  options: { json: { type: "boolean" }, markdown: { type: "boolean" } },
});
if (values.json && values.markdown) {
  throw Error("Usage: node scripts/audit-worktree-hygiene.mjs [--json | --markdown]");
}

const gitOptions = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const reviewPrefix = ["env", "GIT_NO_LAZY_FETCH=1", "git", ...gitOptions];
const gitEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
async function git(args) {
  const { stdout } = await execFileAsync("git", [...gitOptions, ...args], {
    env: gitEnv,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

function parseWorktrees(list) {
  const worktrees = [];
  let entry;
  for (const field of list.split("\0")) {
    const space = field.indexOf(" ");
    const key = space < 0 ? field : field.slice(0, space);
    const value = space < 0 ? "" : field.slice(space + 1);
    if (key === "worktree") {
      entry = { path: value, head: null, branch: null, locked: false, prunable: false };
      worktrees.push(entry);
    } else if (entry && key === "HEAD") entry.head = value;
    else if (entry && key === "branch") entry.branch = value.replace(/^refs\/heads\//u, "");
    else if (entry && key === "locked") entry.locked = true;
    else if (entry && key === "prunable") entry.prunable = true;
  }
  return worktrees;
}

const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"];
const [primary, ...secondary] = parseWorktrees(await git(["worktree", "list", "--porcelain", "-z"]));
if (!primary) throw Error("Git returned no worktree registrations.");

let mainHead = null;
let mainError = null;
try {
  mainHead = (await git(["rev-parse", "--verify", "refs/heads/main^{commit}"])).trim();
} catch (error) {
  mainError = error.stderr?.trim() || error.message;
}

async function inspect(entry) {
  let ancestorOfMain = null;
  let trackedDirtyCount = null;
  const errors = [];
  if (mainHead && entry.head && !/^0+$/u.test(entry.head)) {
    try {
      await git(["merge-base", "--is-ancestor", entry.head, mainHead]);
      ancestorOfMain = true;
    } catch (error) {
      if (error.code === 1) ancestorOfMain = false;
      else errors.push(error.stderr?.trim() || error.message);
    }
  }
  try {
    if (entry.prunable) throw Error("Git marks this worktree as prunable. Tracked status is unavailable.");
    const status = await git(["-C", entry.path, ...statusArgs]);
    trackedDirtyCount = status.split("\0").filter(Boolean).length;
  } catch (error) {
    errors.push(error.stderr?.trim() || error.message);
  }
  return {
    ...entry, ancestorOfMain, trackedDirtyCount, errors,
    reviewCommands: [
      [...reviewPrefix, "-C", entry.path, "status", "--short"],
      ...(mainHead && entry.head && !/^0+$/u.test(entry.head)
        ? [[...reviewPrefix, "--no-pager", "-C", primary.path, "log", "--oneline", `${mainHead}..${entry.head}`]]
        : []),
    ],
  };
}

const worktrees = [];
for (const entry of secondary) worktrees.push(await inspect(entry));
const summary = {
  registeredCount: secondary.length + 1,
  secondaryCount: secondary.length,
  ancestorOfMainCount: worktrees.filter((entry) => entry.ancestorOfMain === true).length,
  trackedDirtyWorktreeCount: worktrees.filter((entry) => entry.trackedDirtyCount > 0).length,
  unavailableStatusCount: worktrees.filter((entry) => entry.trackedDirtyCount === null).length,
};

const quote = (argument) => `'${argument.replaceAll("'", "'\\''")}'`;
function markdown() {
  return [
    "# Read-only worktree hygiene inventory",
    "",
    `Primary checkout \`${primary.path}\`. Local main \`${mainHead ?? "unavailable"}\`.`,
    ...(mainError ? [`Main lookup failed: ${mainError}`] : []),
    "",
    `Git registered ${summary.registeredCount} worktrees, including ${summary.secondaryCount} secondary worktrees. Of these, ${summary.ancestorOfMainCount} have HEADs reachable from local main, ${summary.trackedDirtyWorktreeCount} show tracked changes, and ${summary.unavailableStatusCount} have unavailable tracked status.`,
    "",
    "Tracked counts exclude untracked and ignored paths. Observations were collected sequentially while other worktrees could change. Review current status and local data before making any lifecycle decision.",
    ...worktrees.flatMap((entry) => [
      "",
      `## ${entry.branch ?? "Detached or unknown branch"}`,
      "",
      `- Path: \`${entry.path}\``,
      `- HEAD: \`${entry.head ?? "unavailable"}\``,
      `- Ancestor of local main: ${entry.ancestorOfMain ?? "unknown"}`,
      `- Tracked dirty entries: ${entry.trackedDirtyCount ?? "unknown"}`,
      `- Locked: ${entry.locked}. Prunable: ${entry.prunable}.`,
      ...entry.errors.map((error) => `- Observation failed: ${error}`),
      "",
      '~~~sh',
      ...entry.reviewCommands.map((command) => command.map(quote).join(" ")),
      '~~~',
    ]),
  ].join("\n");
}

console.log(values.markdown ? markdown() : JSON.stringify({ primary, mainHead, mainError, summary, worktrees }, null, 2));

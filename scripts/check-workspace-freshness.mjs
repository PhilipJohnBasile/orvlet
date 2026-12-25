#!/usr/bin/env node
// Baseline freshness check — ensure the current branch is not behind its upstream tracking branch,
// or behind origin/main by more than the threshold, to prevent debugging or repairing issues already solved on newer architecture.
//
// Decision rules:
//   1) Behind upstream tracking branch (any count) -> Failure: run git merge --ff-only <upstream>.
//   2) ahead == 0 and behind origin/main exceeds threshold -> Failure: local branch is purely stale.
//   3) ahead > 0 and behind origin/main exceeds threshold -> Warning: diverged feature branch;
//      review rebase status (do not blindly rebase with uncommitted changes).
//
// Usage: node scripts/check-workspace-freshness.mjs [--max-behind-main 50] [--no-fetch]

import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const args = process.argv.slice(2);
const maxBehindMainIndex = args.indexOf("--max-behind-main");
const maxBehindMain = maxBehindMainIndex >= 0 ? Number(args[maxBehindMainIndex + 1]) : 50;
if (!Number.isInteger(maxBehindMain) || maxBehindMain < 0) {
  console.error("[freshness] --max-behind-main requires a non-negative integer");
  process.exit(2);
}
const doFetch = !args.includes("--no-fetch");

async function git(...gitArgs) {
  const { stdout } = await execFile("git", gitArgs, { encoding: "utf8" });
  return stdout.trim();
}

if (doFetch) {
  await git("fetch", "origin", "--prune");
}

const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
let upstream = null;
try {
  upstream = await git("rev-parse", "--abbrev-ref", "@{upstream}");
} catch {
  console.warn(
    `[freshness] ${branch} has no remote tracking branch; skipping behind-remote check (did you forget push -u?)`,
  );
}

const failures = [];
if (upstream) {
  const behindRemote = Number(await git("rev-list", "--count", `HEAD..${upstream}`));
  if (behindRemote > 0) {
    failures.push(
      `${branch} is behind ${upstream} by ${behindRemote} commits: run git merge --ff-only ${upstream}`,
    );
  }
}

let mainReport = "";
try {
  await git("rev-parse", "--verify", "origin/main^{commit}");
  const aheadMain = Number(await git("rev-list", "--count", `origin/main..HEAD`));
  const behindMain = Number(await git("rev-list", "--count", `HEAD..origin/main`));
  mainReport = `relative to origin/main: ahead ${aheadMain} / behind ${behindMain} (threshold ${maxBehindMain})`;
  if (behindMain > maxBehindMain) {
    const message = `behind origin/main by ${behindMain} commits, exceeding threshold of ${maxBehindMain}`;
    if (aheadMain === 0) {
      failures.push(`${message}: run git merge --ff-only origin/main or rebuild the branch`);
    } else {
      console.warn(
        `[freshness] warning: ${message}. This is a feature branch (ahead ${aheadMain}), ` +
          `so divergence is expected; if you want to align with main, first confirm PR status (do not blindly rebase with uncommitted changes).`,
      );
    }
  }
} catch {
  console.warn("[freshness] No remote origin/main found; skipping main divergence check.");
}

if (failures.length > 0) {
  console.error(`[freshness] Baseline is stale; refusing to work on outdated architecture (current branch: ${branch}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `[freshness] Branch is fresh: ${branch}${upstream ? ` (synced with ${upstream})` : ""}${
    mainReport ? `, ${mainReport}` : ""
  }`,
);

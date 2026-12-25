#!/usr/bin/env node
// specs/shipping-a-pr-skill.md "Checks and merge state": snapshot by default, bounded watch on request.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const MERGE_STATE_ACTIONS = {
  CLEAN: { ready: true, action: "Merge-ready: required checks pass and the branch is up to date." },
  UNSTABLE: { ready: true, action: "Mergeable, but a non-required check is failing; report it and let the user decide." },
  HAS_HOOKS: { ready: true, action: "Mergeable; pre-receive hooks run on merge. Report that, do not wait." },
  BEHIND: { ready: false, action: "Branch is behind the base: follow syncing.md, then snapshot again." },
  DIRTY: { ready: false, action: "Merge conflicts: follow syncing.md, then snapshot again." },
  BLOCKED: { ready: false, action: "Blocked by required checks, reviews or rules: name which one; fix failing branch-caused checks, never bypass." },
  DRAFT: { ready: false, action: "Draft pull request: only the user may mark it ready." },
  UNKNOWN: { ready: false, action: "GitHub has not computed the merge state yet: snapshot again shortly." },
};

export function classifyChecks(checks) {
  const counts = { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0 };
  for (const check of checks) {
    const bucket = Object.hasOwn(counts, check.bucket) ? check.bucket : "pending";
    counts[bucket] += 1;
  }
  return counts;
}

async function gh(bin, args) {
  try {
    const { stdout } = await run(bin, args, { maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    // gh pr checks exits non-zero for failing or pending checks but still prints the JSON.
    if (typeof error.stdout === "string" && error.stdout.trim().startsWith("[")) return error.stdout;
    throw error;
  }
}

export async function snapshot({ bin = "gh", pr } = {}) {
  const target = pr ? [String(pr)] : [];
  const view = JSON.parse(await gh(bin, ["pr", "view", ...target, "--json", "number,url,state,isDraft,mergeable,mergeStateStatus,headRefOid,reviewDecision"]));
  const checks = JSON.parse((await gh(bin, ["pr", "checks", ...target, "--json", "name,bucket,state,link"])) || "[]");
  const counts = classifyChecks(checks);
  const mergeState = view.isDraft ? "DRAFT" : view.mergeStateStatus || "UNKNOWN";
  const known = MERGE_STATE_ACTIONS[mergeState];
  return {
    pr: view.number,
    url: view.url,
    state: view.state,
    head: view.headRefOid,
    mergeState,
    mergeable: view.mergeable,
    reviewDecision: view.reviewDecision || null,
    checks: counts,
    failing: checks.filter((check) => check.bucket === "fail").map((check) => ({ name: check.name, link: check.link })),
    pending: checks.filter((check) => !["pass", "fail", "skipping", "cancel"].includes(check.bucket)).map((check) => check.name),
    ready: Boolean(known?.ready) && counts.pending === 0,
    action: known?.action ?? `Unrecognized merge state ${mergeState}: report it verbatim and do not claim readiness.`,
    settled: counts.pending === 0 && mergeState !== "UNKNOWN",
  };
}

export async function status({ wait = false, intervalMs = 30000, timeoutMs = 1800000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ...options } = {}) {
  let polls = 1;
  let result = await snapshot(options);
  if (!wait) return { mode: "snapshot", polls, timedOut: false, ...result };
  const deadline = Date.now() + timeoutMs;
  while (!result.settled && Date.now() < deadline) {
    await sleep(intervalMs);
    polls += 1;
    result = await snapshot(options);
  }
  return { mode: "wait", polls, timedOut: !result.settled, ...result };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const result = await status({
    wait: args.includes("--wait"),
    pr: value("--pr"),
    bin: value("--gh") ?? "gh",
    intervalMs: value("--interval-ms") === undefined ? undefined : Number(value("--interval-ms")),
    timeoutMs: value("--timeout-ms") === undefined ? undefined : Number(value("--timeout-ms")),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.timedOut ? 2 : 0;
}

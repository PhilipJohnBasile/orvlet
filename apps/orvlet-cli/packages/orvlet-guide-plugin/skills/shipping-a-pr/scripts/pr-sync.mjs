#!/usr/bin/env node
// specs/shipping-a-pr-skill.md "Syncing": fetch, rebase or merge, surface conflicts, scope invalidated
// evidence, push with --force-with-lease only from a clean tree.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(cwd, ...args) {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, out: stdout.trim() };
  } catch (error) {
    return { ok: false, out: String(error.stdout ?? "").trim(), err: String(error.stderr ?? "").trim() };
  }
}

async function must(cwd, ...args) {
  const result = await git(cwd, ...args);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.err || result.out}`);
  return result.out;
}

async function gitPath(cwd, name) {
  return (await must(cwd, "rev-parse", "--path-format=absolute", "--git-path", name));
}

export async function operationInProgress(cwd) {
  for (const name of ["rebase-merge", "rebase-apply", "MERGE_HEAD"]) if (existsSync(await gitPath(cwd, name))) return true;
  return false;
}

export function matchesInput(input, file) {
  return input.endsWith("/") ? file.startsWith(input) : file === input;
}

export function assessEvidence(evidence, changedFiles) {
  return evidence.map((entry) => {
    const inputs = Array.isArray(entry.inputs) ? entry.inputs : [];
    const touched = inputs.flatMap((input) => changedFiles.filter((file) => matchesInput(input, file)));
    const unknownInputs = inputs.length === 0;
    return {
      command: entry.command,
      verdict: unknownInputs || touched.length > 0 ? "invalidated" : "still-valid",
      reason: unknownInputs ? "no declared inputs, so it cannot be shown to be unaffected" : touched.length > 0 ? `inputs changed: ${[...new Set(touched)].join(", ")}` : "no declared input differs from the tree it was run on",
    };
  });
}

async function conflictReport(cwd) {
  const files = (await must(cwd, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
  const report = [];
  for (const file of files) {
    const stages = (await must(cwd, "ls-files", "-u", "--", file)).split("\n").filter(Boolean).map((line) => line.split(/\s+/u));
    const blob = (stage) => stages.find((entry) => entry[2] === String(stage))?.[1] ?? null;
    report.push({ file, base: blob(1), ours: blob(2), theirs: blob(3), show: { ours: `git show :2:${file}`, theirs: `git show :3:${file}` } });
  }
  return report;
}

export async function sync({ cwd, base = "origin/main", mode = "auto", remote = "origin", evidencePath, push = false, finish = false }) {
  const statePath = await gitPath(cwd, "orvlet-pr-sync.json");
  const branch = await must(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  const result = { branch, base, mode: null, status: null, conflicts: [], evidence: [], pushed: false, push: null };

  if (!finish) {
    if (await operationInProgress(cwd)) return { ...result, status: "refused", message: "A rebase or merge is already in progress; resolve it, then run with --finish." };
    if ((await must(cwd, "status", "--porcelain")) !== "") return { ...result, status: "refused", message: "Working tree is not clean; commit or stash first." };
    const oldHead = await must(cwd, "rev-parse", "HEAD");
    const leaseSha = (await git(cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`)).out || null;
    await must(cwd, "fetch", base.split("/")[0]);
    const behind = Number(await must(cwd, "rev-list", "--count", `HEAD..${base}`));
    const merges = (await must(cwd, "rev-list", "--merges", "--count", `${base}..HEAD`)) !== "0";
    result.mode = mode === "auto" ? (merges ? "merge" : "rebase") : mode;
    await writeFile(statePath, JSON.stringify({ oldHead, mode: result.mode, behind, leaseSha }));
    if (behind === 0) {
      result.status = "current";
    } else {
      const step = result.mode === "merge" ? await git(cwd, "merge", "--no-edit", base) : await git(cwd, "rebase", base);
      if (!step.ok) {
        result.conflicts = await conflictReport(cwd);
        if (result.conflicts.length === 0) throw new Error(`sync failed without conflicts: ${step.err || step.out}`);
        return { ...result, status: "conflict", message: "Read both sides of every conflict, resolve, git add, continue the rebase or commit the merge, then run with --finish." };
      }
      result.status = "synced";
    }
  } else {
    if (await operationInProgress(cwd)) return { ...result, status: "refused", message: "The rebase or merge is not finished; continue or abort it first." };
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    result.mode = saved.mode;
    result.status = "synced";
  }

  const saved = JSON.parse(await readFile(statePath, "utf8"));
  const head = await must(cwd, "rev-parse", "HEAD");
  const changed = head === saved.oldHead ? [] : (await must(cwd, "diff", "--name-only", saved.oldHead, head)).split("\n").filter(Boolean);
  result.changedSincePrior = changed;
  if (evidencePath) result.evidence = assessEvidence(JSON.parse(await readFile(evidencePath, "utf8")), changed);

  if (push) {
    const clean = (await must(cwd, "status", "--porcelain")) === "" && !(await operationInProgress(cwd));
    if (!clean) return { ...result, push: "refused: tree is not clean" };
    if (head === saved.oldHead) return { ...result, push: "nothing to push: history unchanged" };
    let args;
    if (!saved.leaseSha) args = ["push", "-u", remote, `HEAD:refs/heads/${branch}`];
    else if (saved.mode === "merge") args = ["push", remote, `HEAD:refs/heads/${branch}`];
    else args = ["push", `--force-with-lease=refs/heads/${branch}:${saved.leaseSha}`, remote, `HEAD:refs/heads/${branch}`];
    const pushed = await git(cwd, ...args);
    result.pushed = pushed.ok;
    result.push = pushed.ok ? `git ${args.join(" ")}` : `rejected: ${pushed.err}`;
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const result = await sync({
    cwd: process.cwd(),
    base: value("--base"),
    mode: value("--mode"),
    remote: value("--remote"),
    evidencePath: value("--evidence"),
    push: args.includes("--push"),
    finish: args.includes("--finish"),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = ["conflict", "refused"].includes(result.status) ? 2 : 0;
}

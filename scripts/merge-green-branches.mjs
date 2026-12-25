#!/usr/bin/env node
// Merge only the agent branches whose changed files pass lint, then gate the combined result.
// A red, conflicting or oversized branch is never merged: its agent gets a note and the base stays green.
// Maintainer tooling (specs/green-branch-merging.md); no network, no push, no branch deletion.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_GATES = ["pnpm typecheck", "pnpm lint", "pnpm architecture:check", "pnpm check:english"];
const SOURCE_FILE = /\.(?:ts|tsx|mjs|js)$/u;
const LARGE_BLOB_BYTES = 20_000_000;

function usage() {
  console.error(`usage: merge-green-branches.mjs --repo <checkout> --base <branch> --inbox <dir>
  [--prefix <branch-prefix>] [--gate <command>]… [--lint-command <command>]
  [--log-dir <dir>] [--max-blob-bytes <n>] [--dry-run]`);
}

function parseArgs(argv) {
  const options = { gates: [], dryRun: false, maxBlobBytes: LARGE_BLOB_BYTES };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      index += 1;
      return next;
    };
    if (flag === "--repo") options.repo = resolve(value());
    else if (flag === "--base") options.base = value();
    else if (flag === "--inbox") options.inbox = resolve(value());
    else if (flag === "--prefix") options.prefix = value();
    else if (flag === "--gate") options.gates.push(value());
    else if (flag === "--lint-command") options.lintCommand = value();
    else if (flag === "--log-dir") options.logDir = resolve(value());
    else if (flag === "--max-blob-bytes") options.maxBlobBytes = Number(value());
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--help" || flag === "-h") { usage(); process.exit(0); }
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!options.repo || !options.base || !options.inbox) throw new Error("--repo, --base and --inbox are required");
  if (!Number.isFinite(options.maxBlobBytes) || options.maxBlobBytes <= 0) throw new Error("--max-blob-bytes must be positive");
  options.gates = options.gates.length ? options.gates : DEFAULT_GATES;
  options.lintCommand ??= "pnpm exec oxlint";
  options.logDir ??= join(options.inbox, "logs");
  return options;
}

function git(repo, args, input) {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function mustGit(repo, args, input) {
  const result = git(repo, args, input);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function notePath(inbox, branch) {
  const safe = branch.replace(/[^A-Za-z0-9._-]+/gu, "-");
  return join(inbox, `RED-${safe}.md`);
}

function writeNote(inbox, branch, base, cause, detail) {
  mkdirSync(inbox, { recursive: true });
  const path = notePath(inbox, branch);
  const separator = existsSync(path) ? "\n" : "";
  const body = `${separator}## ${new Date().toISOString()} — ${branch}\n\n` +
    `merge-green-branches: your branch was NOT merged into \`${base}\`.\n\n` +
    `Cause: ${cause}\n\n${detail.trim()}\n\n` +
    `Next: merge \`${base}\` into \`${branch}\`, fix the cause, run \`pnpm lint\`, \`pnpm typecheck\`, ` +
    "`pnpm architecture:check` and `pnpm check:english` green, then commit.\n";
  writeFileSync(path, existsSync(path) ? "" : "# Agent merge notes\n\n", { flag: "a" });
  appendFileSync(path, body);
  return path;
}

function changedSourceFiles(repo, from, to) {
  return mustGit(repo, ["diff", "--name-only", "--diff-filter=AM", `${from}..${to}`])
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file && SOURCE_FILE.test(file) && !file.startsWith("docs/"));
}

function oversizedBlob(repo, base, branch, limit) {
  const objects = mustGit(repo, ["rev-list", "--objects", `${base}..${branch}`]);
  if (!objects.trim()) return null;
  const checked = spawnSync("git", ["-C", repo, "cat-file", "--batch-check=%(objecttype) %(objectsize) %(rest)"], {
    encoding: "utf8",
    input: objects,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (checked.status !== 0) throw new Error(`git cat-file failed: ${(checked.stderr || "").trim()}`);
  for (const line of checked.stdout.split("\n")) {
    if (!line.startsWith("blob ")) continue;
    const [, sizeText, ...rest] = line.split(" ");
    const size = Number(sizeText);
    if (size > limit) return { path: rest.join(" "), size };
  }
  return null;
}

function runGate(repo, command, logPath) {
  const result = spawnSync("sh", ["-c", command], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, CI: process.env.CI ?? "1" },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  mkdirSync(join(logPath, ".."), { recursive: true });
  writeFileSync(logPath, output);
  return { status: result.status ?? 1, output };
}

function lintChanged(repo, command, files, logPath) {
  const commandLine = `${command} ${files.map(shellQuote).join(" ")}`;
  const result = spawnSync("sh", ["-c", commandLine], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  mkdirSync(join(logPath, ".."), { recursive: true });
  writeFileSync(logPath, output);
  return { status: result.status ?? 1, output };
}

function firstLines(text, count = 6) {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.slice(0, count).join("\n") || "(no output)";
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { repo, base, inbox } = options;
  if (git(repo, ["rev-parse", "--verify", "--quiet", base]).status !== 0) {
    throw new Error(`base branch ${base} does not exist in ${repo}`);
  }
  const dirty = mustGit(repo, ["status", "--porcelain", "--untracked-files=no"]).trim();
  if (dirty) throw new Error(`refusing to merge in a dirty checkout:\n${dirty}`);
  const current = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
  if (current !== base) throw new Error(`check out the base branch first (base ${base}, current ${current || "detached"})`);
  const baseBefore = mustGit(repo, ["rev-parse", base]).trim();

  const branches = mustGit(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .split("\n")
    .map((line) => line.trim())
    .filter((branch) => branch && branch !== base && (!options.prefix || branch.startsWith(options.prefix)))
    .sort();

  const candidates = [];
  for (const branch of branches) {
    const ahead = Number(mustGit(repo, ["rev-list", "--count", `${base}..${branch}`]).trim());
    if (ahead > 0) candidates.push({ branch, ahead });
  }

  if (options.dryRun) {
    console.log(`merge-green: dry-run base=${base} candidates=${candidates.map((entry) => entry.branch).join(",") || "(none)"}`);
    return 0;
  }

  const merged = [];
  let skipped = 0;
  for (const { branch } of candidates) {
    const preMerge = mustGit(repo, ["rev-parse", base]).trim();
    const oversized = oversizedBlob(repo, base, branch, options.maxBlobBytes);
    if (oversized) {
      const path = writeNote(inbox, branch, base, "branch carries a large blob",
        `\`${oversized.path}\` is ${oversized.size} bytes (limit ${options.maxBlobBytes}). Move model weights and caches out of Git.`);
      console.log(`SKIP-BIG ${branch} ${path}`);
      skipped += 1;
      continue;
    }
    const merge = git(repo, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${branch} [skip ci]`, branch]);
    if (merge.status !== 0) {
      git(repo, ["merge", "--abort"]);
      const path = writeNote(inbox, branch, base, "branch conflicts with the base",
        `\`git merge --no-ff ${branch}\` failed:\n\n\`\`\`\n${firstLines(`${merge.stdout}\n${merge.stderr}`, 20)}\n\`\`\``);
      console.log(`CONFLICT ${branch} ${path}`);
      skipped += 1;
      continue;
    }
    const files = changedSourceFiles(repo, preMerge, "HEAD");
    if (files.length) {
      const logPath = join(options.logDir, `lint-${branch.replace(/[^A-Za-z0-9._-]+/gu, "-")}.log`);
      const lint = lintChanged(repo, options.lintCommand, files, logPath);
      if (lint.status !== 0) {
        mustGit(repo, ["reset", "--hard", preMerge]);
        const path = writeNote(inbox, branch, base, "changed files fail lint",
          `\`${options.lintCommand} ${files.join(" ")}\` exited ${lint.status}. Log: \`${logPath}\`.\n\n` +
          `\`\`\`\n${firstLines(lint.output)}\n\`\`\``);
        console.log(`RED-LINT ${branch} ${path}`);
        skipped += 1;
        continue;
      }
    }
    merged.push({ branch, preMerge });
    console.log(`merged ${branch}`);
  }

  if (merged.length === 0) {
    console.log(`merge-green: merged=0 skipped=${skipped} base=${baseBefore} result=noop`);
    return 0;
  }

  for (const [index, gate] of options.gates.entries()) {
    const logPath = join(options.logDir, `gate-${index + 1}.log`);
    const result = runGate(repo, gate, logPath);
    if (result.status === 0) {
      console.log(`gate ok ${gate}`);
      continue;
    }
    mustGit(repo, ["reset", "--hard", baseBefore]);
    for (const { branch } of merged) {
      const path = writeNote(inbox, branch, base, "full gates fail on the combined result",
        `\`${gate}\` exited ${result.status} after merging ${merged.map((entry) => entry.branch).join(", ")}. ` +
        `The base was reset to \`${baseBefore}\`, so nothing from this cycle was kept. Log: \`${logPath}\`.\n\n` +
        `\`\`\`\n${firstLines(result.output)}\n\`\`\``);
      console.log(`RED-GATE ${branch} ${path}`);
    }
    console.log(`merge-green: merged=0 rolledBack=${merged.length} skipped=${skipped} base=${baseBefore} result=red`);
    return 1;
  }

  console.log(`merge-green: merged=${merged.length} skipped=${skipped} base=${baseBefore} result=green`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`merge-green: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}

#!/usr/bin/env node
// Row 3297 variant: also answers `gh api graphql`. A stateful fake `gh` for source-app acceptance (no network). State and call log paths: fake-gh-config.json next to this script. Understands only the calls the pull request pane makes; anything else exits 1.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
// The app runs gh with a filtered environment, so the paths come from a file next to this script.
const config = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fake-gh-config.json"), "utf8"));
const statePath = config.state;
appendFileSync(config.log, `${args.join(" ")}\n`);
const read = () => JSON.parse(readFileSync(statePath, "utf8"));
const write = (state) => writeFileSync(statePath, JSON.stringify(state));
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const [a, b] = args;
const state = read();

const authMode = state.auth ?? "ok";
if (a === "--version") out("gh version 2.99.0\n");
else if (a === "auth" && b === "status") {
  // state.auth: "ok" (signed in), "signed-out", or "hang" (never answers in time).
  if (authMode === "hang") await new Promise((resolve) => setTimeout(resolve, 60_000));
  if (authMode !== "ok") {
    process.stderr.write("You are not logged into any GitHub hosts. To log in, run: gh auth login\n");
    process.exit(1);
  }
  out("github.com\n  Logged in to github.com account fixture\n");
} else if (a === "auth" && b === "token") out("gho_fixture_not_a_real_token\n"); // Handed back to this same fake as GH_TOKEN.
else if (a === "auth") out("");
else if (authMode !== "ok" && a === "pr") {
  process.stderr.write("To get started with GitHub CLI, please run:  gh auth login\n");
  process.exit(4);
}
else if (a === "pr" && b === "view") {
  if (!state.pr) {
    process.stderr.write("no pull requests found for branch\n");
    process.exit(1);
  }
  out(state.pr);
} else if (a === "pr" && b === "checks") out("[]");
else if (a === "pr" && b === "ready") write({ ...state, pr: { ...state.pr, isDraft: false } });
else if (a === "pr" && b === "reopen") write({ ...state, pr: { ...state.pr, state: "OPEN" } });
else if (a === "pr" && b === "merge") {
  const match = args.find((arg) => arg.startsWith("--match-head-commit="));
  if (match?.split("=")[1] !== state.pr.headRefOid) {
    process.stderr.write("head commit changed\n");
    process.exit(1);
  }
  write({ ...state, pr: { ...state.pr, state: "MERGED" }, merged: args.filter((arg) => ["--merge", "--squash", "--rebase"].includes(arg)) });
} else if (a === "repo" && b === "view") out(state.repo);
else if (a === "api" && args.includes("--method=DELETE")) write({ ...state, deletedRefs: [...(state.deletedRefs ?? []), args.at(-1)] });
else if (a === "api" && b === "graphql") {
  // Row 3297: the pull request id read and the auto-merge mutation. state.graphqlMode "reject-stack" models a host without includeStack.
  const query = args.find((arg) => arg.startsWith("query=")) ?? "";
  const threadId = args.find((arg) => arg.startsWith("threadId="))?.slice("threadId=".length);
  // Row 3290: review threads. state.threads lists them; state.threadOwners maps a thread node id to the PR that really owns it.
  if (/reviewThreads\(first/u.test(query)) {
    out({ data: { repository: { pullRequest: { title: state.pr.title, headRefOid: state.pr.headRefOid, reviewThreads: { totalCount: (state.threads ?? []).length, nodes: state.threads ?? [] } } } } });
  } else if (/node\(id:\$threadId\)/u.test(query)) {
    out({ data: { node: state.threadOwners?.[threadId] ?? null } });
  } else if (/(un)?resolveReviewThread/u.test(query)) {
    const resolved = !/unresolveReviewThread/u.test(query);
    write({ ...state, threadMutations: [...(state.threadMutations ?? []), { threadId, resolved }] });
    out({ data: { [resolved ? "resolveReviewThread" : "unresolveReviewThread"]: { thread: { id: threadId, isResolved: resolved } } } });
  } else if (/enablePullRequestAutoMerge/u.test(query)) {
    if (state.graphqlMode === "reject-stack" && /includeStack/u.test(query)) {
      process.stderr.write("Field 'includeStack' is not defined on EnablePullRequestAutoMergeInput\n");
      process.exit(1);
    }
    write({ ...state, autoMerge: [...(state.autoMerge ?? []), query] });
    out({ data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR_row3297" } } } });
  } else out({ data: { repository: { pullRequest: { id: "PR_row3297" } } } });
} else if (a === "api") out("[]");
else {
  process.stderr.write(`fake gh: unsupported ${args.join(" ")}\n`);
  process.exit(1);
}

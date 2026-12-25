#!/usr/bin/env node
// A stateful fake `gh` for source-app acceptance (no network), as fake-gh-pr-state.mjs plus what rows 3044 and 3050 need:
// `gh api graphql` (the revert mutation, the pull request facts and the merge queue), the pull request's commits, and
// the merge subject/body that `gh pr merge` received (state.mergeArgs). State and call log paths: fake-gh-config.json
// next to this script. Anything it does not understand exits 1.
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
} else if (a === "auth" && b === "token") out("fixture-token\n");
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
  write({
    ...state,
    pr: { ...state.pr, state: "MERGED" },
    merged: args.filter((arg) => ["--merge", "--squash", "--rebase"].includes(arg)),
    mergeArgs: args.filter((arg) => arg.startsWith("--subject=") || arg.startsWith("--body=")),
  });
}
else if (a === "api" && b === "graphql") {
  const query = args.find((arg) => arg.startsWith("query="))?.slice("query=".length) ?? "";
  if (query.includes("revertPullRequest(")) {
    write({ ...state, revertCalls: (state.revertCalls ?? 0) + 1 });
    if (state.revertFail) {
      process.stderr.write("GraphQL: Pull request could not be reverted automatically\n");
      process.exit(1);
    }
    out({ data: { revertPullRequest: { revertPullRequest: { number: 88, url: "https://github.com/acme/widgets/pull/88", title: `Revert "${state.pr.title}"` } } } });
  } else if (query.includes("mergeQueue")) out({ data: { repository: { mergeQueue: state.mergeQueue ? { id: "MQ" } : null } } });
  else if (query.includes("merged title")) out({ data: { repository: { pullRequest: { id: "PR_7", merged: state.pr.state === "MERGED", title: state.pr.title } } } });
  else if (query.includes("baseRefName")) out({ data: { repository: { pullRequest: { baseRefName: state.pr.baseRefName, headRefName: state.pr.headRefName, title: state.pr.title } } } });
  else out({ data: {} });
} else if (a === "api" && args.some((arg) => arg.includes("/pulls/") && arg.includes("/commits"))) out(state.commits ?? []); else if (a === "repo" && b === "view") out(state.repo);
else if (a === "api" && args.includes("--method=DELETE")) write({ ...state, deletedRefs: [...(state.deletedRefs ?? []), args.at(-1)] });
else if (a === "api" && args.some((arg) => /\/issues\/\d+\/comments/u.test(arg))) out(state.issueComments ?? []);
else if (a === "api") out("[]");
else {
  process.stderr.write(`fake gh: unsupported ${args.join(" ")}\n`);
  process.exit(1);
}

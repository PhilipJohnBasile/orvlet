#!/usr/bin/env node
// Stateful fake `gh` for the row 3185 acceptance: one open pull request whose files carry GitHub viewer states.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fake-gh-config.json"), "utf8"));
appendFileSync(config.log, `${args.join(" ")}\n`);
const state = JSON.parse(readFileSync(config.state, "utf8"));
const write = (next) => writeFileSync(config.state, JSON.stringify(next));
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const fail = (message, code = 1) => { process.stderr.write(`${message}\n`); process.exit(code); };
const [a, b] = args;
const variable = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

if (a === "--version") out("gh version 2.99.0\n");
else if (a === "auth" && b === "status") out("github.com\n  Logged in to github.com account fixture\n");
else if (a === "auth" && b === "token") out("fixture-token\n");
else if (a === "auth") out("");
else if (a === "pr" && b === "view") {
  if (!state.pr) fail("no pull requests found for branch");
  out(state.pr);
} else if (a === "pr" && b === "checks") out("[]");
else if (a === "repo" && b === "view") out(state.repo);
else if (a === "api" && b === "graphql") {
  const query = args.find((arg) => arg.startsWith("query="))?.slice("query=".length) ?? "";
  if (query.includes("viewerViewedState")) {
    out({ data: { repository: { pullRequest: { files: { nodes: Object.entries(state.files).map(([path, viewerViewedState]) => ({ path, viewerViewedState })), pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  } else if (query.includes("OrvletPullRequestId")) out({ data: { repository: { pullRequest: { id: "PR_7" } } } });
  else if (query.includes("markFileAsViewed") || query.includes("unmarkFileAsViewed")) {
    const path = variable("path");
    const viewed = !query.includes("unmarkFileAsViewed");
    if (state.failMark) fail("GraphQL: Resource not accessible by personal access token");
    write({ ...state, files: { ...state.files, [path]: viewed ? "VIEWED" : "UNVIEWED" }, markCalls: [...(state.markCalls ?? []), { path, viewed }] });
    out({ data: {} });
  } else out({ data: {} });
} else if (a === "api") out("[]");
else fail(`fake gh: unsupported ${args.join(" ")}`);

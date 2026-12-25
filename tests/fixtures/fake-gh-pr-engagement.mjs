#!/usr/bin/env node
// A stateful fake `gh` for the row 3184 acceptance (no network): labels, reactions, review threads, description
// checkboxes, close-many and waiting fork workflows. State and call log paths come from fake-gh-config.json next to this script.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fake-gh-config.json"), "utf8"));
const read = () => JSON.parse(readFileSync(config.state, "utf8"));
const write = (state) => writeFileSync(config.state, JSON.stringify(state));
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const fail = (message, code = 1) => { process.stderr.write(`${message}\n`); process.exit(code); };
const [a, b] = args;
let stdin = "";
if (a === "api" && args.includes("--input")) stdin = readFileSync(0, "utf8");
appendFileSync(config.log, `${args.join(" ")}${stdin ? ` <<< ${stdin}` : ""}\n`);
const state = read();
const method = (args.find((arg) => arg.startsWith("--method=")) ?? "--method=GET").slice("--method=".length);
const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
const prView = (pr) => ({ ...pr, labels: pr.labels.map((name) => ({ name })) });

if (a === "--version") out("gh version 2.99.0\n");
else if (a === "auth" && b === "status") out("github.com\n  Logged in to github.com account fixture\n");
else if (a === "auth" && b === "token") out("fixture-token\n");
else if (a === "auth") out("");
else if (a === "pr" && b === "view") out(prView(state.prs.find((pr) => String(pr.number) === args[2]) ?? state.prs[0]));
else if (a === "pr" && b === "list") out(state.prs.filter((pr) => pr.state === "OPEN").map(prView));
else if (a === "pr" && b === "checks") out("[]");
else if (a === "repo" && b === "view") out(state.repo);
else if (a === "api" && b === "graphql") {
  const query = args.find((arg) => arg.startsWith("query="))?.slice("query=".length) ?? "";
  if (query.includes("reviewThreads")) {
    out({ data: { repository: { pullRequest: { title: state.prs[0].title, headRefOid: state.prs[0].headRefOid, reviewThreads: { totalCount: state.threads.length, nodes: state.threads.map((thread) => ({
      id: thread.id, isResolved: thread.isResolved, resolvedBy: thread.isResolved ? { login: "fixture" } : null, path: thread.path, originalLine: 3,
      comments: { nodes: [{ databaseId: thread.commentId, author: { login: "reviewer" }, body: thread.body, url: `https://github.com/acme/widgets/pull/7#discussion_r${thread.commentId}`, originalCommit: { oid: state.prs[0].headRefOid } }] },
    })) } } } } });
  } else if (query.includes("resolveReviewThread") || query.includes("unresolveReviewThread")) {
    const id = args.find((arg) => arg.startsWith("threadId="))?.slice("threadId=".length);
    const resolved = !query.includes("unresolveReviewThread");
    if (state.failThreads) fail("GraphQL: Resource not accessible by integration");
    write({ ...state, threads: state.threads.map((thread) => (thread.id === id ? { ...thread, isResolved: resolved } : thread)), resolveCalls: [...(state.resolveCalls ?? []), { id, resolved }] });
    out({ data: { thread: { id, isResolved: resolved } } });
  } else out({ data: {} });
} else if (a === "api") {
  const body = stdin ? JSON.parse(stdin) : {};
  // state.failPaths: "METHOD path-substring" entries the host refuses (the refused-write control of each write).
  if ((state.failPaths ?? []).some((entry) => { const [m, ...rest] = entry.split(" "); return m === method && path.includes(rest.join(" ")); })) {
    fail("HTTP 403: Resource not accessible by integration");
  }
  let match;
  if ((match = /\/issues\/(\d+)\/labels\/(.+)$/u.exec(path)) && method === "DELETE") {
    const pr = state.prs.find((p) => String(p.number) === match[1]);
    if (state.failLabels) fail("HTTP 403: Must have admin rights to Repository. (https://api.github.com/repos/acme/widgets/issues/7/labels)");
    pr.labels = pr.labels.filter((name) => name !== decodeURIComponent(match[2]));
    write(state);
    out(pr.labels.map((name) => ({ name })));
  } else if ((match = /\/issues\/(\d+)\/labels$/u.exec(path)) && method === "POST") {
    const pr = state.prs.find((p) => String(p.number) === match[1]);
    if (state.failLabels) fail("HTTP 403: Must have admin rights to Repository. (https://api.github.com/repos/acme/widgets/issues/7/labels)");
    pr.labels = [...new Set([...pr.labels, ...body.labels])];
    write(state);
    out(pr.labels.map((name) => ({ name })));
  } else if (/\/labels\?per_page/u.test(path)) out(state.repoLabels);
  else if (/\/pulls\/comments\/(\d+)\/reactions$/u.test(path)) {
    write({ ...state, reactions: [...(state.reactions ?? []), { path, content: body.content }] });
    out({ id: 1, content: body.content });
  } else if (/\/pulls\/\d+\/comments\/\d+\/replies$/u.test(path)) {
    write({ ...state, replies: [...(state.replies ?? []), { path, body: body.body }] });
    out({ id: 9001 });
  } else if ((match = /\/pulls\/(\d+)$/u.exec(path)) && method === "GET") out(state.prs.find((p) => String(p.number) === match[1]) ? { body: state.prs.find((p) => String(p.number) === match[1]).body, head: { sha: state.prs[0].headRefOid } } : {});
  else if ((match = /\/pulls\/(\d+)$/u.exec(path)) && method === "PATCH") {
    const pr = state.prs.find((p) => String(p.number) === match[1]);
    if (body.state === "closed") {
      if (state.refuseClose?.includes(Number(match[1]))) fail("HTTP 422: Validation Failed (protected by a branch rule)");
      pr.state = "CLOSED";
    }
    if (typeof body.body === "string") { pr.body = body.body; state.bodyWrites = (state.bodyWrites ?? 0) + 1; }
    write(state);
    out({});
  } else if (/\/actions\/runs\?status=action_required/u.test(path)) out({ workflow_runs: state.waitingRuns ?? [] });
  else if ((match = /\/actions\/runs\/(\d+)\/approve$/u.exec(path))) {
    write({ ...state, waitingRuns: (state.waitingRuns ?? []).filter((run) => String(run.id) !== match[1]), approved: [...(state.approved ?? []), match[1]] });
    out({});
  } else out("[]");
} else fail(`fake gh: unsupported ${args.join(" ")}`);

#!/usr/bin/env node
// Row 3185 live check (specs/review-and-diff.md, "Viewed marks on a pull request"): walks the owner through
// marking a file viewed in Orvlet, confirming it on github.com, pushing a commit and seeing the file return as
// Changed. It uses YOUR `gh auth login` to read GitHub's own viewed state; it never writes to GitHub itself
// (the only write is the mark you click in Orvlet) and never prints a token.
//
//   node tests/live/review-viewed-github.row3185.mjs --repo OWNER/NAME --pr NUMBER --file PATH [--checkout DIR]
//
// Use a throwaway private repository with an open pull request that changes PATH. With --checkout DIR (a clone of
// the pull request's head branch) the script offers to push an empty commit for the "returns as Changed" step.
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const repo = args.get("repo");
const pr = Number(args.get("pr"));
const file = args.get("file");
const checkout = args.get("checkout");
if (!/^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") || !Number.isSafeInteger(pr) || pr < 1 || !file) {
  console.error("Usage: node tests/live/review-viewed-github.row3185.mjs --repo OWNER/NAME --pr NUMBER --file PATH [--checkout DIR]");
  process.exit(2);
}
const [owner, name] = repo.split("/");
const rl = createInterface({ input: process.stdin, output: process.stdout });
const results = [];

const viewedState = () => {
  const query = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){files(first:100){nodes{path viewerViewedState}}}}}";
  const out = execFileSync("gh", ["api", "graphql", "-f", `query=${query}`, "-F", `o=${owner}`, "-F", `n=${name}`, "-F", `p=${pr}`], { encoding: "utf8" });
  const nodes = JSON.parse(out).data.repository.pullRequest.files.nodes;
  const hit = nodes.find((node) => node.path === file);
  if (!hit) throw new Error(`${file} is not among the changed files of ${repo}#${pr}`);
  return hit.viewerViewedState;
};
const step = async (title, instruction, expected) => {
  console.log(`\n== ${title}\n${instruction}`);
  await rl.question("Press Enter when done... ");
  const state = viewedState();
  const ok = state === expected;
  results.push({ title, expected, state, ok });
  console.log(`${ok ? "PASS" : "FAIL"}: GitHub says ${file} is ${state} (expected ${expected}).`);
};

console.log(`Checking ${repo}#${pr}, file ${file}. GitHub user: ${execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim()}`);
const start = viewedState();
console.log(`Start state: ${start}. If it is VIEWED, un-mark it on github.com first.`);
await step("1. Mark viewed in Orvlet", `In Orvlet open this repository, check out the PR branch, open the Review pane, choose "All branch changes" (compare with the PR base) and tick Viewed on ${file}. The toolbar should say it syncs with GitHub (pull request #${pr}).`, "VIEWED");
console.log(`\n== 2. Confirm on github.com\nOpen https://github.com/${repo}/pull/${pr}/files and check ${file} shows as Viewed there.`);
await rl.question("Press Enter once you saw it... ");
let pushed = false;
if (checkout) {
  const answer = await rl.question(`\n== 3. Push a commit\nPush an empty commit from ${checkout} now? [y/N] `);
  if (answer.trim().toLowerCase() === "y") {
    execFileSync("git", ["-C", checkout, "commit", "--allow-empty", "-m", "row 3185 live check"], { stdio: "inherit" });
    execFileSync("git", ["-C", checkout, "push"], { stdio: "inherit" });
    pushed = true;
  }
}
if (!pushed) console.log(`\n== 3. Push a commit\nPush any commit that touches ${file} to the PR branch yourself.`);
console.log("GitHub resets a file's mark when the file itself changes, so the commit must modify the file (an empty commit leaves it VIEWED).");
const expected = await rl.question("Does your pushed commit modify the file? [y/N] ");
const changed = expected.trim().toLowerCase() === "y";
await step("4. Returns as Changed", `In Orvlet switch the Review pane to another source and back to "All branch changes" (GitHub is read each time that source is shown). ${file} should show as changed since viewed and the toolbar count should drop.`, changed ? "DISMISSED" : "VIEWED");
rl.close();
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} steps passed`);
console.log(JSON.stringify({ row: 3185, repo, pr, file, results }, null, 2));
process.exit(results.every((r) => r.ok) ? 0 : 1);

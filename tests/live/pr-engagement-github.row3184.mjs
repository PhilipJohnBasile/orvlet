#!/usr/bin/env node
// Row 3184 live check (specs/github.md, "Labels, reactions, thread replies and description checkboxes"): walks the owner
// through each write in Orvlet's pull request view and, after every step, reads GitHub's own state with YOUR
// `gh auth login` to confirm it. The script never writes to GitHub and never prints a token; every write is the click
// you make in Orvlet.
//
//   node tests/live/pr-engagement-github.row3184.mjs --repo OWNER/NAME --pr NUMBER --label LABEL \
//        --comment REVIEW_COMMENT_ID --thread-comment REVIEW_COMMENT_ID --checkbox-index N \
//        [--close 8,9] [--run WORKFLOW_RUN_ID]
//
// Use a throwaway private repository: a PR with an existing label LABEL in the repository, a review comment (id from the
// comment's URL, `#discussion_r<id>`), an open review thread, a description with a task list (`- [ ] item`), optionally
// other open PRs to close (--close) and a fork pull request whose workflow run waits for approval (--run).
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
const repo = args.get("repo");
const pr = Number(args.get("pr"));
const label = args.get("label");
const reactionComment = Number(args.get("comment"));
const threadComment = Number(args.get("thread-comment"));
const boxIndex = Number(args.get("checkbox-index"));
const closeList = (args.get("close") ?? "").split(",").map((n) => Number(n.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
const runId = args.get("run") ? Number(args.get("run")) : null;
if (!/^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") || !(pr > 0) || !label || !(reactionComment > 0) || !(threadComment > 0) || !(boxIndex >= 0)) {
  console.error("Usage: node tests/live/pr-engagement-github.row3184.mjs --repo OWNER/NAME --pr NUMBER --label LABEL --comment ID --thread-comment ID --checkbox-index N [--close 8,9] [--run RUN_ID]");
  process.exit(2);
}
const [owner, name] = repo.split("/");
const gh = (...a) => execFileSync("gh", a, { encoding: "utf8" });
const api = (path) => JSON.parse(gh("api", path));
const me = gh("api", "user", "--jq", ".login").trim();
const rl = createInterface({ input: process.stdin, output: process.stdout });
const results = [];

const labelsOnPr = () => api(`repos/${repo}/issues/${pr}/labels`).map((l) => l.name);
const myReactions = () => api(`repos/${repo}/pulls/comments/${reactionComment}/reactions`).filter((r) => r.user?.login === me).map((r) => r.content);
const threads = () => {
  const query = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{isResolved comments(first:50){totalCount nodes{databaseId}}}}}}}";
  const out = JSON.parse(gh("api", "graphql", "-f", `query=${query}`, "-F", `o=${owner}`, "-F", `n=${name}`, "-F", `p=${pr}`));
  return out.data.repository.pullRequest.reviewThreads.nodes;
};
const threadOf = () => threads().find((t) => t.comments.nodes.some((c) => c.databaseId === threadComment));
const boxes = () => [...(api(`repos/${repo}/pulls/${pr}`).body ?? "").matchAll(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/gmu)].map((m) => m[1] !== " ");
const prState = (n) => api(`repos/${repo}/pulls/${n}`).state;

const step = async (title, instruction, check) => {
  console.log(`\n== ${title}\n${instruction}`);
  await rl.question("Press Enter when done... ");
  let outcome;
  try { outcome = check(); } catch (error) { outcome = { ok: false, detail: String(error.message ?? error).slice(0, 200) }; }
  results.push({ title, ...outcome });
  console.log(`${outcome.ok ? "PASS" : "FAIL"}: ${outcome.detail}`);
};

console.log(`Checking ${repo}#${pr} as ${me}.`);
const startLabels = labelsOnPr();
const startReplies = threadOf()?.comments.totalCount ?? null;
if (startReplies === null) { console.error(`No review thread contains comment ${threadComment}.`); process.exit(2); }
const startBox = boxes()[boxIndex];
if (startBox === undefined) { console.error(`The description has no task-list item #${boxIndex}.`); process.exit(2); }
if (startLabels.includes(label)) { console.error(`${label} is already on the PR; remove it on GitHub first.`); process.exit(2); }

await step("1. Add a label", `In Orvlet's PR view (project's pull request section), search "${label}" under Labels and add it.`, () => ({ ok: labelsOnPr().includes(label), detail: `labels on the PR: ${labelsOnPr().join(", ") || "(none)"}` }));
await step("2. Remove the label", `Click the × on ${label} in Orvlet.`, () => ({ ok: !labelsOnPr().includes(label), detail: `labels on the PR: ${labelsOnPr().join(", ") || "(none)"}` }));
await step("3. React to a review comment", `Show threads and react with any emoji to the comment ${reactionComment} (remove your existing reaction first on github.com if you have one).`, () => ({ ok: myReactions().length > 0, detail: `your reactions on that comment: ${myReactions().join(", ") || "(none)"}` }));
await step("4. Reply to a review thread", `Reply to the thread of comment ${threadComment} from Orvlet (Reply, type, Post reply).`, () => { const now = threadOf()?.comments.totalCount ?? 0; return { ok: now > startReplies, detail: `thread comments ${startReplies} -> ${now}` }; });
await step("5. Resolve the thread", "Click Resolve on that thread in Orvlet.", () => ({ ok: threadOf()?.isResolved === true, detail: `thread resolved on GitHub: ${threadOf()?.isResolved}` }));
await step("6. Reopen the thread", "Click Reopen on that thread in Orvlet (restores the repo to its earlier state).", () => ({ ok: threadOf()?.isResolved === false, detail: `thread resolved on GitHub: ${threadOf()?.isResolved}` }));
await step(`7. Tick description checkbox #${boxIndex}`, `Tick (or untick) checklist item #${boxIndex} under "Description checklist" in Orvlet.`, () => ({ ok: boxes()[boxIndex] !== startBox, detail: `item #${boxIndex}: ${startBox} -> ${boxes()[boxIndex]}; the title and the other items are unchanged: ${JSON.stringify(boxes())}` }));
if (closeList.length > 0) {
  await step("8. Close many", `In Pull requests (Git Graph) tick or drag ${closeList.map((n) => `#${n}`).join(", ")} into the Close tray, review and confirm.`, () => { const states = closeList.map((n) => [n, prState(n)]); return { ok: states.every(([, s]) => s === "closed"), detail: states.map(([n, s]) => `#${n} ${s}`).join(", ") }; });
} else console.log("\n== 8. Close many: skipped (no --close given).");
if (runId) {
  const before = api(`repos/${repo}/actions/runs/${runId}`).status;
  console.log(`\nWorkflow run ${runId} is currently "${before}" (it must be "action_required").`);
  await step("9. Approve a waiting fork workflow", `In Orvlet's PR view of the fork PR, press "Approve and run" beside the waiting workflow.`, () => { const status = api(`repos/${repo}/actions/runs/${runId}`).status; return { ok: before === "action_required" && status !== "action_required", detail: `run status ${before} -> ${status}` }; });
} else console.log("\n== 9. Approve a waiting fork workflow: skipped (no --run given).");
console.log("\n== 10. Refusal (optional)\nSigned in as an account WITHOUT write access, try adding a label in Orvlet: it should show GitHub's own message (for example 'Must have admin rights') and change nothing.");
rl.close();
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} steps passed`);
console.log(JSON.stringify({ row: 3184, repo, pr, results }, null, 2));
process.exit(results.every((r) => r.ok) ? 0 : 1);

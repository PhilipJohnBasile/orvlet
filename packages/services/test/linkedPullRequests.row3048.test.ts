// Linked pull requests per task (row 3048, specs/linked-pull-requests.md) against a scripted reader and a
// temporary data folder. No network, no user data.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  groupLinkedPullRequests,
  settleEndedLinks,
  shouldReadLinkedPullRequest,
  summarizeLinkedPullRequests,
  type GitHubLinkedPullRequestFacts,
  type GitHubResult,
  type LinkedPullRequest,
} from "@orvlet/shared";
import { createLinkedPullRequestService } from "../src/git/linkedPullRequests.js";

type Facts = Record<string, GitHubLinkedPullRequestFacts>;
const key = (owner: string, repo: string, number: number) => `${owner}/${repo}#${number}`;
const pr = (owner: string, repo: string, number: number, head: string, base: string, state: GitHubLinkedPullRequestFacts["state"] = "open"): GitHubLinkedPullRequestFacts => ({
  host: "github.com", owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}`, title: `PR ${number}`, headRefName: head, baseRefName: base, state,
});

async function setup(facts: Facts) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-linked-prs-"));
  let time = 1_000_000;
  const reads: string[] = [];
  const service = createLinkedPullRequestService(
    {
      readLinkedPullRequest: async (request): Promise<GitHubResult<GitHubLinkedPullRequestFacts>> => {
        const owner = request.owner ?? "acme";
        const repo = request.repo ?? "widgets";
        if ((request.host ?? "github.com") !== "github.com") return { ok: false, error: { code: "failed", message: "A linked pull request must be on the same host as this project." } };
        reads.push(key(owner, repo, request.number));
        const found = facts[key(owner, repo, request.number)];
        return found ? { ok: true, value: found } : { ok: false, error: { code: "not-found", message: "not found" } };
      },
    },
    { dataRoot: () => dir, now: () => time },
  );
  return { service, reads, advance: (ms: number) => (time += ms), cleanup: () => rm(dir, { recursive: true, force: true }) };
}
const target = { workspacePath: "/repo", taskId: "task-1" };

test("links several pull requests, including another repository on the same host, and refuses a different host", async () => {
  const facts: Facts = {
    [key("acme", "widgets", 12)]: pr("acme", "widgets", 12, "a", "main"),
    [key("acme", "gadgets", 7)]: pr("acme", "gadgets", 7, "x", "main"),
  };
  const { service, cleanup } = await setup(facts);
  try {
    await service.linkPullRequest({ ...target, reference: "12" });
    const second = await service.linkPullRequest({ ...target, reference: "https://github.com/acme/gadgets/pull/7" });
    assert.ok(second.ok);
    assert.deepEqual(second.value.links.map((l) => `${l.repo}#${l.number}`), ["widgets#12", "gadgets#7"]);
    assert.equal(summarizeLinkedPullRequests(second.value.links), "#12 +1");
    const other = await service.linkPullRequest({ ...target, reference: "https://git.example.test/acme/gadgets/pull/7" });
    assert.equal(other.ok, false);
    const dup = await service.linkPullRequest({ ...target, reference: "12" });
    assert.equal(dup.ok, false);
  } finally {
    await cleanup();
  }
});

test("a stack of linked reviews is grouped, summarised and unlinked one at a time; an unlinked detected link stays gone", async () => {
  const facts: Facts = {
    [key("acme", "widgets", 1)]: pr("acme", "widgets", 1, "s1", "main"),
    [key("acme", "widgets", 2)]: pr("acme", "widgets", 2, "s2", "s1"),
    [key("acme", "widgets", 3)]: pr("acme", "widgets", 3, "s3", "s2"),
  };
  const { service, cleanup } = await setup(facts);
  try {
    for (const n of [1, 2, 3]) await service.linkPullRequest({ ...target, reference: String(n) });
    const listed = await service.listLinkedPullRequests(target);
    assert.ok(listed.ok);
    assert.equal(listed.value.stacks.length, 1);
    assert.deepEqual(listed.value.stacks[0]!.layers.map((l) => l.number), [1, 2, 3]);
    assert.equal(summarizeLinkedPullRequests(listed.value.links), "Stack of 3");
    const unlinked = await service.unlinkPullRequest({ ...target, key: "github.com/acme/widgets#2" });
    assert.ok(unlinked.ok);
    assert.deepEqual(unlinked.value.links.map((l) => l.number), [1, 3]);
    assert.equal(unlinked.value.stacks.length, 0);
    // A link the transcript detected comes in once and stays removed after an unlink.
    const detected = { host: "github.com", owner: "acme", repo: "widgets", number: 9, url: "https://github.com/acme/widgets/pull/9" };
    const first = await service.listLinkedPullRequests({ ...target, detected: [detected] });
    assert.ok(first.ok);
    assert.ok(first.value.links.some((l) => l.number === 9 && l.origin === "detected"));
    await service.unlinkPullRequest({ ...target, key: "github.com/acme/widgets#9" });
    const again = await service.listLinkedPullRequests({ ...target, detected: [detected] });
    assert.ok(again.ok);
    assert.equal(again.value.links.some((l) => l.number === 9), false);
    // Tasks do not share links.
    const other = await service.listLinkedPullRequests({ ...target, taskId: "task-2" });
    assert.ok(other.ok);
    assert.deepEqual(other.value.links, []);
  } finally {
    await cleanup();
  }
});

test("refresh rules: open is read, merged settles at once and is never read again, closed is read only manually and settles after a day", async () => {
  const facts: Facts = {
    [key("acme", "widgets", 1)]: pr("acme", "widgets", 1, "a", "main"),
    [key("acme", "widgets", 2)]: pr("acme", "widgets", 2, "b", "main"),
    [key("acme", "widgets", 3)]: pr("acme", "widgets", 3, "c", "main"),
  };
  const { service, reads, advance, cleanup } = await setup(facts);
  try {
    for (const n of [1, 2, 3]) await service.linkPullRequest({ ...target, reference: String(n) });
    reads.length = 0;
    facts[key("acme", "widgets", 1)] = pr("acme", "widgets", 1, "a", "main", "merged");
    facts[key("acme", "widgets", 2)] = pr("acme", "widgets", 2, "b", "main", "closed");
    const first = await service.refreshLinkedPullRequests({ ...target, trigger: "auto" });
    assert.ok(first.ok);
    const state = (n: number) => first.value.links.find((l) => l.number === n)!;
    assert.equal(state(1).state, "settled");
    assert.equal(state(1).endedAs, "merged");
    assert.equal(state(2).state, "closed");
    assert.equal(state(3).state, "open");
    assert.equal(first.value.allEnded, false);
    // An automatic refresh does not read the settled or closed link; a manual one reads the closed link only.
    reads.length = 0;
    await service.refreshLinkedPullRequests({ ...target, trigger: "auto" });
    assert.deepEqual(reads, ["acme/widgets#3"]);
    reads.length = 0;
    await service.refreshLinkedPullRequests({ ...target, trigger: "manual" });
    assert.deepEqual(reads.sort(), ["acme/widgets#2", "acme/widgets#3"]);
    // Closed settles after a day; a reopened one goes back to open.
    advance(25 * 60 * 60 * 1000);
    const later = await service.refreshLinkedPullRequests({ ...target, trigger: "auto" });
    assert.ok(later.ok);
    assert.equal(later.value.links.find((l) => l.number === 2)!.state, "settled");
    assert.equal(later.value.links.find((l) => l.number === 2)!.endedAs, "closed");
  } finally {
    await cleanup();
  }
});

test("a reopened closed link goes back to open; an unreadable link keeps its state and is reported", async () => {
  const facts: Facts = { [key("acme", "widgets", 5)]: pr("acme", "widgets", 5, "a", "main"), [key("acme", "widgets", 6)]: pr("acme", "widgets", 6, "b", "main") };
  const { service, cleanup } = await setup(facts);
  try {
    await service.linkPullRequest({ ...target, reference: "5" });
    await service.linkPullRequest({ ...target, reference: "6" });
    facts[key("acme", "widgets", 5)] = pr("acme", "widgets", 5, "a", "main", "closed");
    await service.refreshLinkedPullRequests({ ...target, trigger: "auto" });
    facts[key("acme", "widgets", 5)] = pr("acme", "widgets", 5, "a", "main", "open");
    delete facts[key("acme", "widgets", 6)];
    const result = await service.refreshLinkedPullRequests({ ...target, trigger: "manual" });
    assert.ok(result.ok);
    assert.equal(result.value.links.find((l) => l.number === 5)!.state, "open");
    assert.equal(result.value.links.find((l) => l.number === 6)!.state, "open");
    assert.match(result.value.errors?.[0] ?? "", /widgets#6: not found/u);
  } finally {
    await cleanup();
  }
});

test("pure rules", () => {
  const base: LinkedPullRequest = { host: "github.com", owner: "a", repo: "b", number: 1, url: "u", title: "", headRefName: "h", baseRefName: "main", state: "open", linkedAt: 0, origin: "manual" };
  assert.equal(shouldReadLinkedPullRequest({ state: "open" }, "auto"), true);
  assert.equal(shouldReadLinkedPullRequest({ state: "closed" }, "auto"), false);
  assert.equal(shouldReadLinkedPullRequest({ state: "closed" }, "manual"), true);
  assert.equal(shouldReadLinkedPullRequest({ state: "merged" }, "manual"), false);
  assert.equal(shouldReadLinkedPullRequest({ state: "settled" }, "manual"), false);
  assert.equal(settleEndedLinks([{ ...base, state: "merged" }], 0)[0]!.state, "settled");
  assert.equal(groupLinkedPullRequests([base]).allEnded, false);
  assert.equal(summarizeLinkedPullRequests([base]), "#1");
  assert.equal(summarizeLinkedPullRequests([]), "");
});

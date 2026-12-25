// Review guides (row 3047, specs/review-guide.md) against a real repository, a scripted forge and a scripted model.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { GitHubPullRequestDetails, GitHubReviewThread } from "@orvlet/shared";
import { createReviewGuideService, buildReviewGuidePrompt } from "../src/git/reviewGuide.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);
const sh = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" } })).stdout.trim();
const exists = (path: string) => stat(path).then(() => true, () => false);
const lines = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-review-guide-")));
  const repo = join(base, "repo");
  await mkdir(repo);
  await sh(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.ts"), lines(30, "const a ="));
  await writeFile(join(repo, "b.ts"), "export const oldName = 1;\n");
  await writeFile(join(repo, "lock.json"), '{"v":1}\n');
  await sh(repo, "add", ".");
  await sh(repo, "commit", "-qm", "base");
  // The feature: real logic in a.ts, a mechanical rename in b.ts, a lockfile bump.
  await sh(repo, "switch", "-q", "-c", "feature");
  await writeFile(join(repo, "a.ts"), lines(30, "const a =").replace("const a = 10", "const a = tenFast()").replace("const a = 11", "const a = eleven()"));
  await writeFile(join(repo, "b.ts"), "export const newName = 1;\n");
  await writeFile(join(repo, "lock.json"), '{"v":2}\n');
  await sh(repo, "commit", "-qam", "feature work");
  // A layer on top: its base is the feature branch.
  await sh(repo, "switch", "-q", "-c", "layer2");
  await writeFile(join(repo, "c.ts"), "export const layered = true;\n");
  await sh(repo, "add", "c.ts");
  await sh(repo, "commit", "-qm", "layer two");
  await sh(repo, "switch", "-q", "main");
  // A hook that would run on checkout: it must never run for a guide.
  const marker = join(base, "hook-ran");
  const hook = join(repo, ".git", "hooks", "post-checkout");
  await writeFile(hook, `#!/bin/sh\necho ran >> "${marker}"\n`);
  await chmod(hook, 0o755);
  return { base, repo, marker };
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const threads: GitHubReviewThread[] = [
  { isResolved: true, resolvedBy: "m", path: "a.ts", originalLine: 3, comment: { id: "1", author: "x", body: "OLD-NIT-ZZZ handled already", url: "u", originalCommit: null } },
  { isResolved: false, resolvedBy: null, path: "a.ts", originalLine: 10, comment: { id: "2", author: "x", body: "UNRESOLVED-TEXT is this safe?", url: "u", originalCommit: null } },
];

function harness(ctx: Ctx, options: { refusal?: "checkout" | "cleanup"; ignoreHooksDemo?: boolean; truncatedDiff?: boolean } = {}) {
  const prompts: string[] = [];
  const checkouts: Array<{ ignoreHooks?: boolean }> = [];
  let answer = "";
  const heads: Record<number, { head: string; base: string; ref: string }> = { 1: { head: "feature", base: "main", ref: "feature" }, 2: { head: "layer2", base: "feature", ref: "layer2" } };
  const github = {
    getStatus: async () => ({ ok: true as const, value: { method: "gh" as const, ghInstalled: true, hasToken: false, repository: { host: "github.com", owner: "acme", repo: "widgets", remoteName: "origin", isEnterprise: false }, branchName: "main" } }),
    getPullRequestDetails: async ({ number }: { number: number }) => {
      const entry = heads[number];
      if (!entry) return { ok: false as const, error: { code: "not-found" as const, message: "no such pull request" } };
      return { ok: true as const, value: { number, title: `PR ${number}`, headSha: await sh(ctx.repo, "rev-parse", entry.head), baseSha: null, mergeStateStatus: null, baseRefName: entry.base, headRefName: entry.ref } as unknown as GitHubPullRequestDetails };
    },
    getPullRequestDiff: async ({ number }: { number: number }) => ({ ok: true as const, value: { text: await sh(ctx.repo, "diff", `${heads[number]!.base}...${heads[number]!.head}`), truncated: options.truncatedDiff ?? false } }),
    getReviewThreads: async () => ({ ok: true as const, value: { number: 1, title: "PR", headCommit: "x", threads, truncated: false } }),
    checkoutPullRequestHead: async (request: { worktreePath: string; number: number; ignoreHooks?: boolean }) => {
      checkouts.push({ ...(request.ignoreHooks === undefined ? {} : { ignoreHooks: request.ignoreHooks }) });
      if (options.refusal === "checkout") {
        return { ok: false as const, error: { code: "checkout-busy", message: "Claimed by sibling" } };
      }
      // What `gh pr checkout --detach` does, with the repository's hooks on or off as the caller asked.
      const hooks = request.ignoreHooks === true ? ["-c", "core.hooksPath=/dev/null"] : [];
      await sh(request.worktreePath, ...hooks, "checkout", "-q", "--detach", heads[request.number]!.head);
      return { ok: true as const, value: { headSha: await sh(request.worktreePath, "rev-parse", "HEAD") } };
    },
  };
  void options;
  const service = createReviewGuideService({
    git: createGitCommandProvider(),
    sharedCheckoutGuard: { checkRefSwitch: async () => ({ allowed: options.refusal !== "cleanup", blockingTasks: [] }) },
    github: github as never,
    model: {
      resolveCurrentModel: async () => ({ providerId: "p", modelId: "m" }) as never,
      complete: async ({ prompt }) => {
        prompts.push(prompt);
        return answer;
      },
    },
    dataRoot: () => join(ctx.base, "data"),
    tempRoot: () => join(ctx.base, "tmp"),
  });
  return { service, prompts, checkouts, setAnswer: (value: string) => (answer = value), heads };
}

const GOOD_ANSWER = JSON.stringify({
  summary: "Speeds up a.ts and renames a helper.",
  stops: [
    { file: "a.ts", startLine: 10, endLine: 11, title: "The fast path", body: "Reads two constants through functions now." },
    { file: "nope.ts", startLine: 1, title: "A file that is not in the pull request", body: "" },
    { file: "a.ts", startLine: 999, title: "A line that does not exist", body: "" },
  ],
  lookClosely: [{ file: "a.ts", line: 10, title: "Is tenFast() safe to call early?", body: "Only the owner knows the init order." }],
  mechanical: [{ title: "Rename", body: "oldName to newName.", files: ["b.ts"] }],
});

test("writes a guide in a temporary checkout with hooks off, covers every file, omits resolved conversations, leaves the checkout alone", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const { service, prompts, checkouts, setAnswer } = harness(ctx);
    setAnswer(GOOD_ANSWER);
    await assert.rejects(service.generateReviewGuide({
      workspacePath: ctx.repo, workspaceIdentity: "ssh://fixture/project", number: 1,
    }), /local projects only/);
    assert.equal(checkouts.length, 0);
    const statusBefore = await sh(ctx.repo, "status", "--porcelain");
    const worktreesBefore = await sh(ctx.repo, "worktree", "list");
    const result = await service.generateReviewGuide({ workspacePath: ctx.repo, number: 1, instructions: "Prefer short stops. Mention rollback risk." });
    const guide = result.guide!;
    assert.deepEqual(checkouts, [{ ignoreHooks: true }], "the checkout was asked to ignore the repository's hooks");
    assert.equal(await exists(ctx.marker), false, "the repository's post-checkout hook did not run");
    assert.equal(await sh(ctx.repo, "status", "--porcelain"), statusBefore);
    assert.equal(await sh(ctx.repo, "worktree", "list"), worktreesBefore, "the temporary checkout is gone from Git's list");
    assert.deepEqual(await readdir(join(ctx.base, "tmp")), [], "and from disk");
    assert.equal(await sh(ctx.repo, "branch", "--show-current"), "main");
    // Reading order, calls, mechanical last; bad stops dropped.
    assert.deepEqual(guide.stops.map((stop) => [stop.file, stop.startLine]), [["a.ts", 10]]);
    assert.match(guide.stops[0]!.excerpt.join("\n"), /tenFast\(\)/u, "the excerpt is the real lines at the head");
    assert.deepEqual(guide.lookClosely.map((call) => call.title), ["Is tenFast() safe to call early?"]);
    // Every changed file is covered: lock.json was forgotten by the model and lands in the last group.
    assert.deepEqual(guide.files.sort(), ["a.ts", "b.ts", "lock.json"]);
    const covered = new Set([...guide.stops.map((s) => s.file), ...guide.lookClosely.map((c) => c.file), ...guide.mechanical.flatMap((g) => g.files)]);
    assert.deepEqual([...covered].sort(), ["a.ts", "b.ts", "lock.json"]);
    assert.deepEqual(guide.mechanical.map((g) => g.title), ["Rename", "Also changed"]);
    assert.deepEqual(guide.mechanical.at(-1)!.files, ["lock.json"]);
    // Conversations: the open one is in the prompt, the resolved one is not, and the guide counts what it left out.
    assert.match(prompts[0]!, /UNRESOLVED-TEXT/u);
    assert.doesNotMatch(prompts[0]!, /OLD-NIT-ZZZ/u);
    assert.equal(guide.omittedResolvedConversations, 1);
    assert.match(prompts[0]!, /Prefer short stops/u, "review-guide instructions shape the prompt");
    assert.equal(guide.layer, false);
    assert.equal(await service.getReviewGuideInstructions({ workspacePath: ctx.repo }), "Prefer short stops. Mention rollback risk.");
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("control: with the hooks left on, the same checkout does run the repository's hook", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const wt = join(ctx.base, "control-wt");
    await sh(ctx.repo, "worktree", "add", "--detach", "--no-checkout", wt, "HEAD");
    await sh(wt, "checkout", "-q", "--detach", "feature");
    assert.equal(await exists(ctx.marker), true, "the hook mechanism is real, so its absence above means something");
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("a stack layer guide covers its layer only; a persisted guide is reused until rewritten; the head moving marks only the stops whose lines changed", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const { service, prompts, setAnswer } = harness(ctx);
    setAnswer(JSON.stringify({ summary: "Layer.", stops: [{ file: "c.ts", startLine: 1, title: "The layered flag", body: "" }, { file: "a.ts", startLine: 10, title: "Not in this layer", body: "" }], lookClosely: [], mechanical: [] }));
    const layerGuide = (await service.generateReviewGuide({ workspacePath: ctx.repo, number: 2 })).guide!;
    assert.equal(layerGuide.layer, true);
    assert.deepEqual(layerGuide.files, ["c.ts"], "only this layer's file, not the layer below");
    assert.deepEqual(layerGuide.stops.map((s) => s.file), ["c.ts"], "a stop in a lower layer's file is dropped");
    assert.match(prompts[0]!, /one layer of a stack/u);
    assert.doesNotMatch(prompts[0]!, /a\.ts/u, "the lower layer's files and conversations are not in the prompt");

    setAnswer(GOOD_ANSWER);
    const first = (await service.generateReviewGuide({ workspacePath: ctx.repo, number: 1 })).guide!;
    const calls = prompts.length;
    const again = (await service.generateReviewGuide({ workspacePath: ctx.repo, number: 1 })).guide!;
    assert.equal(again.generatedAt, first.generatedAt);
    assert.equal(prompts.length, calls, "a current guide is shown, not rewritten");
    assert.equal((await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 })).headMoved, false);

    // A push: line 10 changes and a new line 20 appears; the stop at lines 10-11 is stale, nothing else is.
    await sh(ctx.repo, "switch", "-q", "feature");
    await writeFile(join(ctx.repo, "a.ts"), lines(30, "const a =").replace("const a = 10", "const a = renamedFast()"));
    await sh(ctx.repo, "commit", "-qam", "push");
    await sh(ctx.repo, "switch", "-q", "main");
    const moved = await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 });
    assert.equal(moved.headMoved, true);
    assert.deepEqual(moved.staleIds.sort(), ["call-1", "stop-1"]);
    assert.equal(moved.guide!.headSha, first.headSha, "the old guide is kept, marked stale, not silently replaced");

    const rewritten = (await service.generateReviewGuide({ workspacePath: ctx.repo, number: 1, rewrite: true })).guide!;
    assert.notEqual(rewritten.headSha, first.headSha);
    assert.deepEqual((await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 })).staleIds, []);
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("an agent can start guides for several pull requests: sequential, a failure does not stop the rest, capped at 10", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const { service, setAnswer } = harness(ctx);
    setAnswer(GOOD_ANSWER);
    const outcomes = await service.startReviewGuides({ workspacePath: ctx.repo, numbers: [1, 999, 2, 1] });
    assert.deepEqual(outcomes.map((o) => [o.number, o.status]), [[1, "written"], [999, "failed"], [2, "written"]]);
    assert.match(outcomes[1]!.message, /no such pull request/u);
    const many = await service.startReviewGuides({ workspacePath: ctx.repo, numbers: Array.from({ length: 30 }, (_, i) => i + 100) });
    assert.equal(many.length, 10);
    const retry = await service.startReviewGuides({ workspacePath: ctx.repo, numbers: [1] });
    assert.deepEqual(retry.map((o) => o.status), ["kept"]);
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("an unusable model answer is refused and writes nothing", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const { service, setAnswer } = harness(ctx);
    setAnswer("I could not do that.");
    await assert.rejects(service.generateReviewGuide({ workspacePath: ctx.repo, number: 1 }), /did not return a usable review guide/u);
    assert.equal((await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 })).guide, null);
    assert.deepEqual(await readdir(join(ctx.base, "tmp")), []);
    assert.match(buildReviewGuidePrompt({ title: "t", files: ["x"], diff: "d", layer: false, unresolved: [], instructions: "" }), /JSON object/u);
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("a provider-reported truncated diff refuses generation before checkout, model calls or stored effects", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const { service, prompts, checkouts, setAnswer } = harness(ctx, { truncatedDiff: true });
    setAnswer(GOOD_ANSWER);
    await assert.rejects(service.generateReviewGuide({ workspacePath: ctx.repo, number: 1 }), /truncated|incomplete/iu);
    assert.deepEqual(prompts, []);
    assert.deepEqual(checkouts, []);
    assert.equal((await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 })).guide, null);
    assert.deepEqual(await readdir(join(ctx.base, "tmp")), []);
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("a refused truncated rewrite preserves the stored guide and remembered instructions", async () => {
  const ctx = await setup();
  try {
    await mkdir(join(ctx.base, "tmp"));
    const options = { truncatedDiff: false };
    const { service, prompts, checkouts, setAnswer } = harness(ctx, options);
    setAnswer(GOOD_ANSWER);
    const first = await service.generateReviewGuide({ workspacePath: ctx.repo, number: 1, instructions: "Keep my saved guide." });
    options.truncatedDiff = true;
    await assert.rejects(service.generateReviewGuide({ workspacePath: ctx.repo, number: 1, rewrite: true, instructions: "Do not save these instructions." }), /truncated|incomplete/iu);
    assert.deepEqual(await service.getReviewGuide({ workspacePath: ctx.repo, number: 1 }), first);
    assert.equal(await service.getReviewGuideInstructions({ workspacePath: ctx.repo }), "Keep my saved guide.");
    assert.equal(prompts.length, 1);
    assert.equal(checkouts.length, 1);
    assert.deepEqual(await readdir(join(ctx.base, "tmp")), []);
  } finally {
    await rm(ctx.base, { recursive: true, force: true });
  }
});

test("a busy checkout or a later claim prevents forced review worktree cleanup", async () => {
  for (const refusal of ["checkout", "cleanup"] as const) {
    const ctx = await setup();
    try {
      await mkdir(join(ctx.base, "tmp"));
      const { service, setAnswer } = harness(ctx, { refusal });
      setAnswer(GOOD_ANSWER);
      const request = service.generateReviewGuide({ workspacePath: ctx.repo, number: 1 });
      if (refusal === "checkout") await assert.rejects(request, /Claimed by sibling/u);
      else await request;
      const [scratch] = await readdir(join(ctx.base, "tmp"));
      assert.ok(scratch);
      const checkout = join(ctx.base, "tmp", scratch, "checkout");
      assert.equal(await exists(join(checkout, ".git")), true);
      assert.ok((await sh(ctx.repo, "worktree", "list")).includes(checkout));
    } finally {
      await rm(ctx.base, { recursive: true, force: true });
    }
  }
});

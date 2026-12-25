// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitGraphCommitDetail.test.ts
// specs/git-graph-history.md "Commit changes": the rendered commit detail loads a real commit's
// changes through the Host's real Git service (temporary repository), shows a failure in place, and
// drops a late answer after another commit was selected.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { RevisionReviewDiff } from "@orvlet/shared";
import { createGitService } from "../../services/src/git/gitService.ts";

const exec = promisify(execFile);
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;

async function withDom(run: (render: (element: unknown) => Promise<void>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(async (element) => {
      await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
    }, container);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function commitOf(hash: string, subject: string) {
  return { hash, parents: [], authorName: "Fixture Author", authoredAtMs: Date.now(), subject, refs: [] };
}

async function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  assert.ok(button, `a "${label}" button`);
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

test("Show changes lists a real commit's files and diff", async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "orvlet-graph-detail-")));
  const service = createGitService();
  try {
    const git = (...args: string[]) => exec("git", args, { cwd: work }).then((result) => result.stdout.trim());
    await git("init", "-q", "-b", "main");
    await git("config", "user.name", "Fixture Author");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(work, "keep.txt"), "a\nb\nc\n");
    await git("add", ".");
    await git("commit", "-qm", "Initial");
    await writeFile(join(work, "keep.txt"), "a\nB\nc\n");
    await writeFile(join(work, "new.txt"), "fresh\n");
    await git("add", ".");
    await git("commit", "-qm", "Change two files");
    const hash = await git("rev-parse", "HEAD");
    const { GitGraphCommitDetail } = await import("../src/git-graph/GitGraphCommitDetail.tsx");
    await withDom(async (render, container) => {
      const loader = (commitHash: string) => service.getRevisionReviewDiff({ workspacePath: work, target: commitHash });
      await render(createElement(GitGraphCommitDetail, { commit: commitOf(hash, "Change two files"), loadChanges: loader }));
      await click(container, "Show changes");
      for (let attempt = 0; attempt < 200 && !container.querySelector("ul[aria-label='Changed files']"); attempt += 1) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      }
      const items = [...container.querySelectorAll("ul[aria-label='Changed files'] > li")];
      assert.equal(items.length, 2);
      const text = items.map((item) => item.textContent ?? "");
      const keep = text.find((entry) => entry.includes("keep.txt"))!;
      assert.match(keep, /modified/u);
      assert.match(keep, /\+1-1/u);
      assert.match(keep, /-b/u);
      assert.match(keep, /\+B/u);
      const added = text.find((entry) => entry.includes("new.txt"))!;
      assert.match(added, /added/u);
      assert.match(added, /\+fresh/u);
    });
  } finally {
    service.disposeAll();
    await rm(work, { recursive: true, force: true });
  }
});

test("a failed read shows the error; a late answer for a previous commit is dropped", async () => {
  const { GitGraphCommitDetail } = await import("../src/git-graph/GitGraphCommitDetail.tsx");
  await withDom(async (render, container) => {
    await render(
      createElement(GitGraphCommitDetail, {
        commit: commitOf("a".repeat(40), "Broken"),
        loadChanges: async () => {
          throw new Error('"aaaa" is not a branch or commit in this repository.');
        },
      }),
    );
    await click(container, "Show changes");
    assert.match(container.querySelector("[role='alert']")?.textContent ?? "", /Could not load the changes: "aaaa" is not a branch/u);

    let release!: (diff: RevisionReviewDiff) => void;
    const slow = () => new Promise<RevisionReviewDiff>((resolve) => (release = resolve));
    await render(createElement(GitGraphCommitDetail, { commit: commitOf("b".repeat(40), "First"), loadChanges: slow }));
    await click(container, "Show changes");
    assert.match(container.textContent ?? "", /Loading changes/u);
    // The user selects another commit before the answer arrives.
    await render(createElement(GitGraphCommitDetail, { commit: commitOf("c".repeat(40), "Second"), loadChanges: slow }));
    await act(async () => {
      release({ label: "x", baseRef: "", headRef: "", baseCommit: "", headCommit: "", truncated: false, files: [{ path: "stale.txt", kind: "added", added: 1, removed: 0, patch: "+stale" }] });
    });
    assert.doesNotMatch(container.textContent ?? "", /stale\.txt/u);
    assert.ok([...container.querySelectorAll("button")].some((button) => button.textContent === "Show changes"));
  });
});

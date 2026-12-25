import { testDom } from "./domGlobals.js";
import React, { act, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionReplayStep } from "@orvlet/shared/session-replay";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { SessionReplayView } from "../src/replay/SessionReplayView.js";
import { ConfirmDialogHost } from "../src/ConfirmDialog.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { highlightCode } from "../src/lib/shikiHighlighter.js";
import { HighlightedLightweightDiffPreview } from "../src/components/ui/highlighted-lightweight-diff-preview.js";
const document = testDom.window.document;
// JSDOM has no layout or native scrolling; scrolling is irrelevant to secret disclosure.
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
const secret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const node = (id: string) => ({ toolCall: { toolId: id, toolName: "UnknownTool", kind: "unknown", title: `Result TOKEN=${secret}`,
  input: { command: `echo TOKEN=${secret}` }, output: { text: `API_KEY=${secret}` }, error: `Authorization: Bearer ${secret}`,
  status: "failed", raw: { rawOutput: `password=${secret}` } }, childToolCalls: [] } as unknown as TaskChatToolCallTreeNode);
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
async function click(element: Element | null) { assert.ok(element); await act(async () => (element as HTMLButtonElement).click()); await flush(); }
async function confirm(label: string) {
  const dialog = document.querySelector('[data-testid="secret-reveal-confirm"]'); assert.ok(dialog);
  await click([...dialog.querySelectorAll("button")].find((button) => button.textContent?.startsWith(label)) ?? null);
}
async function fixture(t: test.TestContext) {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { useConfirmDialogStore.getState().settleConfirmation(false); await act(async () => root.unmount()); });
  return { async render(children: React.ReactNode) { await act(async () => root.render(<OrvletIntlProvider>{children}<ConfirmDialogHost /></OrvletIntlProvider>)); await flush(); } };
}

test("actual live cards cancel, confirm, isolate reveal, hide and forget it after remount", async (t) => {
  const f = await fixture(t); const first = node("first-interaction"); const second = node("second-interaction");
  const before = JSON.stringify([first, second]);
  const cards = <><div data-card="first"><ToolCallBlock toolCallNode={first} workspacePath="/fixture" /></div><div data-card="second"><ToolCallBlock toolCallNode={second} workspacePath="/fixture" /></div></>;
  await f.render(cards);
  const firstCard = () => document.querySelector('[data-card="first"]')!;
  const secondCard = () => document.querySelector('[data-card="second"]')!;
  assert.equal(document.body.innerHTML.includes(secret), false);
  await click(firstCard().querySelector('[data-testid="secret-reveal"]'));
  assert.equal(firstCard().innerHTML.includes(secret), false); await confirm("Cancel");
  assert.equal(firstCard().innerHTML.includes(secret), false);
  await click(firstCard().querySelector('[data-testid="secret-reveal"]')); await confirm("Show secrets");
  assert.equal(firstCard().innerHTML.includes(secret), true); assert.equal(secondCard().innerHTML.includes(secret), false);
  await click(firstCard().querySelector('[data-testid="secret-hide"]'));
  assert.equal(firstCard().innerHTML.includes(secret), false);
  await click(firstCard().querySelector('[data-testid="secret-reveal"]')); await confirm("Show secrets");
  assert.equal(firstCard().innerHTML.includes(secret), true);
  await f.render(null); await f.render(cards);
  assert.equal(document.body.innerHTML.includes(secret), false);
  assert.equal(JSON.stringify([first, second]), before, "stored input/output/error/raw rows are untouched");
});

test("actual replay confirmation covers tool errors and diff lines and stays separate from live cards", async (t) => {
  const f = await fixture(t); const source = node("replay-neighbor");
  const errorSecret = "sk-proj-M3qZ8wR2vTk5Jn7Pc9Lb6Hy4";
  const steps: SessionReplayStep[] = [{ index: 0, timestamp: 0, depth: 0, kind: "tool", toolName: "Bash", subject: `TOKEN=${secret}`,
    status: "failed", input: `TOKEN=${secret}`, output: `API_KEY=${secret}`, error: `password=${errorSecret}` },
    { index: 1, timestamp: 1, depth: 0, kind: "diff", toolName: "Edit", files: [{ path: `credential-${secret}.txt`, additions: 1, deletions: 0, lines: [`+TOKEN=${secret}`] }] }];
  const before = JSON.stringify(steps);
  await f.render(<><div data-replay><SessionReplayView steps={steps} position={1} /></div><div data-card="neighbor"><ToolCallBlock toolCallNode={source} workspacePath="/fixture" /></div></>);
  const replay = () => document.querySelector('[data-replay]')!;
  await click(replay().querySelector('[data-step-kind="tool"] button'));
  const assertBodies = (revealed: boolean) => {
    const bodies = replay().querySelectorAll('[data-step-kind="tool"] pre');
    assert.equal(bodies.length, 2, "expanded failed step mounts input and error bodies");
    assert.equal(bodies[1]?.textContent, revealed ? `password=${errorSecret}` : "password=••••••••");
    assert.equal(replay().querySelector('[data-step-kind="diff"] pre')?.textContent,
      revealed ? `+TOKEN=${secret}` : "+TOKEN=••••••••");
  };
  assertBodies(false);
  assert.equal(document.body.innerHTML.includes(secret), false);
  await click(replay().querySelector('[data-testid="secret-reveal"]')); await confirm("Cancel");
  assert.equal(replay().innerHTML.includes(secret), false); assertBodies(false);
  await click(replay().querySelector('[data-testid="secret-reveal"]')); await confirm("Show secrets");
  assert.equal(replay().innerHTML.includes(secret), true); assertBodies(true);
  assert.equal(document.querySelector('[data-card="neighbor"]')!.innerHTML.includes(secret), false);
  await click(replay().querySelector('[data-testid="secret-hide"]'));
  assert.equal(replay().innerHTML.includes(secret), false); assertBodies(false); assert.equal(JSON.stringify(steps), before);
});


function DiffCommitProbe({ lines, commits, language = "log" }: { lines: readonly string[]; commits: string[]; language?: string }) {
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    assert.ok(container.current);
    // Observe the committed DOM before the highlighter's passive reset can conceal a stale render.
    commits.push(container.current.innerHTML);
  }, [lines, commits]);
  return <div ref={container}><HighlightedLightweightDiffPreview
    lines={lines} language={language} path="owned-token.txt" theme="github-light"
    codePreviewSettings={{ fontSizePx: 12, showLineNumbers: true, wrapLongLines: false }}
  /></div>;
}

test("lightweight diff Hide projection is masked in its first committed DOM, not after effect cleanup", async (t) => {
  const f = await fixture(t); const commits: string[] = [];
  const nextSecret = "sk-proj-M3qZ8wR2vTk5Jn7Pc9Lb6Hy4";
  const revealed = [`-TOKEN=${secret}`, `+TOKEN=${nextSecret}`];
  const sourceBytes = JSON.stringify(revealed);
  await f.render(<DiffCommitProbe lines={revealed} commits={commits} />);
  assert.equal(document.querySelectorAll('[data-lightweight-diff-scroll-content] code').length, 2);
  // Word-level highlights (row 2511) split a line into several elements, so compare the rendered text, not the markup.
  const textOf = (html: string) => html.replace(/<[^>]*>/gu, "");
  assert.ok(textOf(document.getElementById("root")!.innerHTML).includes(secret), "seed the actual revealed syntax-token state");
  commits.length = 0;
  await f.render(<DiffCommitProbe lines={["-TOKEN=••••••••", "+TOKEN=••••••••"]} commits={commits} />);
  assert.ok(commits.length > 0);
  for (const html of commits) {
    assert.equal(textOf(html).includes(secret), false, "first masked commit must not retain revealed old tokens");
    assert.equal(textOf(html).includes(nextSecret), false, "first masked commit must not retain revealed added tokens");
    assert.equal((textOf(html).match(/TOKEN=••••••••/gu) ?? []).length, 2, "both real diff code rows remain mounted and masked");
  }
  assert.equal(JSON.stringify(revealed), sourceBytes, "display transition never rewrites caller source lines");
});

test("lightweight diff content replacement and empty input never reuse another projection's tokens", async (t) => {
  const f = await fixture(t); const commits: string[] = [];
  const previous = "TOKEN=abcdefgh123456"; const current = "TOKEN=zyxwvuts654321";
  assert.equal(previous.length, current.length, "same-length content is a meaningful stale-token control");
  await f.render(<DiffCommitProbe lines={[`+${previous}`]} commits={commits} />);
  assert.ok(document.getElementById("root")!.innerHTML.includes(previous));
  commits.length = 0;
  await f.render(<DiffCommitProbe lines={[`+${current}`]} commits={commits} />);
  assert.ok(commits.length > 0);
  for (const html of commits) { assert.equal(html.includes(previous), false); assert.ok(html.includes(current)); }
  commits.length = 0;
  await f.render(<DiffCommitProbe lines={[""]} commits={commits} />);
  assert.ok(commits.length > 0);
  for (const html of commits) { assert.equal(html.includes(previous), false); assert.equal(html.includes(current), false); }
});


test("late asynchronous syntax results cannot put revealed tokens back after a masked commit", async (t) => {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  const commits: string[] = []; const observations: string[] = [];
  const rawCode = `const TOKEN = "${secret}"; // owned late-highlight control`;
  const render = (lines: readonly string[]) => root.render(<OrvletIntlProvider>
    <DiffCommitProbe lines={lines} commits={commits} language="typescript" />
  </OrvletIntlProvider>);
  // Start a real public highlighter request, then replace its input before yielding to its completion.
  act(() => render([`+${rawCode}`]));
  commits.length = 0;
  act(() => render(['+const TOKEN = "••••••••"; // owned late-highlight control']));
  const observer = new testDom.window.MutationObserver(() => observations.push(document.getElementById("root")!.innerHTML));
  observer.observe(document.getElementById("root")!, { subtree: true, childList: true, characterData: true, attributes: true });
  t.after(() => observer.disconnect());
  await act(async () => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Owned syntax-token control did not settle")), 5000);
      const done = () => { clearTimeout(timer); resolve(); };
      const cached = highlightCode(rawCode, "typescript", "github-light", done);
      if (cached) done();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  observations.push(document.getElementById("root")!.innerHTML);
  assert.ok(commits.length > 0);
  for (const html of [...commits, ...observations]) {
    assert.equal(html.includes(secret), false, "neither the first commit nor a late syntax callback may restore revealed text");
    assert.ok(html.includes("••••••••"));
  }
});

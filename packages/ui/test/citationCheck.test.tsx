// specs/citation-check.md "Presentation": the References card. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/citationCheck.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { CitationCheckResult } from "@orvlet/shared/citation-check";
import { CitationCheckCard, answerHasCitations, citationOpenTarget } from "../src/citation-check/CitationCheckCard.js";
import type { MessageFileLinkTarget } from "../src/components/ai-elements/message.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { SessionAnnotationsProvider, type SessionAnnotationsContextValue } from "../src/v4/SessionAnnotationsContext.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

const RESULT: CitationCheckResult = {
  version: 1,
  messageId: "m1",
  checkedAt: 1,
  truncated: false,
  counts: { verified: 1, changed: 1, notFound: 1 },
  citations: [
    { id: "c1", kind: "reference", path: "src/app.ts", line: 3, resolvedPath: "src/app.ts", status: "verified", detail: "Line 3 exists (the file has 5 lines)." },
    { id: "c2", kind: "quote", path: "src/app.ts", line: 1, resolvedPath: "src/app.ts", quote: "return x;", status: "changed", detail: "The quoted code is now at line 4.", actualLine: 4 },
    { id: "c3", kind: "reference", path: "src/missing.ts", line: 2, status: "not-found", detail: "No such file in this project." },
  ],
};

const ANSWER = "See src/app.ts:3 and src/missing.ts:2.";

async function render(autoCheck: boolean) {
  const calls: Array<Record<string, unknown>> = [];
  const opened: MessageFileLinkTarget[] = [];
  const services = {
    orvletAgentService: {
      checkCitations: async (params: Record<string, unknown>) => {
        calls.push(params);
        return RESULT;
      },
    },
  } as unknown as IServiceAccessor;
  const annotations = { taskId: "task-1", workspacePath: "/work/project", workspaceIdentity: "remote:ssh:box:/work/project" } as unknown as SessionAnnotationsContextValue;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <SessionAnnotationsProvider value={annotations}>
          <CitationCheckCard turnId="t1" answerText={ANSWER} autoCheck={autoCheck} onOpenFile={(target) => opened.push(target)} />
        </SessionAnnotationsProvider>
      </ServiceProvider>,
    ),
  );
  await flush();
  return { root, calls, opened };
}

test("an answer without references shows no card; helpers pick the current line", () => {
  assert.equal(answerHasCitations("No files here."), false);
  assert.equal(answerHasCitations(ANSWER), true);
  assert.deepEqual(citationOpenTarget(RESULT.citations[1]!, { workspacePath: "/w/" }), {
    path: "/w/src/app.ts",
    label: "src/app.ts",
    relativePath: "src/app.ts",
    workspacePath: "/w/",
    line: 4,
  });
  assert.equal(citationOpenTarget(RESULT.citations[2]!, { workspacePath: "/w" }), null);
});

test("the last turn is checked at once through the task's workspace identity; badges are text", async () => {
  const { root, calls, opened } = await render(true);
  const document = testDom.window.document;
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    workspacePath: "/work/project",
    workspaceIdentity: "remote:ssh:box:/work/project",
    sessionId: "task-1",
    answerText: ANSWER,
  });
  assert.equal(document.querySelector("[data-testid=citation-check-summary]")?.textContent, "1 verified · 1 changed · 1 not found");
  const toggle = document.querySelector<HTMLButtonElement>("[data-testid=citation-check-card] button[aria-expanded]")!;
  await act(async () => toggle.click());
  const items = [...document.querySelectorAll("[data-testid=citation-check-item]")];
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((item) => item.querySelector("[data-status]")?.textContent),
    ["Verified", "Changed", "Not found"],
  );
  const openButtons = document.querySelectorAll<HTMLButtonElement>("[data-testid=citation-check-open]");
  assert.equal(openButtons.length, 2, "only resolved files can be opened");
  await act(async () => openButtons[1]!.click());
  assert.equal(opened[0]?.line, 4, "a moved quote opens where it is now");
  await act(async () => root.unmount());
});

test("an older turn is checked only when expanded", async () => {
  const { root, calls } = await render(false);
  const document = testDom.window.document;
  assert.equal(calls.length, 0);
  const toggle = document.querySelector<HTMLButtonElement>("[data-testid=citation-check-card] button[aria-expanded]")!;
  await act(async () => toggle.click());
  await flush();
  assert.equal(calls.length, 1);
  await act(async () => root.unmount());
});

// Citation grounding (specs/citation-check.md): opening a verified knowledge citation highlights
// the cited line range while leaving the entire indexed passage literal and available.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { CitationCheckResult, KnowledgeCitationSource } from "@orvlet/shared/citation-check";
import { CitationCheckCard } from "../src/citation-check/CitationCheckCard.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  SessionAnnotationsProvider,
  type SessionAnnotationsContextValue,
} from "../src/v4/SessionAnnotationsContext.js";

const source: KnowledgeCitationSource = {
  collectionId: "kc_12345678",
  collectionName: "Global manuals",
  path: "/outside/manual.pdf",
  indexRevision: "a".repeat(64),
  sourceSha256: "b".repeat(64),
  chunkOrdinal: 2,
  page: 3,
  startLine: 10,
  endLine: 12,
};
const answer = "See /outside/manual.pdf, page 3, lines 11–12.";
const result: CitationCheckResult = {
  version: 1,
  messageId: "answer1",
  answerRevision: "c".repeat(64),
  checkedAt: 1,
  truncated: false,
  counts: { verified: 1, changed: 0, notFound: 0 },
  citations: [
    {
      id: "c1",
      kind: "knowledge",
      path: source.path,
      page: 3,
      line: 11,
      endLine: 12,
      status: "verified",
      detail: "Indexed passage",
      knowledgeSource: source,
    },
  ],
};
const passageText = "Context before\nCited sentence stays literal.\nContext after";
const snapshot = {
  status: "chunks",
  collectionId: source.collectionId,
  collectionName: source.collectionName,
  revision: source.indexRevision,
  indexedAt: 1,
  chunkingVersion: 1,
  offset: 1,
  total: 2,
  nextOffset: null,
  file: { path: source.path, kind: "pdf", sha256: source.sourceSha256, chunks: 2, pageCount: 3 },
  chunks: [
    {
      ordinal: 2,
      page: 3,
      startLine: source.startLine,
      endLine: source.endLine,
      text: passageText,
    },
  ],
};

const flush = async () => {
  for (let index = 0; index < 3; index += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
};

test("opening a verified PDF citation highlights its cited line and keeps every passage character", async (t) => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const services = {
    orvletAgentService: { checkCitations: async () => result },
    knowledgeService: {
      inspect: async () => snapshot,
      onDidChangeCollections: () => ({ dispose: () => undefined }),
    },
  } as unknown as IServiceAccessor;

  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <SessionAnnotationsProvider
          value={
            {
              taskId: "task1",
              workspacePath: "/project",
              workspaceIdentity: "local:worktree",
            } as SessionAnnotationsContextValue
          }
        >
          <CitationCheckCard
            turnId="turn1"
            answerText={answer}
            autoCheck
            onOpenFile={() => {
              throw new Error("Knowledge citations must use index inspection");
            }}
          />
        </SessionAnnotationsProvider>
      </ServiceProvider>,
    ),
  );
  await flush();
  t.after(async () => {
    await act(async () => root.unmount());
  });

  const expand = container.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!;
  await act(async () => expand.click());
  await flush();
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>("[data-testid=citation-check-open-knowledge]")!
      .click(),
  );
  await flush();

  const rendered = container.querySelector("[aria-label='Indexed knowledge passage'] pre")!;
  const highlights = [...rendered.querySelectorAll("[data-testid=citation-passage-highlight]")];
  assert.equal(
    rendered.textContent,
    passageText,
    "highlight markup preserves the entire literal indexed text",
  );
  assert.deepEqual(
    highlights.map((element) => element.textContent),
    ["Cited sentence stays literal.", "Context after"],
  );
  assert.deepEqual(
    highlights.map((element) => element.getAttribute("data-line")),
    ["11", "12"],
  );
});

test("a verified result with a citation range outside its chunk cannot open a passage", async (t) => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const malformed: CitationCheckResult = {
    ...result,
    citations: result.citations.map((item) => ({ ...item, line: 2, endLine: 2 })),
  };
  const services = {
    orvletAgentService: { checkCitations: async () => malformed },
    knowledgeService: {
      inspect: async () => snapshot,
      onDidChangeCollections: () => ({ dispose: () => undefined }),
    },
  } as unknown as IServiceAccessor;

  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <SessionAnnotationsProvider
          value={
            {
              taskId: "task1",
              workspacePath: "/project",
              workspaceIdentity: "local:worktree",
            } as SessionAnnotationsContextValue
          }
        >
          <CitationCheckCard turnId="turn1" answerText={answer} autoCheck />
        </SessionAnnotationsProvider>
      </ServiceProvider>,
    ),
  );
  await flush();
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () =>
    container.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!.click(),
  );
  await flush();
  assert.equal(container.querySelector("[data-testid=citation-check-open-knowledge]"), null);
});

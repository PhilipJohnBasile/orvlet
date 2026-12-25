import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult } from "@orvlet/shared";
import type { ResearchPaper } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ResearchPapersTab } from "../src/settings/model-library/ResearchPapersTab.js";

const paper: ResearchPaper = {
  id: "11111111-1111-4111-8111-111111111111",
  sourceKind: "arxiv",
  enteredSource: "1706.03762",
  sourceUrl: "https://arxiv.org/abs/1706.03762v7",
  arxivId: "1706.03762v7",
  title: "Attention Is All You Need",
  authors: ["Ashish Vaswani"],
  abstract: "We propose the Transformer.",
  retrievedAt: 1_700_000_000_000,
  fileSHA256: "a".repeat(64),
  fileBytes: 42,
  localPdfPath: "/data/training/research-library/v1/papers/x/paper.pdf",
  extraction: { status: "ok", method: "pdf-text", chars: 12, truncated: false },
  notes: "",
  links: [],
  createdAt: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000,
};

async function click(button: HTMLButtonElement) {
  await act(async () =>
    button.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function choose(label: string, value: string) {
  const trigger = testDom.window.document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () =>
    trigger.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent?.trim() === value,
  );
  assert.ok(option, `missing ${value} option`);
  await act(async () =>
    option.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

test("Papers tab reads only the local index on mount, fetches only on Add, and links explicitly", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const requests: TrainingRequest[] = [];
  let listed: ResearchPaper[] = [];
  let links: ResearchPaper["links"] = [];
  const trainAndExport = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    switch (request.op) {
      case "listPapers":
        return {
          ok: true,
          researchLibraryResult: {
            op: request.op,
            papers: listed.map((item) => ({ paper: { ...item, links } })),
          },
        };
      case "searchRemotePapers":
        return {
          ok: true,
          researchLibraryResult: {
            op: request.op,
            candidates: [
              {
                arxivId: "1706.03762",
                title: "Attention Is All You Need",
                authors: ["Ashish Vaswani"],
                sourceUrl: "https://arxiv.org/abs/1706.03762",
                inLibrary: false,
              },
            ],
          },
        };
      case "addPaperByArxiv":
        listed = [paper];
        return {
          ok: true,
          researchLibraryResult: { op: request.op, paper, alreadyPresent: false },
        };
      case "getPaper":
        return {
          ok: true,
          researchLibraryResult: {
            op: request.op,
            detail: {
              paper: { ...paper, links },
              text: "The Transformer dispenses with recurrence.",
            },
          },
        };
      case "state":
        return {
          ok: true,
          state: {
            addon: { managed: false, managedPath: "/tmp/python" },
            jobs: [
              {
                id: "job-1",
                kind: "train",
                name: "My fine-tune",
                state: "completed",
                createdAt: 1,
                updatedAt: 1,
                attempt: 1,
              },
            ],
            adapters: [],
            converterAvailable: false,
            engineAvailable: false,
            modelsDirectory: "/models",
          },
        };
      case "listDatasetDownloads":
        return { ok: true, datasetCatalogResult: { op: request.op, downloads: [] } };
      case "linkPaper":
        links = [
          {
            targetKind: request.targetKind,
            targetId: request.targetId,
            label: "My fine-tune",
            createdAt: 1,
          },
        ];
        return { ok: true, researchLibraryResult: { op: request.op, paper: { ...paper, links } } };
      default:
        throw new Error(`Unexpected request ${request.op}`);
    }
  };
  const platform = {
    trainAndExport,
    selectFile: async () => null,
    openExternal: async () => ({ opened: true }),
    openInFileManager: async () => ({ success: true }),
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <ResearchPapersTab models={[]} onReveal={() => {}} />
        </PlatformProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(
      requests.map((request) => request.op),
      ["listPapers"],
      "mounting must read only the local index, never fetch a paper",
    );
    assert.match(testDom.window.document.body.textContent ?? "", /never used as training data/u);
    assert.ok(testDom.window.document.querySelector('[data-testid="papers-empty"]'));

    const arxiv =
      testDom.window.document.querySelector<HTMLInputElement>('[aria-label="arXiv ID"]')!;
    await type(arxiv, "1706.03762");
    await click(
      testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="papers-add"]')!,
    );
    assert.equal(
      requests.filter((request) => request.op === "addPaperByArxiv").length,
      1,
      "one explicit add request",
    );
    assert.match(
      testDom.window.document.querySelector('[data-testid="research-paper"]')?.textContent ?? "",
      /Attention Is All You Need/u,
    );

    await click(
      testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="papers-open"]')!,
    );
    assert.match(
      testDom.window.document.querySelector('[data-testid="paper-text"]')?.textContent ?? "",
      /dispenses with recurrence/u,
    );

    await choose("Link target", "Training job · My fine-tune");
    await click(
      testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="paper-link-add"]')!,
    );
    assert.deepEqual(
      requests.slice(-3).map((request) => request.op),
      ["linkPaper", "getPaper", "listPapers"],
    );
    assert.match(
      testDom.window.document.querySelector('[data-testid="paper-detail"]')?.textContent ?? "",
      /My fine-tune/u,
    );

    const search = testDom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search papers"]',
    )!;
    await type(search, "attention");
    const lastList = [...requests].reverse().find((request) => request.op === "listPapers");
    assert.deepEqual(
      lastList,
      { op: "listPapers", query: "attention" },
      "search is a local list request",
    );

    // Remote search: typing sends nothing; only the Search submit contacts the source.
    const remoteSearches = () => requests.filter((request) => request.op === "searchRemotePapers");
    const remoteInput = testDom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Remote paper search"]',
    )!;
    await type(remoteInput, "attention");
    assert.equal(remoteSearches().length, 0, "typing must not search remotely");
    await click(
      testDom.window.document.querySelector<HTMLButtonElement>(
        '[data-testid="papers-search-remote"]',
      )!,
    );
    assert.deepEqual(remoteSearches(), [
      { op: "searchRemotePapers", source: "arxiv", query: "attention" },
    ]);
    assert.match(
      testDom.window.document.querySelector('[data-testid="papers-search-result"]')?.textContent ??
        "",
      /Attention Is All You Need/u,
    );
    const addsBefore = requests.filter((request) => request.op === "addPaperByArxiv").length;
    await click(
      testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="papers-search-add"]')!,
    );
    assert.equal(
      requests.filter((request) => request.op === "addPaperByArxiv").length,
      addsBefore + 1,
      "adding a result is a second explicit add request",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

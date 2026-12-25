// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/foreignExtensionsSectionRow1611.test.tsx
// Row 1611 class 2 panel (specs/cross-editor-executable-translation.md, "Class 2"): showing it
// only lists; Review stages without installing; Install stays disabled until the license is
// accepted and echoes the exact consent text; a new install is off; Enable sends the package
// hash; Run sends the trusted workspace identity and file; nothing is written until Write to file,
// which sends the run's original hash.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ForeignExtensionReview,
  ForeignExtensionRunResult,
  ForeignExtensionView,
} from "@orvlet/shared/foreign-extension-contract";
import { ForeignExtensionsPanel, type ForeignExtensionService } from "../src/settings/ForeignExtensionsSection.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const REVIEW: ForeignExtensionReview = {
  stagingId: "stage-1",
  source: { kind: "open-vsx", namespace: "wmaurer", name: "change-case" },
  packageSha256: "a".repeat(64),
  registrySha256Verified: true,
  registry: { verified: false, deprecated: false, license: "MIT" },
  analysis: {
    supported: true,
    reasons: [],
    id: "wmaurer.change-case",
    name: "change-case",
    publisher: "wmaurer",
    version: "1.0.0",
    commands: [{ command: "extension.changeCase.upper", title: "Change Case upper" }],
    activationEvents: [],
    configurationDefaults: {},
    notUsed: [],
  },
  license: { declared: "MIT", fileName: "LICENSE.md", text: "The MIT License (MIT)" },
  consentText: "wmaurer.change-case 1.0.0\nDeclared license: MIT\nLicense file (LICENSE.md):\nThe MIT License (MIT)",
  fileCount: 90,
  unpackedBytes: 190_000,
};

function viewOf(enabled: boolean): ForeignExtensionView {
  return {
    id: "wmaurer.change-case",
    version: "1.0.0",
    source: REVIEW.source,
    packageSha256: REVIEW.packageSha256,
    treeSha256: "b".repeat(64),
    license: REVIEW.license,
    licenseAcceptedAt: 1,
    installedAt: 1,
    enabled,
    commands: REVIEW.analysis.commands,
    notUsed: [],
    packageDir: "/data/packages/x",
    storageDir: "/data/storage/x",
  };
}

const RESULT: ForeignExtensionRunResult = {
  runId: "run-1",
  ok: true,
  extensionId: "wmaurer.change-case",
  command: "extension.changeCase.upper",
  relativePath: "notes.txt",
  originalSha256: "c".repeat(64),
  resultText: "HELLO WORLD\n",
  changed: true,
  editCount: 1,
  messages: [],
  output: [{ channel: "Change Case", text: "done\n" }],
  statusBar: [],
  unsupported: [],
  console: [],
  registeredCommands: ["extension.changeCase.upper"],
  durationMs: 90,
  sandbox: { profileSha256: "d".repeat(64), nodePermissionFlags: ["--permission"], runtime: "/x" },
};

test("sandboxed VS Code extensions: review, consent, install off, enable by hash, run, then explicit write", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  let installed: ForeignExtensionView | null = null;
  const service: ForeignExtensionService = {
    listForeignExtensions: async () => {
      calls.push("list");
      return { extensions: installed ? [installed] : [] };
    },
    searchOpenVsxExtensions: async (request) => {
      calls.push(`search:${request.query}`);
      return { listings: [{ namespace: "wmaurer", name: "change-case", version: "1.0.0", deprecated: false, verified: false }], skipped: 0, totalSize: 1, offset: 0 };
    },
    reviewOpenVsxExtension: async (request) => {
      calls.push(`review:${request.namespace}.${request.name}`);
      return REVIEW;
    },
    reviewForeignExtensionFile: async () => REVIEW,
    installForeignExtension: async (request) => {
      calls.push(`install:${request.stagingId}:${request.acceptedConsentText === REVIEW.consentText}`);
      installed = viewOf(false);
      return installed;
    },
    setForeignExtensionEnabled: async (request) => {
      calls.push(`enable:${request.enabled}:${request.treeSha256 ?? ""}`);
      installed = viewOf(request.enabled);
      return installed;
    },
    removeForeignExtension: async () => {},
    runForeignExtensionCommand: async (request) => {
      calls.push(`run:${request.id}:${request.command}:${request.workspacePath}:${request.workspaceIdentity ?? ""}:${request.relativePath}:${request.selections ? "cursor" : "whole"}`);
      return RESULT;
    },
    writeForeignExtensionResult: async (request) => {
      calls.push(`write:${request.relativePath}:${request.expectedOriginalSha256}:${request.text}`);
      return { written: true, sha256: "e".repeat(64) };
    },
  };
  const byTestId = <T extends Element>(testId: string) => doc.querySelector<T>(`[data-testid='${testId}']`);
  const setInput = (element: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  };
  try {
    await act(async () =>
      root.render(
        <ForeignExtensionsPanel service={service} pickFile={async () => null} workspacePath="/work/project" workspaceIdentity="ssh://host/project" />,
      ),
    );
    await act(async () => pause());
    assert.deepEqual(calls, ["list"], "showing the section only lists");
    assert.match(container.textContent ?? "", /not VS Code compatibility/u);
    assert.ok(byTestId("foreign-ext-empty"));

    await act(async () => setInput(byTestId<HTMLInputElement>("foreign-ext-search-input")!, "change case"));
    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-search")!.click());
    await act(async () => pause());
    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-review")!.click());
    await act(async () => pause());
    assert.deepEqual(calls.slice(1), ["search:change case", "review:wmaurer.change-case"]);
    assert.equal(byTestId("foreign-ext-license")?.textContent, REVIEW.consentText, "the exact license statement is shown");
    assert.match(byTestId("foreign-ext-review-card")?.textContent ?? "", /matches the SHA-256 Open VSX publishes/u);
    const install = byTestId<HTMLButtonElement>("foreign-ext-install")!;
    assert.equal(install.disabled, true, "Install waits for the license consent");

    await act(async () => byTestId<HTMLInputElement>("foreign-ext-consent")!.click());
    assert.equal(byTestId<HTMLButtonElement>("foreign-ext-install")!.disabled, false);
    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-install")!.click());
    await act(async () => pause());
    assert.ok(calls.includes("install:stage-1:true"));
    assert.match(byTestId("foreign-ext-status")?.textContent ?? "", /off until you enable it/u);
    assert.match(byTestId("foreign-ext-row")?.textContent ?? "", /· Off/u);
    assert.equal(byTestId("foreign-ext-run-form"), null, "an extension that is off offers no Run");

    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-enable")!.click());
    await act(async () => pause());
    assert.ok(calls.includes(`enable:true:${"b".repeat(64)}`), "Enable sends the package hash");
    assert.ok(byTestId("foreign-ext-run-form"));

    await act(async () => setInput(byTestId<HTMLInputElement>("foreign-ext-file")!, "notes.txt"));
    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-run")!.click());
    await act(async () => pause());
    assert.ok(calls.includes("run:wmaurer.change-case:extension.changeCase.upper:/work/project:ssh://host/project:notes.txt:whole"));
    assert.match(byTestId("foreign-ext-result-summary")?.textContent ?? "", /changed notes\.txt \(1 edit\)\. Not written yet\./u);
    assert.equal(byTestId("foreign-ext-result-text")?.textContent, "HELLO WORLD\n");
    assert.equal(calls.filter((call) => call.startsWith("write:")).length, 0, "a run writes nothing");

    await act(async () => byTestId<HTMLButtonElement>("foreign-ext-write")!.click());
    await act(async () => pause());
    assert.ok(calls.includes(`write:notes.txt:${"c".repeat(64)}:HELLO WORLD\n`));
    assert.match(byTestId("foreign-ext-written")?.textContent ?? "", /Wrote notes\.txt/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("without a Host service the section says so and offers nothing", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ForeignExtensionsPanel service={null} pickFile={async () => null} workspacePath={null} workspaceIdentity={null} />));
    assert.ok(doc.querySelector("[data-testid='foreign-ext-unavailable']"));
    assert.equal(doc.querySelector("[data-testid='foreign-ext-search-input']"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

// specs/conversation-import-wizard.md third slice: the Settings wizard lists discovered
// sessions from fakes, previews per file (bundle count, redaction note, refusal), and
// never calls apply until the explicit confirmation checkbox is ticked. Run from packages/ui:
// node --import tsx --experimental-test-module-mocks --test test/conversationImportWizard.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ClaudeCodeSessionDiscovery,
  ClaudeCodeSessionPreview,
} from "@orvlet/shared/claude-code-session-import-wizard";
import {
  ConversationImportWizard,
  type ConversationImportPort,
} from "../src/settings/ConversationImportWizard.js";

const DISCOVERY: ClaudeCodeSessionDiscovery = {
  sessions: [
    {
      path: "/home/u/.claude/projects/-proj/sess-a.jsonl",
      fileName: "sess-a.jsonl",
      relativePath: "-proj/sess-a.jsonl",
      projectSlug: "-proj",
      sizeBytes: 2048,
      mtimeMs: Date.UTC(2026, 9, 1),
    },
    {
      path: "/home/u/.claude/projects/-proj/broken.jsonl",
      fileName: "broken.jsonl",
      relativePath: "-proj/broken.jsonl",
      projectSlug: "-proj",
      sizeBytes: 64,
      mtimeMs: Date.UTC(2026, 9, 2),
    },
  ],
  missingRoots: [],
};
const PREVIEW: ClaudeCodeSessionPreview = {
  token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  expiresAt: Date.now() + 900_000,
  bundlesReady: 1,
  files: [
    {
      path: DISCOVERY.sessions[0]!.path,
      fileName: "sess-a.jsonl",
      sizeBytes: 2048,
      sourceByteIdentical: true,
      bundleCount: 1,
      dedupeKey: "claude-code:sess-a:0123456789abcdef",
      title: "Fix the alpha parser",
      entries: 3,
      redactions: 2,
      warnings: ["Tool results omitted; nothing was replayed: 1."],
    },
    {
      path: DISCOVERY.sessions[1]!.path,
      fileName: "broken.jsonl",
      sizeBytes: 64,
      sourceByteIdentical: true,
      bundleCount: 0,
      warnings: [],
      refusal: "Line 2 is not valid JSON; the whole session was refused.",
    },
  ],
};

function fakePort() {
  const calls: Array<{ name: string; args: unknown }> = [];
  const port: ConversationImportPort = {
    async discoverClaudeCodeSessions(params) {
      calls.push({ name: "discover", args: params });
      return DISCOVERY;
    },
    async stageClaudeCodeSessionImport(params) {
      calls.push({ name: "stage", args: params });
      return PREVIEW;
    },
    async applyClaudeCodeSessionImport(params) {
      calls.push({ name: "apply", args: params });
      return {
        results: params.dedupeKeys.map((dedupeKey) => ({ dedupeKey, taskId: "task-import-1" })),
      };
    },
    async releaseClaudeCodeSessionImport(params) {
      calls.push({ name: "release", args: params });
    },
  };
  return { calls, port };
}

const byTestId = <T extends Element = HTMLElement>(id: string) =>
  testDom.window.document.querySelector<T & Element>(`[data-testid="${id}"]`);
async function click(id: string) {
  const element = byTestId<HTMLElement>(id);
  assert.ok(element, `${id} exists`);
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function render(port: ConversationImportPort | null, workspacePath: string | null = "/proj") {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: string[] = [];
  await act(async () =>
    root.render(
      <ConversationImportWizard
        port={port}
        workspacePath={workspacePath}
        onOpenTask={(taskId) => opened.push(taskId)}
      />,
    ),
  );
  return { root, opened };
}

test("discovery renders, preview shows counts/refusal/redaction, confirm is required before apply", async () => {
  const { calls, port } = fakePort();
  const view = await render(port);
  try {
    await click("conversation-import-discover");
    const rows = testDom.window.document.querySelectorAll(
      '[data-testid="conversation-import-session"]',
    );
    assert.equal(rows.length, 2);
    assert.match(rows[0]?.textContent ?? "", /sess-a\.jsonl/u);
    assert.match(rows[0]?.textContent ?? "", /-proj/u);
    assert.deepEqual(
      calls.map((call) => call.name),
      ["discover"],
    );

    await click("conversation-import-stage");
    const good = byTestId("conversation-import-file-sess-a.jsonl");
    assert.match(good?.textContent ?? "", /Bundles ready: 1/u);
    assert.match(good?.textContent ?? "", /Fix the alpha parser/u);
    assert.match(good?.textContent ?? "", /Values redacted \(keys, tokens, home-folder paths\): 2/u);
    assert.match(good?.textContent ?? "", /Source file unchanged: yes/u);
    const refusal = byTestId("conversation-import-refusal");
    assert.match(refusal?.textContent ?? "", /whole session was refused/u);
    assert.match(
      byTestId("conversation-import-preview")?.textContent ?? "",
      /Previewing imported nothing/u,
    );
    // Nothing has imported yet — discovery and preview are read-only.
    assert.deepEqual(
      calls.map((call) => call.name),
      ["discover", "stage"],
    );

    // The Import button is disabled until the explicit confirmation is ticked.
    assert.equal(byTestId<HTMLButtonElement>("conversation-import-apply")?.disabled, true);
    await click("conversation-import-apply");
    assert.equal(calls.some((call) => call.name === "apply"), false);
    await click("conversation-import-confirm");
    assert.equal(byTestId<HTMLButtonElement>("conversation-import-apply")?.disabled, false);

    await click("conversation-import-apply");
    const apply = calls.find((call) => call.name === "apply");
    assert.ok(apply);
    assert.deepEqual((apply.args as { dedupeKeys: string[] }).dedupeKeys, [
      "claude-code:sess-a:0123456789abcdef",
    ]);
    assert.equal((apply.args as { token: string }).token, PREVIEW.token);
    assert.match(byTestId("conversation-import-created")?.textContent ?? "", /Imported/u);
  } finally {
    await act(async () => view.root.unmount());
  }
  assert.ok(calls.some((call) => call.name === "release"), "preview token released on unmount");
});

test("without an open project or a supporting Host the wizard explains instead of acting", async () => {
  const { calls, port } = fakePort();
  const noProject = await render(port, null);
  try {
    assert.match(byTestId("conversation-import-no-project")?.textContent ?? "", /Open a local project/u);
    assert.equal(byTestId("conversation-import-discover"), null);
  } finally {
    await act(async () => noProject.root.unmount());
  }
  const unsupported = await render(null);
  try {
    assert.match(
      byTestId("conversation-import-unsupported")?.textContent ?? "",
      /does not support/u,
    );
  } finally {
    await act(async () => unsupported.root.unmount());
  }
  assert.deepEqual(calls, []);
});

test("the source selector switches discovery to Codex or legacy ZCode and resets the review", async () => {
  const { calls, port } = fakePort();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(<ConversationImportWizard port={port} workspacePath="/proj" defaultSource="codex" />),
  );
  try {
    assert.equal(byTestId("conversation-import-source-codex")?.getAttribute("aria-checked"), "true");
    assert.match(byTestId("conversation-import-discover")?.textContent ?? "", /Find Codex sessions/u);
    await click("conversation-import-discover");
    assert.deepEqual(calls.at(-1), {
      name: "discover",
      args: { workspacePath: "/proj", source: "codex" },
    });
    await click("conversation-import-stage");
    assert.equal((calls.at(-1)?.args as { source?: string } | undefined)?.source, "codex");
    assert.ok(byTestId("conversation-import-preview"));

    // Switching source releases the staged preview and clears discovery before anything else.
    await click("conversation-import-source-zcode");
    assert.equal(byTestId("conversation-import-preview"), null);
    assert.equal(byTestId("conversation-import-discovery"), null);
    assert.equal(calls.at(-1)?.name, "release");
    assert.match(
      byTestId("conversation-import-discover")?.textContent ?? "",
      /Find ZCode sessions/u,
    );
    await click("conversation-import-discover");
    assert.deepEqual(calls.at(-1), {
      name: "discover",
      args: { workspacePath: "/proj", source: "zcode" },
    });
    assert.equal(calls.some((call) => call.name === "apply"), false, "switching never imports");

    // Row 3197: Pi is a first-class source of the general import wizard, not only the welcome one.
    assert.ok(byTestId("conversation-import-source-pi"), "the Pi source is offered");
    await click("conversation-import-source-pi");
    assert.equal(
      byTestId("conversation-import-source-pi")?.getAttribute("aria-checked"),
      "true",
    );
    assert.match(
      byTestId("conversation-import-discover")?.textContent ?? "",
      /Find Pi sessions/u,
    );
    await click("conversation-import-discover");
    assert.deepEqual(calls.at(-1), {
      name: "discover",
      args: { workspacePath: "/proj", source: "pi" },
    });
    await click("conversation-import-stage");
    assert.equal((calls.at(-1)?.args as { source?: string } | undefined)?.source, "pi");
    assert.ok(byTestId("conversation-import-preview"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("a session imported by another path shows why it was skipped; a capped database preview says more remain", async () => {
  const { calls, port } = fakePort();
  const skippedPreview: ClaudeCodeSessionPreview = {
    ...PREVIEW,
    bundlesReady: 0,
    moreSessions: 7,
    files: [
      {
        path: DISCOVERY.sessions[0]!.path,
        fileName: "sess-a.jsonl",
        sizeBytes: 2048,
        sourceByteIdentical: true,
        bundleCount: 0,
        warnings: [],
        skipped: true,
        skippedReason: "Already imported as a task through the onboarding Sessions step.",
      },
    ],
  };
  port.stageClaudeCodeSessionImport = async (params) => {
    calls.push({ name: "stage", args: params });
    return skippedPreview;
  };
  const { root } = await render(port);
  try {
    await click("conversation-import-discover");
    await click("conversation-import-stage");
    assert.equal(
      byTestId("conversation-import-skipped")?.textContent,
      "Already imported as a task through the onboarding Sessions step.",
    );
    assert.match(byTestId("conversation-import-more")?.textContent ?? "", /7 older session\(s\)/u);
    assert.equal(byTestId<HTMLInputElement>("conversation-import-confirm")?.disabled, true);
    assert.equal(calls.some((call) => call.name === "apply"), false);
  } finally {
    await act(async () => root.unmount());
  }
});

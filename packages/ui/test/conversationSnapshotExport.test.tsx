// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationSnapshotExport.test.tsx
// Row 1825 (specs/conversation-export.md, "Read-only snapshot"): the task Export dialog offers a read-only
// snapshot, previews the whole file (not only its first 20,000 characters) with the redaction count, and
// Save writes exactly the previewed bytes.
import "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { conversationRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { requestConversationExport } from "../src/v4/conversationExportRequests.js";
import { useConversationExport } from "../src/v4/ConversationExportDialog.js";
import { testDom } from "./domGlobals.js";

const START = 1_760_000_000_000;
// Assembled at run time so this file holds no scannable secret.
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2"}`;

function rows() {
  return [
    conversationRowSchema.parse({ rowId: 1, turnId: "t", createdAt: START, createdAtSeq: 1, kind: "turnHeader", origin: "userInput", executionKind: "agent", state: "completedSuccess", startedAt: START, endedAt: START + 1_000, performance: { modelRequestCount: 1 } }),
    conversationRowSchema.parse({ rowId: 2, turnId: "t", createdAt: START + 1, createdAtSeq: 2, kind: "userInput", origin: "realUser", text: `My token is ${TOKEN}. ${"Please review this long note. ".repeat(900)}` }),
    conversationRowSchema.parse({ rowId: 3, turnId: "t", createdAt: START + 2, createdAtSeq: 3, kind: "assistantText", text: "The end of the conversation.", state: "complete" }),
  ];
}

function Harness({ store, platform }: { store: ConversationProjectionStore; platform: Pick<IPlatformService, "saveFile"> }) {
  return useConversationExport({ sessionId: "task-1", store, title: "Shared task", platform, workspacePath: "/work/p", workspaceIdentity: "local" });
}

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("the read-only snapshot is previewed in full with its redaction count and saved byte for byte", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const directory = await mkdtemp(join(tmpdir(), "orvlet-snapshot-"));
  let savedPath = "";
  const platform = {
    async saveFile(payload: { data: ArrayBuffer; suggestedName: string }) {
      savedPath = join(directory, payload.suggestedName);
      await writeFile(savedPath, new Uint8Array(payload.data));
      return { success: true, path: savedPath };
    },
  } as Pick<IPlatformService, "saveFile">;
  const store = { readAllRowsForExport: async () => rows() } as unknown as ConversationProjectionStore;
  await act(async () =>
    root.render(
      <ServiceProvider services={{} as IServiceAccessor}>
        <OrvletIntlProvider>
          <Harness store={store} platform={platform} />
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  try {
    await act(async () => {
      assert.equal(requestConversationExport({ taskId: "task-1", action: "export" }), true);
    });
    await flush();
    const document = testDom.window.document;
    const pick = async (format: string) => {
      await act(async () => document.querySelector<HTMLButtonElement>(`[data-testid="conversation-export-format-${format}"]`)!.click());
      await flush();
      await flush();
    };
    const preview = () => document.querySelector<HTMLElement>('[data-testid="conversation-export-preview"]')!.textContent ?? "";

    await pick("html");
    assert.ok(preview().length < 20_100 && preview().endsWith("…"), "an ordinary export previews only the start");

    await pick("snapshot");
    assert.match(document.querySelector('[data-testid="conversation-export-snapshot-description"]')?.textContent ?? "", /never updates/u);
    const text = preview();
    assert.ok(text.length > 20_000, `the snapshot preview is complete (${text.length} characters)`);
    assert.match(text, /The end of the conversation\./u, "the last message is in the preview");
    assert.match(text, /Read-only snapshot\./u);
    assert.doesNotMatch(text, /ghp_|a1B2c3D4/u, "the token is redacted in the preview");
    assert.match(document.querySelector('[data-testid="conversation-export-redactions"]')?.textContent ?? "", /(1 value|\d+ values) redacted/u);

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="conversation-export-save"]')!.click());
    await flush();
    assert.match(savedPath, /Shared-task-\d{4}-\d{2}-\d{2}-snapshot\.html$/u);
    assert.equal(await readFile(savedPath, "utf8"), text, "the saved file is exactly the previewed text");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
    await rm(directory, { recursive: true, force: true });
  }
});

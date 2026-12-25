import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { taskBundleTranscriptDiffHash, type TaskBundleReceipt } from "@orvlet/shared/task-bundle";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { requestConversationExport } from "../src/v4/conversationExportRequests.js";
import { useConversationExport } from "../src/v4/ConversationExportDialog.js";
import { testDom } from "./domGlobals.js";

const rows = [
  {
    kind: "userInput",
    rowId: 1,
    turnId: "public",
    createdAt: 1,
    origin: "realUser",
    text: "Saved task",
  },
  { kind: "assistantText", rowId: 2, turnId: "public", createdAt: 2, text: "Complete." },
  {
    kind: "userInput",
    rowId: 3,
    turnId: "private",
    createdAt: 3,
    origin: "realUser",
    text: "!!private marker",
    privateShell: true,
  },
] as unknown as ConversationRow[];
const store = { readAllRowsForExport: async () => rows } as unknown as ConversationProjectionStore;
function receipt(hash: string): TaskBundleReceipt {
  return {
    version: 1,
    algorithm: "ed25519",
    keyId: "a".repeat(16),
    sessionHash: "b".repeat(64),
    transcriptDiffHash: hash,
    auditExcerpt: [
      {
        seq: 1,
        hash: "c".repeat(64),
        keyId: "a".repeat(16),
        signature: Buffer.alloc(64).toString("base64"),
      },
    ],
    signature: Buffer.alloc(64).toString("base64"),
  };
}
const flush = async () => {
  await act(async () => new Promise((done) => setTimeout(done, 0)));
};
async function openBundle() {
  await act(async () => {
    assert.equal(requestConversationExport({ taskId: "saved-task", action: "export" }), true);
  });
  await flush();
  const button = testDom.window.document.querySelector<HTMLButtonElement>(
    '[data-testid="conversation-export-format-bundle"]',
  );
  assert.ok(button);
  await act(async () => button.click());
  await flush();
  await flush();
}
function setup(sign: (params: { transcriptDiffHash: string }) => Promise<TaskBundleReceipt>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: unknown[] = [];
  const saves: string[] = [];
  const services = {
    orvletAgentService: {
      signTaskBundleReceipt: async (params: { transcriptDiffHash: string }) => {
        requests.push(params);
        return sign(params);
      },
    },
  } as unknown as IServiceAccessor;
  function Harness({ identity }: { identity: string }) {
    return useConversationExport({
      sessionId: "saved-task",
      store,
      title: "Saved",
      workspacePath: "/same/path",
      workspaceRoot: "/same/path",
      workspaceIdentity: identity,
      remoteSessionId: "remote-session",
      platform: {
        saveFile: async (payload) => {
          saves.push(new TextDecoder().decode(payload.data));
          return { success: true, path: "/synthetic/export.json" };
        },
      },
    });
  }
  const render = (identity: string, accessor = services) =>
    root.render(
      <ServiceProvider services={accessor}>
        <OrvletIntlProvider>
          <Harness identity={identity} />
        </OrvletIntlProvider>
      </ServiceProvider>,
    );
  return {
    requests,
    saves,
    render,
    close: async () => {
      await act(async () => root.unmount());
      container.replaceChildren();
      await act(async () =>
        testDom.window.document
          .querySelector<HTMLButtonElement>('#orvlet-toast-host button[aria-label="Close"]')
          ?.click(),
      );
    },
  };
}

test("signed task preview preserves routing and explicit Save writes exactly the preview", async () => {
  const f = setup(async (params) => receipt(params.transcriptDiffHash));
  try {
    await act(async () => f.render("remote:host-one"));
    await openBundle();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(Object.keys(f.requests[0] as object).sort(), [
      "remoteSessionId",
      "sessionId",
      "transcriptDiffHash",
      "workspaceIdentity",
      "workspacePath",
    ]);
    const preview =
      testDom.window.document.querySelector('[data-testid="conversation-export-preview"]')
        ?.textContent ?? "";
    assert.ok(preview.includes('"receipt"'));
    assert.ok(!preview.includes("private marker"));
    const bundle = JSON.parse(preview);
    assert.equal(await taskBundleTranscriptDiffHash(bundle), bundle.receipt.transcriptDiffHash);
    assert.equal(f.saves.length, 0);
    const save = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-save"]',
    )!;
    assert.equal(save.disabled, false);
    await act(async () => save.click());
    await flush();
    assert.deepEqual(f.saves, [preview]);
  } finally {
    await f.close();
  }
});

test("same-path owner replacement discards a late signer result", async () => {
  let resolve!: (value: TaskBundleReceipt) => void;
  let hash = "";
  const f = setup(async (params) => {
    hash = params.transcriptDiffHash;
    return new Promise((done) => {
      resolve = done;
    });
  });
  try {
    await act(async () => f.render("remote:host-one"));
    await openBundle();
    await act(async () => f.render("remote:host-two"));
    await act(async () => resolve(receipt(hash)));
    await flush();
    assert.equal(f.saves.length, 0);
    assert.equal(
      testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'),
      null,
    );
  } finally {
    await f.close();
  }
});

test("unavailable or mismatched signer cannot enable a signed Save", async () => {
  for (const sign of [
    async () => {
      throw new Error("Signer unavailable");
    },
    async () => receipt("d".repeat(64)),
  ]) {
    const f = setup(sign);
    try {
      await act(async () => f.render("remote:host-one"));
      await openBundle();
      const save = testDom.window.document.querySelector<HTMLButtonElement>(
        '[data-testid="conversation-export-save"]',
      );
      assert.equal(save?.disabled, true);
      assert.equal(f.saves.length, 0);
    } finally {
      await f.close();
    }
  }
});

// Keep toast expiration updates inside React act after the intentionally rejected previews.
test.after(async () => {
  await act(async () => new Promise((done) => setTimeout(done, 3_500)));
});

test("review replacement service cannot Save a previous signer preview while fresh signing is pending", async () => {
  const f = setup(async (params) => receipt(params.transcriptDiffHash));
  let resolveNew!: (v: TaskBundleReceipt) => void;
  let hash = "";
  try {
    await act(async () => f.render("remote:host-one"));
    await openBundle();
    const oldPreview = testDom.window.document.querySelector(
      '[data-testid="conversation-export-preview"]',
    )?.textContent;
    assert.ok(oldPreview?.includes('"receipt"'));
    const replacement = {
      orvletAgentService: {
        signTaskBundleReceipt: async (params: { transcriptDiffHash: string }) => {
          hash = params.transcriptDiffHash;
          return new Promise<TaskBundleReceipt>((done) => {
            resolveNew = done;
          });
        },
      },
    } as unknown as IServiceAccessor;
    await act(async () => f.render("remote:host-one", replacement));
    await flush();
    assert.ok(resolveNew, "replacement owner really requested a new signature");
    const save = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-save"]',
    );
    assert.ok(save);
    await act(async () => save.click());
    await flush();
    assert.equal(
      f.saves.length,
      0,
      "previous service's signed preview must be ineligible immediately",
    );
    const fresh = receipt(hash);
    fresh.keyId = "e".repeat(16);
    fresh.auditExcerpt = fresh.auditExcerpt.map((entry) => ({ ...entry, keyId: fresh.keyId }));
    await act(async () => resolveNew(fresh));
    await flush();
    const currentSave = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-save"]',
    )!;
    assert.equal(currentSave.disabled, false, "replacement signer restores normal explicit Save");
    const currentPreview =
      testDom.window.document.querySelector('[data-testid="conversation-export-preview"]')
        ?.textContent ?? "";
    assert.equal(JSON.parse(currentPreview).receipt.keyId, fresh.keyId);
    await act(async () => currentSave.click());
    await flush();
    assert.deepEqual(
      f.saves,
      [currentPreview],
      "only the replacement service's exact signed preview is saved",
    );
  } finally {
    if (resolveNew) await act(async () => resolveNew(receipt(hash)));
    await f.close();
  }
});

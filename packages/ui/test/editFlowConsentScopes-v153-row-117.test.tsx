import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IEditorCompletionService } from "@orvlet/services";
import type { EditFlowRequest, EditorCompletionDescribeRequest } from "@orvlet/shared";
import { EditFlowPanel } from "../src/file-editor/EditFlowPanel.js";
import { useEditFlowStore } from "../src/file-editor/editFlowStore.js";
import {
  DEFAULT_FILE_EDITOR_SETTINGS,
  useFileEditorSettings,
} from "../src/lib/fileEditorSettings.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

test("with Wisp selected for completions, Edit Flow still requires approval for the chat provider", async () => {
  const workspaceKey = "/legacy-cursor-consent";
  const providerId = "legacy-settings-provider";
  const requests: EditFlowRequest[] = [];
  const service = {
    async describe(request: EditorCompletionDescribeRequest) {
      assert.equal(request.modelOverride, undefined, "Edit Flow describes the provider receiving the diffs");
      return {
        available: true,
        providerId,
        providerName: "Remote model",
        modelId: "remote-coder",
        local: false,
        path: "chat" as const,
      };
    },
    async complete() {
      return { status: "empty" as const, latencyMs: 0 };
    },
    async suggestEdit() {
      return { status: "empty" as const, latencyMs: 0 };
    },
    async synthesizeEditFlow(request: EditFlowRequest) {
      requests.push(request);
      return {
        status: "ok" as const,
        intent: "Update the related file",
        steps: [{ title: "Review the dependent change" }],
        providerId,
        modelId: "remote-coder",
        latencyMs: 1,
      };
    },
    async checkEditFlowPaths() {
      return { accepted: [], refused: [] };
    },
    async cancel() {},
  } satisfies IEditorCompletionService;

  useEditFlowStore.getState().clear(workspaceKey);
  useFileEditorSettings.getState().update({
    ...DEFAULT_FILE_EDITOR_SETTINGS,
    aiCompletions: false,
    completionModel: { providerId: "local-engine", modelId: "philipjohnbasile/Wisp-2-0.8B-MLX-8bit" },
    completionConsentProviderIds: [providerId],
    inlineCompletionConsentProviderIds: [],
    editFlowConsentProviderIds: [],
  });
  const root = createRoot(testDom.window.document.getElementById("root")!);

  try {
    await act(async () => {
      root.render(
        <EditFlowPanel
          workspaceKey={workspaceKey}
          workspaceRoot={workspaceKey}
          service={service}
          sendToTask={null}
        />,
      );
    });
    await act(async () => {
      useEditFlowStore.getState().record(workspaceKey, {
        path: `${workspaceKey}/src/one.ts`,
        relativePath: "src/one.ts",
        previous: "one\n",
        saved: "changed one\n",
      });
      useEditFlowStore.getState().record(workspaceKey, {
        path: `${workspaceKey}/src/two.ts`,
        relativePath: "src/two.ts",
        previous: "two\n",
        saved: "changed two\n",
      });
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

    const suggest = testDom.window.document.querySelector<HTMLButtonElement>(
      "[data-testid=file-editor-edit-flow-suggest]",
    );
    assert.ok(suggest, "Edit Flow is available once two changed files are tracked");
    await act(async () => suggest.click());

    const pending = useConfirmDialogStore.getState().pendingRequest;
    assert.ok(pending, "the ambiguous legacy cursor grant does not authorize project diffs");
    assert.match(pending.title, /Remote model/u);
    assert.match(pending.description ?? "", /diffs of the files you changed in this project/u);
    assert.equal(requests.length, 0, "no project diff is sent before the broader confirmation");

    await act(async () => {
      useConfirmDialogStore.getState().settleConfirmation(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.remoteConsentProviderId, providerId);
    assert.deepEqual(
      useFileEditorSettings.getState().settings.completionConsentProviderIds,
      [providerId],
      "the ambiguous legacy value remains preserved for inline compatibility",
    );
    assert.deepEqual(
      useFileEditorSettings.getState().settings.editFlowConsentProviderIds,
      [providerId],
      "the broader grant is stored separately after explicit Edit Flow approval",
    );
  } finally {
    const pending = useConfirmDialogStore.getState().pendingRequest;
    if (pending) useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
    useEditFlowStore.getState().clear(workspaceKey);
    useFileEditorSettings.getState().update(DEFAULT_FILE_EDITOR_SETTINGS);
  }
});

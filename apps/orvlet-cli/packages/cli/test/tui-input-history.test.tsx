// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-input-history.test.tsx
// TUI prompt history (up arrow recall): prompts sent by the built CLI (`orvlet exec`, scripted model
// on 127.0.0.1, isolated home) are recorded in the session database; the TUI's history hook,
// reading that database through the session store, restores them newest first, steps forward again
// and finally restores the unsent draft. The arrow keys only recall while the draft is empty or a
// recalled entry is shown. Needs the CLI bundle built.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import React, { act } from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import { getOrvletCopy } from "@orvlet/i18n";
import type { ProjectId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { useInputHistory } from "../../tui/src/app-input-history.ts";
import { shouldHandleInputHistoryNavigation } from "../../tui/src/app-keyboard-helpers.ts";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

test("prompts sent earlier are recalled newest first and the draft comes back", async () => {
  const model = await startFakeModel([{ text: "One." }, { text: "Two." }, { text: "Three." }]);
  const home = await createIsolatedHome(model.port);
  try {
    for (const prompt of ["first prompt", "second prompt", "third prompt"]) {
      const result = await runCli(["exec", "--cwd", home.workspace, prompt], { env: home.env, cwd: home.workspace });
      assert.equal(result.code, 0, result.stderr);
    }
    const raw = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!);
    const projectID = (raw.prepare("select project_id from input_history limit 1").get() as { project_id: string }).project_id as ProjectId;
    raw.close();
    const store = await SqliteSessionStore.openStartup({ dbPath: home.env.ORVLET_SESSION_DB_PATH! });
    try {
      const copy = getOrvletCopy().tui;
      let api!: ReturnType<typeof useInputHistory>;
      let draft = "";
      const statuses: string[] = [];
      function View() {
        const draftRef = React.useRef("unsent draft");
        const [value, setValue] = React.useState("unsent draft");
        draft = value;
        api = useInputHistory({
          copy,
          draftAttachmentsRef: React.useRef([]),
          draftRef,
          inputHistoryDraftAttachmentsRef: React.useRef(undefined),
          inputHistoryDraftRef: React.useRef(undefined),
          inputHistoryIndexRef: React.useRef(0),
          nextAttachmentIdRef: React.useRef(1),
          // The TUI command wires this to the app's recallPreviousInputHistory (session store).
          options: {
            recallPreviousInput: (skip: number) => store.recallPreviousInputHistory({ projectID, skip }),
          } as never,
          setDraftAttachments: () => undefined,
          setDraftState: setValue,
          setDraftValue: (next: string) => {
            draftRef.current = next;
            setValue(next);
          },
          setInputCursorToEndVersion: () => undefined,
          setSlashSelection: () => undefined,
          setStatus: (status: React.SetStateAction<string>) => void statuses.push(String(status)),
          setStatusDetails: () => undefined,
        });
        return React.createElement("text", null, value);
      }
      const setup = await testRender(React.createElement(View), { width: 40, height: 2 });
      try {
        const step = async (action: () => Promise<void>) => act(async () => action());
        await step(() => api.recallPreviousInput());
        assert.equal(draft, "third prompt");
        await step(() => api.recallPreviousInput());
        assert.equal(draft, "second prompt");
        await step(() => api.recallPreviousInput());
        assert.equal(draft, "first prompt");
        await step(() => api.recallPreviousInput());
        assert.equal(draft, "first prompt", "nothing older");
        assert.equal(statuses.at(-1), copy.input.noPreviousInput);
        await step(() => api.recallNextInput());
        assert.equal(draft, "second prompt");
        await step(() => api.recallNextInput());
        assert.equal(draft, "third prompt");
        await step(() => api.recallNextInput());
        assert.equal(draft, "unsent draft", "down past the newest entry restores the draft");
      } finally {
        setup.renderer.destroy();
      }
    } finally {
      store.close();
    }
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("the arrows recall only on an empty draft or while browsing history", () => {
  assert.equal(shouldHandleInputHistoryNavigation({ draftValue: "", inputHistoryActive: false }), true);
  assert.equal(shouldHandleInputHistoryNavigation({ draftValue: "typing", inputHistoryActive: false }), false);
  assert.equal(shouldHandleInputHistoryNavigation({ draftValue: "second prompt", inputHistoryActive: true }), true);
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { LocalFileSearchHost, requestLocalFileSearch } from "../src/local-search/LocalFileSearchDialog.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";

test("local file search displays the NaturalLanguage fallback alongside meaning matches", async () => {
  const document = testDom.window.document;
  const root = createRoot(document.getElementById("root")!);
  const reason = "NaturalLanguage matched documents and transcripts. Images and video need CLIP.";
  let meaningUsed = true;
  registerBaseWorkspaceServices({
    systemService: {
      getLocalSearchStatus: async () => ({
        settings: { enabled: true, folders: [] },
        indexing: false,
        files: { document: 1, image: 1, video: 0, audio: 0 },
        withMeaning: 1,
        meaning: { available: true, model: "NaturalLanguage" },
      }),
      setLocalSearchSettings: async () => undefined,
      searchLocalFiles: async () => ({ results: [], meaningUsed, meaningReason: reason }),
    },
  } as unknown as IServiceAccessor);
  try {
    await act(async () => root.render(<OrvletIntlProvider><LocalFileSearchHost /></OrvletIntlProvider>));
    await act(async () => { requestLocalFileSearch(); });
    const input = document.querySelector<HTMLInputElement>('[data-testid="local-search-query"]');
    assert.ok(input);
    const value = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!;
    await act(async () => {
      value.set!.call(input, "an invoice");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    const form = input.form;
    assert.ok(form);
    const submit = () => act(async () => { form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })); });
    await submit();
    assert.ok(document.body.textContent?.includes(reason));
    assert.ok(!document.body.textContent?.includes("Meaning search was not used"));
    meaningUsed = false;
    await submit();
    assert.ok(document.body.textContent?.includes(`Meaning search was not used: ${reason}`));
  } finally {
    await act(async () => root.unmount());
    registerBaseWorkspaceServices(null);
  }
});

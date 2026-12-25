import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderDocumentComparisonArtifactMarkdown } from "@orvlet/shared/document-comparison";
import { ComparisonArtifactSources } from "../src/document-comparison/ComparisonArtifactSources.js";
import { SourceFileOpenerProvider } from "../src/artifacts/SourceFileOpenerContext.js";
import type { FileCodeViewerSource } from "../src/lib/codeViewer.js";
import { testDom } from "./domGlobals.js";
test("persisted comparison source opens exact artifact owner and refuses foreign or replaced leases", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container); const opened: FileCodeViewerSource[] = [];
  const owner = { workspacePath: "/same", workspaceIdentity: "remote:A", remoteSessionId: " A ", taskId: "task-A" };
  const content = renderDocumentComparisonArtifactMarkdown(["Cost"], [{ filePath: "source.txt", status: "done", values: ["7"] }], owner);
  const mount = async (identity: string, lease: string) => act(async () => root.render(
    <SourceFileOpenerProvider {...owner} onOpen={source => opened.push(source)}>
      <ComparisonArtifactSources content={content} tab={{ ...owner, workspaceIdentity: identity, remoteSessionId: lease }} />
    </SourceFileOpenerProvider>,
  ));
  try {
    await mount("remote:A", " A ");
    const link = container.querySelector<HTMLButtonElement>('button[aria-label="Open source source.txt"]'); assert.ok(link); assert.equal(link.disabled, false);
    await act(async () => link.click());
    assert.deepEqual(opened, [{ type: "file", title: "source.txt", path: "/same/source.txt", workspacePath: "/same", workspaceIdentity: "remote:A", workspaceRemoteSessionId: " A " }]);
    await mount("remote:A", "A"); const replaced = container.querySelector<HTMLButtonElement>('button[aria-label="Open source source.txt"]'); assert.ok(replaced); assert.equal(replaced.disabled, true); await act(async () => replaced.click()); assert.equal(opened.length, 1);
    await mount("remote:B", " A "); assert.equal(container.querySelector('button[aria-label="Open source source.txt"]'), null);
  } finally { await act(async () => root.unmount()); container.replaceChildren(); }
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TaskContextSourceTile } from "../src/task-context/TaskContextSources.js";
import type { ConversationTransport } from "../src/v4/transport.js";

const source = { ref: "image", fileName: "synthetic.png", mime: "image/png", bytes: 3, attachmentIndex: 0 };

test("source thumbnail reads the selected session, exposes owned bytes for preview, and aborts/revokes on close", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  const revoked: string[] = [];
  URL.createObjectURL = () => "blob:task-context-thumbnail";
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  let request: Parameters<ConversationTransport["attachmentRead"]>[0] | undefined;
  let previewHasBlob = false;
  try {
    await act(async () => root.render(<TaskContextSourceTile source={source} sessionId="task-a" readAttachment={async (params) => { request = params; return { bytes: new Uint8Array([1, 2, 3]), mediaType: "image/png" }; }} onPreview={(preview) => { previewHasBlob = Boolean(preview.blob); }} />));
    assert.equal(request?.sessionId, "task-a");
    assert.equal(request?.ref, "image");
    await act(async () => { (testDom.window.document.querySelector('button[aria-label="Preview synthetic.png"]') as HTMLButtonElement).click(); });
    assert.equal(previewHasBlob, true, "dialog can retain its own URL without depending on a mounted thumbnail");
    await act(async () => root.unmount());
    assert.equal(request?.signal?.aborted, true);
    assert.deepEqual(revoked, ["blob:task-context-thumbnail"]);
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test("a source tile offers attach-to-next-message and honors the disabled reason", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const attached: string[] = [];
  try {
    await act(async () => root.render(<TaskContextSourceTile source={source} sessionId="task-a" onPreview={() => assert.fail("attach does not preview")} onAttach={(item) => { attached.push(item.ref); }} />));
    const attach = container.querySelector<HTMLButtonElement>('button[aria-label="Attach synthetic.png to next message"]');
    assert.ok(attach, "per-source attach action renders");
    assert.equal(attach.disabled, false);
    await act(async () => attach.click());
    assert.deepEqual(attached, ["image"]);
    await act(async () => root.render(<TaskContextSourceTile source={source} sessionId="task-a" onPreview={() => undefined} onAttach={(item) => { attached.push(item.ref); }} attachDisabledReason="Read-only task window" />));
    const disabled = container.querySelector<HTMLButtonElement>('button[aria-label="Attach synthetic.png to next message"]');
    assert.equal(disabled?.disabled, true);
    assert.equal(disabled?.title, "Read-only task window");
  } finally { await act(async () => root.unmount()); }
});

test("attachment results never load an external website as a thumbnail", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TaskContextSourceTile source={source} sessionId="task-a" readAttachment={async () => ({ url: "https://example.test/private-image", mediaType: "image/png" })} onPreview={() => assert.fail("no unsafe preview")} />));
    assert.equal(container.querySelector("img"), null);
    assert.equal(container.querySelector("button"), null);
    assert.equal(container.querySelector('[title="Preview unavailable"]') !== null, true);
  } finally { await act(async () => root.unmount()); }
});

// specs/cloud-runner-sessions.md, "Desktop: Move to runner", step 5: the draft composer restores a
// saved draft only when its workspace or draft scope changes. On real Electron the moved task's
// first message was inserted into the runner workspace's draft and then cleared by a re-run of the
// restore effect caused by new callback identities while the remote workspace finished connecting,
// so no task started. The harness below runs the composer's restore rule with the same effect shape.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React, { act, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  composerDraftRestoreTargetKey,
  shouldApplyScheduledDraftRestore,
  shouldRestoreComposerDraft,
} from "../src/v4/composer/composerDraftRestoreTarget.js";

test("the restore rule: first restore, scope or workspace change restore; a same-target re-run does not", () => {
  const key = composerDraftRestoreTargetKey("/runner/project", "remote:ssh:h:22:u:/runner/project", "__draft__");
  assert.equal(shouldRestoreComposerDraft({ targetChanged: false, targetKey: key, restoredTargetKey: null }), true);
  assert.equal(shouldRestoreComposerDraft({ targetChanged: false, targetKey: key, restoredTargetKey: key }), false);
  assert.equal(shouldRestoreComposerDraft({ targetChanged: true, targetKey: key, restoredTargetKey: key }), true);
  const otherIdentity = composerDraftRestoreTargetKey("/runner/project", "remote:ssh:other:22:u:/runner/project", "__draft__");
  assert.notEqual(otherIdentity, key, "the same path on another host is another target");
  assert.equal(shouldRestoreComposerDraft({ targetChanged: false, targetKey: otherIdentity, restoredTargetKey: key }), true);
});

function DraftHarness({ scope, callbackGeneration, saved, onText }: { scope: string; callbackGeneration: number; saved: string; onText: (text: string) => void }) {
  const [text, setText] = useState("");
  const textRef = useRef("");
  const restoredRef = useRef<string | null>(null);
  const targetRef = useRef(scope);
  // A callback whose identity changes with every generation, like the composer's updateText.
  const updateText = useCallback(
    (next: string) => {
      textRef.current = next;
      setText(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [callbackGeneration],
  );
  useEffect(() => {
    const targetChanged = targetRef.current !== scope;
    targetRef.current = scope;
    const targetKey = composerDraftRestoreTargetKey("/w", "remote:ssh:h:22:u:/w", scope);
    if (!shouldRestoreComposerDraft({ targetChanged, targetKey, restoredTargetKey: restoredRef.current })) return;
    updateText(saved);
    restoredRef.current = targetKey;
  }, [scope, updateText, saved]);
  useEffect(() => onText(text), [onText, text]);
  return React.createElement("button", { onClick: () => updateText("This task was moved to this machine") });
}

test("text inserted into a draft survives a re-render with new callback identities; a scope change restores", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let seen = "";
  const onText = (value: string) => {
    seen = value;
  };
  try {
    await act(async () => root.render(React.createElement(DraftHarness, { scope: "__draft__", callbackGeneration: 0, saved: "", onText })));
    await act(async () => container.querySelector("button")!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.equal(seen, "This task was moved to this machine");
    await act(async () => root.render(React.createElement(DraftHarness, { scope: "__draft__", callbackGeneration: 1, saved: "", onText })));
    assert.equal(seen, "This task was moved to this machine", "a re-run for new callbacks keeps the inserted text");
    await act(async () => root.render(React.createElement(DraftHarness, { scope: "sess_1", callbackGeneration: 1, saved: "", onText })));
    assert.equal(seen, "", "switching to another draft scope restores that scope's draft");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the composer's draft restore effect returns early through the restore rule", async () => {
  const source = await readFile(new URL("../src/v4/ConversationComposer.tsx", import.meta.url), "utf8");
  const effect = source.slice(source.indexOf("const previousTarget = draftTargetRef.current;"), source.indexOf("const draft = transferredDraft ?? composerDraft;"));
  assert.ok(effect.includes("shouldRestoreComposerDraft("), "the restore effect asks the rule before restoring");
  assert.ok(effect.indexOf("shouldRestoreComposerDraft(") < effect.indexOf("snapshotDraftOfEditor()"), "and before touching the draft");
  assert.match(source, /restoreDraftInto\(api\);\s*restoredDraftTargetRef\.current = targetKey;/u, "a completed restore records its target");
});

// The failure seen on Electron: the composer switches to the runner workspace, schedules the restore
// of that workspace's (empty) saved draft for the next frame, and the Move to runner message is
// inserted before that frame. The scheduled restore must not clear it.
function FrameRestoreHarness({ workspace, saved, insert, onText }: { workspace: string; saved: string; insert: string | null; onText: (text: string) => void }) {
  const [text, setText] = useState("");
  const insertRevision = useRef(0);
  useEffect(() => {
    const atSchedule = insertRevision.current;
    const frame = setTimeout(() => {
      if (!shouldApplyScheduledDraftRestore({ insertRevisionAtSchedule: atSchedule, insertRevisionNow: insertRevision.current })) return;
      setText(saved);
    }, 0);
    return () => clearTimeout(frame);
  }, [workspace, saved]);
  useEffect(() => {
    if (insert === null) return;
    insertRevision.current += 1;
    setText(insert);
  }, [insert]);
  useEffect(() => onText(text), [onText, text]);
  return null;
}

test("a frame-delayed restore scheduled before an external insert keeps the inserted text", async () => {
  assert.equal(shouldApplyScheduledDraftRestore({ insertRevisionAtSchedule: 3, insertRevisionNow: 3 }), true);
  assert.equal(shouldApplyScheduledDraftRestore({ insertRevisionAtSchedule: 3, insertRevisionNow: 4 }), false);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let seen = "";
  const onText = (value: string) => {
    seen = value;
  };
  try {
    await act(async () => root.render(React.createElement(FrameRestoreHarness, { workspace: "local", saved: "local draft", insert: null, onText })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.equal(seen, "local draft");
    // One commit: the workspace switches to the runner and the moved message is inserted.
    await act(async () => root.render(React.createElement(FrameRestoreHarness, { workspace: "runner", saved: "", insert: "This task was moved to this machine", onText })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.equal(seen, "This task was moved to this machine", "the runner's empty saved draft does not replace the message");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the composer drops a scheduled restore after an applied external insert", async () => {
  const source = await readFile(new URL("../src/v4/ConversationComposer.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(applied\) externalInsertRevisionRef\.current \+= 1;/u);
  const applyDraft = source.slice(source.indexOf("const insertRevisionAtSchedule = externalInsertRevisionRef.current;"), source.indexOf("restoredDraftTargetRef.current = targetKey;\n      // Return the cursor"));
  assert.ok(applyDraft.includes("shouldApplyScheduledDraftRestore("), "the frame-delayed restore checks for a newer insert");
  assert.ok(applyDraft.indexOf("shouldApplyScheduledDraftRestore(") < applyDraft.indexOf("restoreDraftInto(api);"));
});

test("restore runs on the ready editor and defers only while the handle is missing", async () => {
  const source = await readFile(new URL("../src/v4/ConversationComposer.tsx", import.meta.url), "utf8");
  const restore = source.slice(source.indexOf("const applyDraft = () =>"), source.indexOf("requestAnimationFrame(applyDraft)"));
  assert.match(restore, /if \(inputApiRef\.current \|\| [^\n]+\) \{\s*applyDraft\(\);\s*return undefined;/);
  const edits = source.slice(source.indexOf("const handleEditorChange ="), source.indexOf("const handleEditorFocus ="));
  assert.match(edits, /externalInsertRevisionRef\.current \+= 1;/);
});

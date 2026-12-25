// Row 1472 (specs/intelligent-answers.md, "Follow-up drafts from answer choices"): the conversation
// pane's side. The pane alone decides whether an answer's draft may be placed, and places it through
// the composer's existing restore request. ConversationComposer and SessionPane cannot be imported
// under Node (their image assets need the app bundler), so the composer's restore guard is evaluated
// from its real source and the pane wiring is checked structurally, as in
// conversationComposerTaskTier.test.tsx; the full path is the row's scripted Electron run.
// Run with: cd packages/ui && pnpm exec tsx --test test/answerFollowUpTarget.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import React, { act, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import * as ts from "typescript";
import { resolveAnswerFollowUpApplied } from "../src/v4/answerFollowUpApplied.js";
import type { ComposerRestoreRequest } from "../src/v4/ConversationComposer.js";
import { resolveWorkspaceKey } from "../src/v4/workspaceKey.js";
import {
  answerFollowUpRestoreRequest,
  useAnswerFollowUpTarget,
  type AnswerFollowUpTargetOptions,
} from "../src/v4/composer/useAnswerFollowUpTarget.js";
import type {
  AnswerFollowUpOutcome,
  AnswerFollowUpRequest,
} from "../src/visualization/InteractiveAnswerFollowUp.js";

const REQUEST: AnswerFollowUpRequest = {
  workspaceKey: "remote:ssh:one:/same",
  sessionId: "task-one",
  responseKey: "17",
  componentId: "menu",
  text: "Suggest a menu.\n\nMy choices in \"Dinner menu\":\n- Guests: 6",
};

type Pane = Pick<AnswerFollowUpTargetOptions, "enabled" | "sessionId" | "workspaceKey">;

async function mountPane(
  t: TestContext,
  initial: Pane = { enabled: true, sessionId: "task-one", workspaceKey: "remote:ssh:one:/same" },
  placeTimeoutMs = 40,
) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const composerState = { current: { hasContent: false, busy: false } };
  const blocked = { current: false };
  const requestIds = { current: 41 };
  let restore: ComposerRestoreRequest | null = null;
  const restoreCalls: Array<ComposerRestoreRequest | null> = [];
  const setRestoreRequest = (next: SetStateAction<ComposerRestoreRequest | null>) => {
    restore = typeof next === "function" ? next(restore) : next;
    restoreCalls.push(restore);
  };
  let current!: ReturnType<typeof useAnswerFollowUpTarget>;
  function Probe({ pane }: { pane: Pane }) {
    current = useAnswerFollowUpTarget({
      ...pane,
      composerState,
      blocked,
      requestIds,
      setRestoreRequest,
      placeTimeoutMs,
    });
    return null;
  }
  let mounted = true;
  const render = (pane: Pane) => act(async () => root.render(<Probe pane={pane} />));
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => root.unmount());
    container.remove();
  };
  t.after(unmount);
  await render(initial);
  return {
    render,
    unmount,
    composerState,
    blocked,
    requestIds,
    restoreCalls,
    get restore() {
      return restore;
    },
    set restore(value: ComposerRestoreRequest | null) {
      restore = value;
    },
    get pane() {
      return current;
    },
  };
}

function track(promise: Promise<AnswerFollowUpOutcome>) {
  const state: { outcome: AnswerFollowUpOutcome | null } = { outcome: null };
  void promise.then((outcome) => {
    state.outcome = outcome;
  });
  return state;
}

/** Read through a call so an earlier assertion does not narrow the live value. */
const restoreId = (pane: { restore: ComposerRestoreRequest | null }) => pane.restore?.requestId ?? null;

const tick = (ms = 0) => act(async () => await new Promise((resolve) => setTimeout(resolve, ms)));
/** Ticks until `ready` holds (at most about a second), so a loaded machine does not race the placement. */
async function settle(ready: () => boolean) {
  for (let attempt = 0; attempt < 100 && !ready(); attempt++) await tick(10);
}

test("a matching answer places one editable restore request into the empty composer and is confirmed only when the composer applies it", async (t) => {
  // A generous deadline: this test is about confirmation, and a loaded machine must not withdraw the draft first.
  const pane = await mountPane(t, undefined, 10_000);
  const placed = track(pane.pane.target!.prepare(REQUEST));
  await settle(() => restoreId(pane) !== null);
  assert.deepEqual(pane.restore, {
    requestId: 41,
    sessionId: "task-one",
    workspaceKey: "remote:ssh:one:/same",
    inputKind: "sendText",
    text: REQUEST.text,
    attachments: [],
  });
  assert.equal(Object.hasOwn(pane.restore!, "submit"), false, "the request carries no submit option");
  assert.equal(Object.hasOwn(pane.restore!, "config"), false, "and no submission settings");
  assert.equal(pane.requestIds.current, 42, "the pane's restore id sequence is shared");
  assert.equal(placed.outcome, null, "not confirmed before the composer applied it");
  pane.pane.applied(7);
  await tick();
  assert.equal(placed.outcome, null, "another restore request does not confirm it");
  pane.pane.applied(41);
  await tick();
  assert.equal(placed.outcome, "placed");
  assert.equal(pane.restoreCalls.length, 1, "the pane clears an applied request itself, as for every restore");
  assert.deepEqual(
    answerFollowUpRestoreRequest(3, { sessionId: "s", workspaceKey: "w", text: "t" }),
    { requestId: 3, sessionId: "s", workspaceKey: "w", inputKind: "sendText", text: "t", attachments: [] },
  );
});

test("answers from another session, or the same path under another workspace identity, are refused without touching the composer", async (t) => {
  const pane = await mountPane(t, { enabled: true, sessionId: "task-one", workspaceKey: "remote:ssh:two:/same" });
  assert.equal(await pane.pane.target!.prepare(REQUEST), "other-conversation", "same path, other identity");
  await pane.render({ enabled: true, sessionId: "task-two", workspaceKey: "remote:ssh:one:/same" });
  assert.equal(await pane.pane.target!.prepare(REQUEST), "other-conversation", "other session");
  await pane.render({ enabled: true, sessionId: "task-one", workspaceKey: "/same" });
  assert.equal(await pane.pane.target!.prepare(REQUEST), "other-conversation", "a bare path is not the remote identity");
  await pane.render({ enabled: true, sessionId: "task-one", workspaceKey: "remote:ssh:one:/same" });
  assert.equal(await pane.pane.target!.prepare({ ...REQUEST, text: "  \n " }), "unavailable");
  assert.deepEqual(pane.restoreCalls, []);
  assert.equal(pane.requestIds.current, 41);
});

test("the composer must be empty and idle; a started draft is never replaced", async (t) => {
  const pane = await mountPane(t);
  pane.composerState.current = { hasContent: true, busy: false };
  assert.equal(await pane.pane.target!.prepare(REQUEST), "draft-in-use");
  pane.composerState.current = { hasContent: true, busy: true };
  assert.equal(await pane.pane.target!.prepare(REQUEST), "busy", "a submission in progress");
  pane.composerState.current = { hasContent: false, busy: false };
  pane.blocked.current = true;
  assert.equal(await pane.pane.target!.prepare(REQUEST), "busy", "connecting, rebuilding, a queue edit or another restore");
  assert.deepEqual(pane.restoreCalls, []);
  pane.blocked.current = false;
  const first = track(pane.pane.target!.prepare(REQUEST));
  assert.equal(await pane.pane.target!.prepare(REQUEST), "busy", "one follow-up at a time");
  assert.equal(pane.restoreCalls.length, 1);
  pane.pane.applied(41);
  await tick();
  assert.equal(first.outcome, "placed");
});

test("read-only panes and drafts without a session offer no target", async (t) => {
  const pane = await mountPane(t, { enabled: false, sessionId: "task-one", workspaceKey: "w" });
  assert.equal(pane.pane.target, null);
  await pane.render({ enabled: true, sessionId: null, workspaceKey: "w" });
  assert.equal(pane.pane.target, null);
});

test("an unapplied request is withdrawn on timeout, on a session change and on unmount, and never removes a newer request", async (t) => {
  const pane = await mountPane(t);
  const timedOut = track(pane.pane.target!.prepare(REQUEST));
  await tick(80);
  assert.equal(timedOut.outcome, "unavailable");
  assert.equal(restoreId(pane), null, "withdrawn");
  pane.pane.applied(41);
  await tick();
  assert.equal(timedOut.outcome, "unavailable", "a late apply changes nothing");

  const replaced = track(pane.pane.target!.prepare(REQUEST));
  const newer: ComposerRestoreRequest = { ...pane.restore!, requestId: 99, text: "queued prompt" };
  pane.restore = newer;
  await tick(80);
  assert.equal(replaced.outcome, "unavailable");
  assert.equal(pane.restore, newer, "a newer restore request is left alone");
  pane.restore = null;

  const switched = track(pane.pane.target!.prepare(REQUEST));
  await tick();
  assert.equal(restoreId(pane), 43);
  await pane.render({ enabled: true, sessionId: "task-two", workspaceKey: "remote:ssh:one:/same" });
  await tick();
  assert.equal(switched.outcome, "unavailable");
  assert.equal(restoreId(pane), null);

  await pane.render({ enabled: true, sessionId: "task-one", workspaceKey: "remote:ssh:one:/same" });
  const closed = track(pane.pane.target!.prepare(REQUEST));
  await tick();
  assert.equal(restoreId(pane), 44);
  await pane.unmount();
  await tick();
  assert.equal(closed.outcome, "unavailable");
  assert.equal(restoreId(pane), null);
});

const composerSource = readFileSync(new URL("../src/v4/ConversationComposer.tsx", import.meta.url), "utf8");
const paneSource = readFileSync(new URL("../src/v4/SessionPane.tsx", import.meta.url), "utf8");
const parse = (name: string, text: string) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function find<T extends ts.Node>(root: ts.Node, match: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

type ApplyRestore = (options: Record<string, unknown>) => number | null;

/** The composer's real restore guard, compiled from its source (it is a module-private function). */
function composerRestoreGuard(): ApplyRestore {
  const file = parse("ConversationComposer.tsx", composerSource);
  const [declaration] = find(file, (node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "applyComposerRestoreRequestToComposer",
  );
  assert.ok(declaration, "the composer keeps one restore guard");
  const javascript = ts.transpileModule(declaration.getText(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function(`${javascript}\nreturn applyComposerRestoreRequestToComposer;`)() as ApplyRestore;
}

test("the composer applies a follow-up restore request as editable text only in its own conversation and only when empty", () => {
  const apply = composerRestoreGuard();
  const restore = answerFollowUpRestoreRequest(41, REQUEST);
  const run = (overrides: Record<string, unknown> = {}) => {
    const calls: string[] = [];
    const result = apply({
      appliedRequestId: null,
      currentSessionId: "task-one",
      currentWorkspaceKey: "remote:ssh:one:/same",
      hasDraftContent: false,
      inputApi: { setText: (text: string) => calls.push(`setText:${text}`) },
      request: restore,
      requestFocus: () => calls.push("focus"),
      restoreSessionOwnedAttachments: (attachments: unknown[]) => (calls.push(`attachments:${attachments.length}`), true),
      restoreDraftConfig: () => calls.push("config"),
      scheduleDraftPersist: () => calls.push("persist"),
      updateText: (text: string) => calls.push(`updateText:${text}`),
      ...overrides,
    });
    return { result, calls };
  };
  assert.deepEqual(run(), {
    result: 41,
    calls: ["attachments:0", `setText:${REQUEST.text}`, `updateText:${REQUEST.text}`, "persist", "focus"],
  });
  for (const overrides of [
    { hasDraftContent: true },
    { currentSessionId: "task-two" },
    { currentWorkspaceKey: "remote:ssh:two:/same" },
    { currentWorkspaceKey: "/same" },
    { inputApi: null },
  ]) {
    assert.deepEqual(run(overrides), { result: null, calls: [] }, JSON.stringify(overrides));
  }
  assert.deepEqual(run({ appliedRequestId: 41 }), { result: 41, calls: [] }, "applied once");

  // The restore request type has no submit option, unlike the Quick Entry insert request.
  const file = parse("ConversationComposer.tsx", composerSource);
  const members = (name: string) => {
    const [declaration] = find(file, (node): node is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(node) && node.name.text === name,
    );
    assert.ok(declaration, name);
    return declaration.members.map((member) => member.name?.getText(file));
  };
  assert.deepEqual(members("ComposerRestoreRequest"), [
    "requestId",
    "sessionId",
    "workspaceKey",
    "inputKind",
    "text",
    "attachments",
    "config",
  ]);
  assert.ok(members("ExternalTextInsertRequest").includes("submit"), "the auto-submitting path is a different request");
});

test("SessionPane offers its own target around its timeline and routes the draft through its composer restore request", () => {
  const file = parse("SessionPane.tsx", paneSource);
  const [call] = find(file, (node): node is ts.CallExpression =>
    ts.isCallExpression(node) && node.expression.getText(file) === "useAnswerFollowUpTarget",
  );
  assert.ok(call, "SessionPane creates the follow-up target");
  const options = call.arguments[0];
  assert.ok(options && ts.isObjectLiteralExpression(options));
  const properties = Object.fromEntries(
    options.properties.map((property) =>
      ts.isPropertyAssignment(property)
        ? [property.name.getText(file), property.initializer.getText(file)]
        : [property.getText(file), property.getText(file)],
    ),
  );
  assert.deepEqual(properties, {
    enabled: "!readOnly",
    sessionId: "sessionId",
    workspaceKey: "workspaceKey",
    composerState: "composerDraftStateRef",
    blocked: "answerFollowUpBlockedRef",
    requestIds: "nextComposerRestoreRequestIdRef",
    setRestoreRequest: "setComposerRestoreRequest",
  });
  assert.match(paneSource, /const \{ workspaceKey \} = resolveWorkspaceKey\(\{ workspaceIdentity, workspacePath \}\);/u);
  assert.equal(resolveWorkspaceKey({ workspaceIdentity: " remote-1 ", workspacePath: "/work" }).workspaceKey, "remote-1");
  assert.equal(resolveWorkspaceKey({ workspaceIdentity: " ", workspacePath: "/work" }).workspaceKey, "/work");

  const [timelinePane] = find(file, (node): node is ts.JsxSelfClosingElement =>
    ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === "SessionPaneConversationLayout",
  );
  assert.match(timelinePane?.getText(file) ?? "", /\banswerFollowUpTarget=\{answerFollowUp\.target\}/u);
  const timelineFile = parse("SessionPaneTimeline.tsx", readFileSync(new URL("../src/v4/SessionPaneTimeline.tsx", import.meta.url), "utf8"));
  const providers = find(timelineFile, (node): node is ts.JsxElement =>
    ts.isJsxElement(node) && node.openingElement.tagName.getText(timelineFile) === "AnswerFollowUpTargetContext.Provider",
  );
  assert.equal(providers.length, 1);
  const provider = providers[0]!;
  assert.equal(provider.openingElement.attributes.getText(timelineFile), "value={props.answerFollowUpTarget}");
  const timelines = find(provider, (node): node is ts.JsxSelfClosingElement =>
    ts.isJsxSelfClosingElement(node) && node.tagName.getText(timelineFile) === "ConversationTimeline",
  );
  assert.equal(timelines.length, 1, "the pane's own timeline is inside its target");

  const restoreApplied = readFileSync(new URL("../src/v4/useSessionPaneHandleComposerRestoreApplied.ts", import.meta.url), "utf8");
  assert.match(restoreApplied, /answerFollowUpApplied\(requestId\);/u);
  const applied = () => {};
  assert.equal(resolveAnswerFollowUpApplied({ answerFollowUp: { applied } }).answerFollowUpApplied, applied);
  assert.match(paneSource, /const \{ answerFollowUpApplied \} = resolveAnswerFollowUpApplied\(\{ answerFollowUp \}\);/u);
  assert.match(paneSource, /const \{ handleComposerRestoreApplied \} = useSessionPaneHandleComposerRestoreApplied\(\{[^}]*\banswerFollowUpApplied,/u);
  assert.match(paneSource, /\bcomposerRestoreRequest=\{composerRestoreRequest\}/u);
  assert.match(paneSource, /\bonComposerRestoreApplied=\{handleComposerRestoreApplied\}/u);
  const [blocked] = find(file, (node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    node.left.getText(file) === "answerFollowUpBlockedRef.current",
  );
  assert.ok(blocked);
  assert.equal(
    blocked.right.getText(file).replace(/\s+/gu, " "),
    "connecting || draftRuntimeRebuilding || queueEditOperation !== null || composerRestoreRequest !== null",
  );
  // The follow-up never reaches a send or command path of its own.
  const hook = readFileSync(new URL("../src/v4/composer/useAnswerFollowUpTarget.ts", import.meta.url), "utf8");
  assert.doesNotMatch(hook, /dispatchCommand|dispatchSendText|onSendText|submit\s*:|fetch\(|window\./u);
});

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { IParser } from "@xterm/xterm";
import { TerminalNeedsInputBadge } from "../src/terminal/TerminalNeedsInputBadge.js";
import {
  acknowledgeTerminalAgentNeedsInput,
  getPendingTerminalAgentNotifications,
  isTerminalAgentNotification,
  markTerminalAgentNeedsInput,
  registerTerminalAgentNotificationHandlers,
} from "../src/terminal/terminalAgentNotifications.js";

test("OSC notification classification accepts notifications and ignores progress/control actions", () => {
  assert.equal(isTerminalAgentNotification(9, "Orvlet: approval needed."), true);
  assert.equal(isTerminalAgentNotification(9, "4;1;50"), false);
  assert.equal(isTerminalAgentNotification(9, "4"), false);
  assert.equal(isTerminalAgentNotification(9, "   "), false);

  assert.equal(isTerminalAgentNotification(99, ";Orvlet needs attention"), true);
  assert.equal(isTerminalAgentNotification(99, "i=run-1;Title"), true);
  assert.equal(isTerminalAgentNotification(99, "i=run-1:p=body;Details"), true);
  assert.equal(isTerminalAgentNotification(99, "i=run-1:p=close;"), false);
  assert.equal(isTerminalAgentNotification(99, "i=run-1:p=alive;"), false);
  assert.equal(isTerminalAgentNotification(99, "i=run-1:p=?;"), false);
  assert.equal(isTerminalAgentNotification(99, "i=run-1:p=buttons;Continue"), false);

  assert.equal(isTerminalAgentNotification(777, "notify;Orvlet;Approval needed"), true);
  assert.equal(isTerminalAgentNotification(777, "notify;Orvlet"), true);
  assert.equal(isTerminalAgentNotification(777, "set-title;Orvlet"), false);
  assert.equal(isTerminalAgentNotification(8, "https://example.test"), false);
});

test("OSC handlers are session-scoped and dispose with their xterm owner", () => {
  const callbacks = new Map<number, (data: string) => boolean>();
  const registrations = new Map<number, number>();
  const parser = {
    registerOscHandler(code: number, callback: (data: string) => boolean) {
      callbacks.set(code, callback);
      registrations.set(code, (registrations.get(code) ?? 0) + 1);
      return { dispose: () => callbacks.delete(code) };
    },
  } as unknown as IParser;
  const handler = registerTerminalAgentNotificationHandlers(parser, "session-a");

  assert.deepEqual([...registrations.keys()].sort((a, b) => a - b), [9, 99, 777]);
  assert.equal(callbacks.get(9)?.("Orvlet: approval needed."), true);
  assert.equal(getPendingTerminalAgentNotifications().has("session-a"), true);
  assert.equal(getPendingTerminalAgentNotifications().has("session-b"), false);
  assert.equal(callbacks.get(9)?.("4;1;50"), false);
  assert.equal(callbacks.get(99)?.("i=one:p=close;"), false);

  acknowledgeTerminalAgentNeedsInput("session-a");
  assert.equal(getPendingTerminalAgentNotifications().has("session-a"), false);
  assert.equal(callbacks.get(777)?.("notify;Orvlet;done"), true);
  markTerminalAgentNeedsInput("session-b");
  handler.dispose();
  assert.equal(callbacks.size, 0);
  assert.equal(getPendingTerminalAgentNotifications().has("session-a"), false);
  assert.equal(getPendingTerminalAgentNotifications().has("session-b"), true);
  acknowledgeTerminalAgentNeedsInput("session-b");
});

test("pane and tab badges project the same pending session and clear on acknowledgement", async () => {
  const dom = new JSDOM("<!doctype html><body><div id=app></div></body>", { pretendToBeVisual: true });
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const testRuntime = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const oldActEnvironment = testRuntime.IS_REACT_ACT_ENVIRONMENT;
  Object.assign(testRuntime, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = dom.window.document.getElementById("app")!;
  const root = createRoot(container);
  const render = () =>
    createElement(
      "div",
      null,
      createElement(TerminalNeedsInputBadge, { sessionId: "pane-a", variant: "pane" }),
      createElement(TerminalNeedsInputBadge, { sessionId: "pane-a", variant: "tab" }),
      createElement(TerminalNeedsInputBadge, { sessionId: "pane-b", variant: "tab" }),
    );

  try {
    await act(async () => root.render(render()));
    assert.equal(container.querySelectorAll("[data-terminal-needs-input]").length, 0);

    await act(async () => {
      markTerminalAgentNeedsInput("pane-a");
    });
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="pane"]').length, 1);
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="tab"]').length, 1);
    assert.equal(container.textContent?.includes("Needs input"), true);
    assert.equal(container.querySelectorAll('[aria-label="Needs input"]').length, 2);

    await act(async () => {
      markTerminalAgentNeedsInput("pane-b");
    });
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="pane"]').length, 1);
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="tab"]').length, 2);

    await act(async () => {
      acknowledgeTerminalAgentNeedsInput("pane-a");
    });
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="pane"]').length, 0);
    assert.equal(container.querySelectorAll('[data-terminal-needs-input="tab"]').length, 1);
    await act(async () => {
      acknowledgeTerminalAgentNeedsInput("pane-b");
    });
    assert.equal(container.querySelectorAll("[data-terminal-needs-input]").length, 0);
    await act(async () => root.unmount());
  } finally {
    acknowledgeTerminalAgentNeedsInput("pane-a");
    acknowledgeTerminalAgentNeedsInput("pane-b");
    Object.assign(testRuntime, {
      window: oldWindow,
      document: oldDocument,
      IS_REACT_ACT_ENVIRONMENT: oldActEnvironment,
    });
    dom.window.close();
  }
});


// Exercise the callbacks wired to the actual production PTY exits; helper-only tests cannot
// establish that terminal exit disposes the registered producer before delegating or writing.
const terminalSourcePath = new URL("../src/terminal/TerminalSession.tsx", import.meta.url);
const terminalSource = ts.createSourceFile(
  terminalSourcePath.pathname,
  readFileSync(terminalSourcePath, "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const outputWriter = terminalSource.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "writeTerminalOutput");
assert.ok(outputWriter);
const outputWriterSource = outputWriter.getText(terminalSource);
const exitCallbacks: string[] = [];
function collectExitCallbacks(node: ts.Node): void {
  if (
    ts.isCallExpression(node) && ts.isCallExpression(node.expression) &&
    ts.isPropertyAccessExpression(node.expression.expression) &&
    node.expression.expression.name.text === "onDynamicExit" &&
    node.arguments.length === 1 && ts.isArrowFunction(node.arguments[0]!)
  ) exitCallbacks.push(node.arguments[0]!.getText(terminalSource));
  ts.forEachChild(node, collectExitCallbacks);
}
collectExitCallbacks(terminalSource);
assert.equal(exitCallbacks.length, 2, "recover both persistent and ordinary PTY exit callbacks");

for (const [index, source] of exitCallbacks.entries()) {
  for (const delegateExit of [false, true]) {
    test(`${index === 0 ? "persistent" : "ordinary"} production exit disposes notification producer before ${delegateExit ? "delegating" : "showing exit notice"}`, () => {
      const sessionId = `exit-${index}-${delegateExit}`;
      const unrelatedId = `unrelated-${index}-${delegateExit}`;
      const handlers = new Map<number, (data: string) => boolean>();
      const parser = {
        registerOscHandler(code: number, callback: (data: string) => boolean) {
          handlers.set(code, callback);
          return { dispose: () => handlers.delete(code) };
        },
      } as unknown as IParser;
      const notificationHandlers = registerTerminalAgentNotificationHandlers(parser, sessionId);
      const lateOsc = handlers.get(9)!;
      const writes: string[] = [];
      let delegated = 0;
      let flushes = 0;
      const exitHandlerRef = {
        current: delegateExit ? (id: string, code: number) => {
          assert.equal(id, sessionId);
          assert.equal(code, 17);
          assert.equal(getPendingTerminalAgentNotifications().has(id), false,
            "the optional callback observes an already-cleared notification owner");
          delegated += 1;
        } : undefined,
      };
      const compiled = ts.transpileModule(`${outputWriterSource}\nconst callback = ${source}; export default callback;`, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const exit = new Function(
        "exports", "logger", "exitHandlerRef", "sessionId", "id", "exitedMessageRef", "term", "notificationHandlers", "scrollbackBudget",
        "ptyWriteBatcher",
        `${compiled}\nreturn exports.default;`,
      )({}, { info() {} }, exitHandlerRef, sessionId, "terminal-fixture", { current: "Process exited" },
        { write(text: string) { writes.push(text); } }, notificationHandlers, { note() {} },
        // The persistent exit first flushes output still batched for the next frame.
        { flushNow() { flushes += 1; } }) as (code: number) => void;
      try {
        assert.equal(lateOsc("synthetic attention"), true);
        markTerminalAgentNeedsInput(unrelatedId);
        exit(17);
        assert.equal(handlers.size, 0, "all registered producers are disposed at actual exit");
        assert.equal(getPendingTerminalAgentNotifications().has(sessionId), false);
        assert.equal(getPendingTerminalAgentNotifications().has(unrelatedId), true);
        assert.equal(lateOsc("queued or late attention"), false);
        assert.equal(getPendingTerminalAgentNotifications().has(sessionId), false);
        assert.equal(delegated, delegateExit ? 1 : 0);
        assert.equal(writes.length, delegateExit ? 0 : 1);
        assert.equal(flushes, source.includes("ptyWriteBatcher") ? 1 : 0, "batched output is flushed once at exit");
        notificationHandlers.dispose();
      } finally {
        notificationHandlers.dispose();
        acknowledgeTerminalAgentNeedsInput(unrelatedId);
      }
    });
  }
}


const creationNoticeSections: string[] = [];
let createNoticesSource: string | undefined;
let persistentDetachSource: string | undefined;
function collectCreationLifecycle(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "writeTerminalCreateNotices") {
    createNoticesSource = node.getText(terminalSource);
  }
  if (ts.isBlock(node)) {
    const noticesIndex = node.statements.findIndex((statement) =>
      ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) &&
      ts.isIdentifier(statement.expression.expression) &&
      statement.expression.expression.text === "writeTerminalCreateNotices");
    if (noticesIndex >= 0) {
      // Execute the actual continuation after its instance-cleanup registration, including every
      // production statement before scrollback is written. Do not manufacture the exit guard.
      const registrationIndex = node.statements.slice(0, noticesIndex).findLastIndex((statement) =>
        ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) &&
        ts.isPropertyAccessExpression(statement.expression.expression) &&
        statement.expression.expression.name.text === "push");
      assert.ok(registrationIndex >= 0);
      creationNoticeSections.push(node.statements.slice(registrationIndex + 1, noticesIndex + 1)
        .map((statement) => statement.getText(terminalSource)).join("\n"));
    }
  }
  if (ts.isReturnStatement(node) && node.expression && ts.isArrowFunction(node.expression) &&
    node.expression.getText(terminalSource).includes("sidePaneTerminalSessionRegistry.detachDom(persistentKey)")) {
    persistentDetachSource = node.expression.getText(terminalSource);
  }
  ts.forEachChild(node, collectCreationLifecycle);
}
collectCreationLifecycle(terminalSource);
assert.equal(creationNoticeSections.length, 2, "recover both actual terminal creation notice continuations");
assert.ok(createNoticesSource);
assert.ok(persistentDetachSource);

function realParserFixture(sessionId: string) {
  const scope = globalThis as unknown as { self?: typeof globalThis };
  const previousSelf = scope.self;
  scope.self = globalThis;
  const { Terminal } = createRequire(import.meta.url)("@xterm/xterm") as typeof import("@xterm/xterm");
  const term = new Terminal({ allowProposedApi: true });
  const notificationHandlers = registerTerminalAgentNotificationHandlers(term.parser, sessionId);
  return {
    term, notificationHandlers,
    flush: () => new Promise<void>((resolve) => term.write("", resolve)),
    dispose() {
      notificationHandlers.dispose();
      acknowledgeTerminalAgentNeedsInput(sessionId);
      term.dispose();
      scope.self = previousSelf;
    },
  };
}

for (const [index, source] of creationNoticeSections.entries()) {
  for (const exited of [false, true]) {
    test(`${index === 0 ? "persistent" : "ordinary"} actual restored ${exited ? "exited" : "live"} creation gates historical and late OSC through real xterm`, async () => {
      const sessionId = `restored-${index}-${exited}`;
      const fixture = realParserFixture(sessionId);
      const unrelatedId = `${sessionId}-unrelated`;
      const compiled = ts.transpileModule(`${outputWriterSource}\n${createNoticesSource}\n${source}`, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const createNotices = new Function("term", "created", "notificationHandlers", "exitedWhileClosedRef", "scrollbackBudget", compiled);
      try {
        markTerminalAgentNeedsInput(unrelatedId);
        createNotices(fixture.term, {
          id: sessionId,
          restored: {
            scrollback: "historical line\r\n\x1b]9;historical synthetic attention\x07",
            ...(exited ? { exited: { code: 0 } } : {}),
          },
        }, fixture.notificationHandlers, { current: "This process exited while closed." }, { note() {} });
        await fixture.flush();
        assert.equal(getPendingTerminalAgentNotifications().has(sessionId), !exited,
          "already-exited owners have no future exit event; live owners retain their producer");
        assert.equal(getPendingTerminalAgentNotifications().has(unrelatedId), true);
        acknowledgeTerminalAgentNeedsInput(sessionId);
        fixture.term.write("\x1b]777;notify;Orvlet;late synthetic attention\x07");
        await fixture.flush();
        assert.equal(getPendingTerminalAgentNotifications().has(sessionId), !exited,
          "late parsed OSC stays inert only for an exited restored owner");
      } finally {
        fixture.dispose();
        acknowledgeTerminalAgentNeedsInput(unrelatedId);
      }
    });
  }
}

test("actual persistent view detach retains its live OSC producer and PTY owner", async () => {
  const fixture = realParserFixture("persistent-detach-live");
  let detached = 0;
  let released = 0;
  let localDisposed = 0;
  const compiled = ts.transpileModule(`const cleanup = ${persistentDetachSource}; export default cleanup;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const cleanup = new Function(
    "exports", "ptyCancelled", "themeObserver", "resizeObserver", "resizeRAF", "cancelAnimationFrame",
    "localDisposers", "logger", "entry", "sidePaneTerminalSessionRegistry", "persistentKey", "termRef", "fitAddonRef",
    "notificationHandlers", `${compiled}\nreturn exports.default;`,
  )({}, false, { disconnect() {} }, { disconnect() {} }, 0, () => {},
    [{ dispose() { localDisposed += 1; } }], { warn() {} }, { terminalId: "live-pty" },
    { detachDom() { detached += 1; }, release() { released += 1; } }, "persistent-key",
    { current: fixture.term }, { current: null }, fixture.notificationHandlers) as () => void;
  try {
    cleanup();
    assert.equal(detached, 1);
    assert.equal(released, 0);
    assert.equal(localDisposed, 1);
    fixture.term.write("\x1b]9;attention while view detached\x07");
    await fixture.flush();
    assert.equal(getPendingTerminalAgentNotifications().has("persistent-detach-live"), true);
  } finally {
    fixture.dispose();
  }
});

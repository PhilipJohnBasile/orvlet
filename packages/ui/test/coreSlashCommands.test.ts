import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { parseLocalInspectionSlashCommand } from "@orvlet/shared";

test("local parser recognizes every exact command including invalid arguments", () => {
  for (const name of ["status", "context", "diff", "mention"]) {
    assert.equal(parseLocalInspectionSlashCommand(` /${name.toUpperCase()} `)?.name, name);
    assert.match(parseLocalInspectionSlashCommand(`/${name} invalid`)?.error ?? "", /Usage:/u);
  }
  assert.equal(parseLocalInspectionSlashCommand("/diff staged")?.source, "staged");
  // /cd and /pwd belong to the task's runtime (specs/core-slash-commands.md, "Working folder").
  assert.equal(parseLocalInspectionSlashCommand("/cd src"), null);
  assert.equal(parseLocalInspectionSlashCommand("/pwd"), null);
  assert.equal(parseLocalInspectionSlashCommand("/different"), null);
  assert.equal(parseLocalInspectionSlashCommand("Explain /status"), null);
});

test("actual desktop local-command hook shares catalog precedence and current pane callback", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "CustomEvent",
    "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "requestAnimationFrame"
            ? () => 0
            : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { useCoreSlashCommands } = await import("../src/v4/useCoreSlashCommands.ts");
  let commands!: ReturnType<typeof useCoreSlashCommands>;
  const opened: string[] = [];
  const { addSuggestedTaskStartListener, requestStartSuggestedTask } =
    await import("../src/lib/suggestedTaskStart.ts");
  const requests: unknown[] = [];
  const stop = addSuggestedTaskStartListener((request) => requests.push(request));
  function Probe({ names: reserved, workspace }: { names: string[]; workspace: string }) {
    commands = useCoreSlashCommands({
      cliSlashCommandNames: new Set(reserved),
      workspacePath: "/same",
      workspaceIdentity: workspace,
      sessionId: "task-id",
      openContext: () => opened.push(`${workspace}:context`),
      openGitReview: (source) => opened.push(`${workspace}:${source}`),
    });
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(createElement(Probe, { names: [], workspace: "remote:alpha:/same" })),
    );
    assert.equal(commands.handleCommandText("/status"), "handled");
    assert.equal(commands.handleCommandText("/mention"), "mention");
    assert.deepEqual(commands.handleCommandText("/model"), { kind: "model", filter: undefined });
    assert.deepEqual(commands.handleCommandText("/model invalid"), { kind: "model", filter: "invalid" });
    const fresh = commands.handleCommandText("/new");
    assert.ok(fresh && typeof fresh === "object");
    assert.deepEqual(requests, [], "new task dispatch waits for composer draft clearing");
    for (const detail of [
      { workspacePath: "/same", prompt: "", submit: false, workspaceIdentity: 42 },
      { workspacePath: "/same", prompt: "", submit: "false" },
      { workspacePath: "  ", prompt: "", submit: false },
      { workspacePath: "/same", prompt: "", submit: true },
      { workspacePath: "/same", prompt: 42, submit: false },
    ]) {
      const event = new CustomEvent("orvlet:start-suggested-task", { detail, cancelable: true });
      window.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);
    }
    assert.deepEqual(requests, [], "malformed events cannot reach Root admission");
    fresh.run();
    assert.deepEqual(requests, [
      {
        workspacePath: "/same",
        workspaceIdentity: "remote:alpha:/same",
        prompt: "",
        submit: false,
      },
    ]);
    assert.equal(
      requestStartSuggestedTask({ workspacePath: "/same", prompt: "" }),
      false,
      "empty submitting requests remain refused",
    );
    assert.equal(commands.handleCommandText("/diff staged"), "handled");
    assert.equal(commands.handleCommandText("/mention invalid"), "blocked");
    assert.equal(commands.handleCommandText("/pwd"), null, "sent to the runtime, not handled in the window");
    assert.deepEqual(opened, ["remote:alpha:/same:context", "remote:alpha:/same:staged"]);
    assert.equal(
      commands.appCommands.find((command) => command.value === "mention")?.insertText,
      "@",
    );
    await act(async () =>
      root.render(
        createElement(Probe, {
          names: ["status", "mention", "model", "new"],
          workspace: "remote:beta:/same",
        }),
      ),
    );
    assert.equal(commands.isLocalCommand("/status"), false);
    assert.equal(commands.handleCommandText("/mention"), null);
    assert.equal(commands.handleCommandText("/model"), null);
    assert.equal(commands.handleCommandText("/new"), null);
    // `/share` (specs/publishing.md) stays local: it opens the Publish dialog of the pane that shows
    // the task. `/meetings` (specs/meetings.md) opens the meeting library.
    assert.deepEqual(
      commands.appCommands.map((command) => command.value),
      ["diff", "share", "copy", "meetings", "meeting-notes"],
    );
    assert.equal(commands.isLocalCommand("/share"), true);
    assert.equal(commands.handleCommandText("/diff"), "handled");
    assert.equal(opened.at(-1), "remote:beta:/same:unstaged");
  } finally {
    stop();
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
  }
});

test("/align-transcript is a local command only where the pane can run it", async () => {
  // specs/local-transcript-alignment.md, "Desktop entry point".
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "CustomEvent",
    "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "requestAnimationFrame"
            ? () => 0
            : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { useCoreSlashCommands } = await import("../src/v4/useCoreSlashCommands.ts");
  let commands!: ReturnType<typeof useCoreSlashCommands>;
  let runs = 0;
  function Probe({ available, reserved }: { available: boolean; reserved: string[] }) {
    commands = useCoreSlashCommands({
      cliSlashCommandNames: new Set(reserved),
      workspacePath: "/project",
      sessionId: null,
      openContext: () => {},
      ...(available ? { alignTranscript: () => (runs += 1) } : {}),
    });
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(Probe, { available: true, reserved: [] })));
    assert.equal(commands.isLocalCommand("/align-transcript"), true);
    assert.equal(commands.handleCommandText(" /Align-Transcript "), "handled");
    assert.equal(runs, 1, "the pane's callback runs; nothing is sent to the task");
    // Arguments take the shared usage refusal (its toast is covered by the first test's `/model invalid`).
    assert.equal(commands.isLocalCommand("/align-transcript now"), true);
    const entry = commands.appCommands.find((command) => command.value === "align-transcript");
    assert.ok(entry, "offered in the slash menu");
    entry.run();
    assert.equal(runs, 2);

    await act(async () => root.render(createElement(Probe, { available: false, reserved: [] })));
    assert.equal(commands.isLocalCommand("/align-transcript"), false, "not offered without Main's flow");
    assert.equal(commands.handleCommandText("/align-transcript"), null);
    assert.equal(commands.appCommands.some((command) => command.value === "align-transcript"), false);

    await act(async () => root.render(createElement(Probe, { available: true, reserved: ["align-transcript"] })));
    assert.equal(commands.handleCommandText("/align-transcript"), null, "a runtime command of that name wins");
    assert.equal(runs, 2);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
  }
});

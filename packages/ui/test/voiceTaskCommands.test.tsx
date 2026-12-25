// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceTaskCommands.test.tsx
// Coordinating other tasks by voice (ledger row 1891; specs/voice-conversation.md, "Coordinate other
// tasks"): what the user says becomes start / status / steer, the named task is found (and a vague name
// asked about), voice mode acts on it instead of sending the sentence to the open task, and the
// start and steer workers send the same commands the composer sends, to the right task.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  describeRunningTasksForSpeech,
  describeTaskStatusForSpeech,
  parseVoiceTaskCommand,
  resolveVoiceTaskTarget,
} from "../src/lib/voiceTaskCommands.ts";
import { INITIAL_VOICE_CONVERSATION_STATE, decideUtterance } from "../src/lib/voiceConversationState.ts";
import { decideVoiceSteer, runVoiceTaskCommand } from "../src/v4/voice/useVoiceTaskCommands.tsx";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "Node",
  "Element",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "FocusEvent",
  "CustomEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
  "ResizeObserver",
  "customElements",
  "SVGElement",
  "DocumentFragment",
  "ShadowRoot",
  "CSSStyleSheet",
  "localStorage",
  "sessionStorage",
  "matchMedia",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

type Render = (element: unknown) => Promise<void>;

async function withDom(run: (dom: JSDOM, render: Render, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Record<string, unknown>;
  if (!win.matchMedia) {
    win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  }
  if (!win.ResizeObserver) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  // jsdom has no layout: report every element as rendered so the ⇧⌘Y visibility check passes.
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return dom.window.document.body;
    },
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    const value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : typeof win[name] === "function" && /^[a-z]/u.test(name)
          ? (win[name] as (...args: unknown[]) => unknown).bind(dom.window)
          : win[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
        await settle();
      },
      container,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

/** Lets rAF focus effects run (jsdom's visual mode ticks every ~16 ms). */
async function settle(ms = 50) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const utterance = (text: string) => ({ text, startedAt: 1_000, endedAt: 2_000 });

test("row 1891: starting a task, checking a task and steering a task are understood", () => {
  assert.deepEqual(parseVoiceTaskCommand("Start a new task to fix the login bug."), { kind: "start", prompt: "fix the login bug" });
  assert.deepEqual(parseVoiceTaskCommand("create a task for writing the release notes"), { kind: "start", prompt: "writing the release notes" });
  assert.deepEqual(parseVoiceTaskCommand("new task: update the README"), { kind: "start", prompt: "update the README" });
  assert.deepEqual(parseVoiceTaskCommand("What's the status of the build task?"), { kind: "status", target: "build" });
  assert.deepEqual(parseVoiceTaskCommand("how is the migration task going"), { kind: "status", target: "migration" });
  assert.deepEqual(parseVoiceTaskCommand("check on the deploy task"), { kind: "status", target: "deploy" });
  assert.deepEqual(parseVoiceTaskCommand("which tasks are running"), { kind: "status", target: null });
  assert.deepEqual(parseVoiceTaskCommand("Tell the build task to also run the linter."), { kind: "steer", target: "build", message: "also run the linter" });
  assert.deepEqual(parseVoiceTaskCommand("ask the docs task to focus on the API section"), { kind: "steer", target: "docs", message: "focus on the API section" });
  assert.deepEqual(parseVoiceTaskCommand("steer the refactor task toward smaller commits"), { kind: "steer", target: "refactor", message: "smaller commits" });
});

test("row 1891: ordinary sentences are not task commands", () => {
  for (const text of [
    "tell me about the build",
    "tell the user to wait",
    "what's the status of the build",
    "start the dev server",
    "this task is too slow",
    "how is it going",
    "",
  ]) {
    assert.equal(parseVoiceTaskCommand(text), null, text);
  }
});

test("row 1891: a spoken name finds the one task it names, asks when it is vague and never guesses", () => {
  const tasks = [
    { taskId: "a", title: "Fix login bug" },
    { taskId: "b", title: "Build release notes" },
    { taskId: "c", title: "Build docs site" },
  ];
  assert.deepEqual(resolveVoiceTaskTarget("login", tasks, "x"), { kind: "match", task: tasks[0] });
  assert.deepEqual(resolveVoiceTaskTarget("release notes", tasks, "x"), { kind: "match", task: tasks[1] });
  assert.deepEqual(resolveVoiceTaskTarget("fix login bug", tasks, "x"), { kind: "match", task: tasks[0] });
  const vague = resolveVoiceTaskTarget("build", tasks, "x");
  assert.equal(vague.kind, "ambiguous");
  assert.deepEqual(vague.kind === "ambiguous" ? vague.options.map((o) => o.taskId) : [], ["b", "c"]);
  assert.deepEqual(resolveVoiceTaskTarget("payments", tasks, "x"), { kind: "none" });
  assert.deepEqual(resolveVoiceTaskTarget("this", tasks, "b"), { kind: "match", task: tasks[1] });
  assert.deepEqual(resolveVoiceTaskTarget("this", tasks, "missing"), { kind: "none" });
  // An exact title beats longer titles that contain its words.
  const exact = [{ taskId: "x", title: "Build" }, { taskId: "y", title: "Build docs site" }];
  assert.deepEqual(resolveVoiceTaskTarget("build", exact, null), { kind: "match", task: exact[0] });
});

test("row 1891: status is spoken in one sentence per task", () => {
  assert.equal(describeTaskStatusForSpeech({ title: "Build", status: "running", currentTool: "Bash", currentStep: "running tests" }), "Build is working on running tests.");
  assert.equal(describeTaskStatusForSpeech({ title: "Docs", status: "approval" }), "Docs is waiting for your approval.");
  assert.equal(describeTaskStatusForSpeech({ title: "Fix", status: "done", lastReply: "All tests pass." }), "Fix is done. All tests pass.");
  assert.equal(describeTaskStatusForSpeech({ title: " ", status: "failed" }), "Untitled task stopped with an error.");
  assert.equal(describeRunningTasksForSpeech([{ title: "A", status: "done" }]), "No tasks are running.");
  assert.equal(
    describeRunningTasksForSpeech([
      { title: "A", status: "running" },
      { title: "B", status: "approval" },
      { title: "C", status: "running" },
      { title: "D", status: "running" },
    ]),
    "4 tasks are running: A, B, C and 1 more.",
  );
});

test("row 1891: voice mode acts on a task command instead of sending the sentence to the open task", () => {
  const listening = { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "listening" as const };
  const decision = decideUtterance(listening, utterance("start a new task to fix the login bug"), { pendingRequest: false, voiceMayAnswer: false, taskCommands: true });
  assert.deepEqual(decision, { kind: "taskCommand", command: { kind: "start", prompt: "fix the login bug" } });
  // Without a runner the sentence is an ordinary message; an ordinary sentence is always sent.
  assert.equal(decideUtterance(listening, utterance("start a new task to fix the login bug"), { pendingRequest: false, voiceMayAnswer: false, taskCommands: false }).kind, "send");
  assert.equal(decideUtterance(listening, utterance("what does this function do"), { pendingRequest: false, voiceMayAnswer: false, taskCommands: true }).kind, "send");
  // While an approval is pending only approve/deny are taken: a task command is not.
  assert.equal(decideUtterance(listening, utterance("start a new task to fix the login bug"), { pendingRequest: true, voiceMayAnswer: true, taskCommands: true }).kind, "answerOnScreen");
});

const entry = (taskId: string, title: string, status: "running" | "done" | "approval", overrides: Record<string, unknown> = {}) =>
  ({ key: taskId, projectKey: "p", taskId, workspacePath: "/work/app", title, status, since: 1, lastActivityAt: 1, subagents: [], subagentsRunning: 0, subagentsEnded: 0, workflowRuns: [], ...overrides }) as never;

test("row 1891: the command runner starts in this project, reports a task's status and steers the named task", async () => {
  const entries = [entry("t1", "Build the app", "running", { currentTool: "Bash" }), entry("t2", "Fix login bug", "done", { lastReply: "Fixed." })];
  const projects = [{ workspacePath: "/work/app", label: "app" }, { workspacePath: "/work/other", label: "other" }] as never;
  const calls: string[] = [];
  const context = {
    entries,
    projects,
    target: { taskId: "t1", workspacePath: "/work/app" },
    startTask: async (project: { workspacePath: string }, prompt: string) => {
      calls.push(`start:${project.workspacePath}:${prompt}`);
      return { ok: true, spoken: "Started a new task.", taskId: "t9" };
    },
    steerTask: async (target: { taskId: string }, message: string) => {
      calls.push(`steer:${target.taskId}:${message}`);
      return { ok: true, spoken: "Told Fix login bug.", taskId: target.taskId };
    },
  };
  assert.deepEqual(await runVoiceTaskCommand({ kind: "start", prompt: "update the docs" }, context as never), { ok: true, spoken: "Started a new task.", taskId: "t9" });
  assert.equal((await runVoiceTaskCommand({ kind: "status", target: "login" }, context as never)).spoken, "Fix login bug is done. Fixed.");
  assert.equal((await runVoiceTaskCommand({ kind: "status", target: null }, context as never)).spoken, "1 task is running: Build the app.");
  assert.equal((await runVoiceTaskCommand({ kind: "steer", target: "login", message: "also add tests" }, context as never)).spoken, "Told Fix login bug.");
  assert.deepEqual(calls, ["start:/work/app:update the docs", "steer:t2:also add tests"]);
  const missing = await runVoiceTaskCommand({ kind: "steer", target: "payments", message: "x" }, context as never);
  assert.deepEqual([missing.ok, missing.spoken], [false, "I couldn't find a task called payments."]);
  assert.deepEqual(calls.length, 2, "nothing is sent to a task that was not found");
  const noProject = await runVoiceTaskCommand({ kind: "start", prompt: "x" }, { ...context, target: { taskId: null, workspacePath: "/unknown" } } as never);
  assert.equal(noProject.ok, false);
  const more = [...entries, entry("t3", "Fix login page", "running")];
  const ambiguous = await runVoiceTaskCommand({ kind: "steer", target: "login", message: "x" }, { ...context, entries: more } as never);
  assert.match(ambiguous.spoken, /^Which task do you mean: Fix login bug or Fix login page\?$/u);
  assert.equal(calls.length, 2);
});

function fakeSnapshot(overrides: { canStop?: boolean; pending?: number; sessionId?: string }) {
  return { sessionId: overrides.sessionId ?? "t2", control: { canStop: overrides.canStop ?? false, phase: overrides.canStop ? "running" : "completedSuccess" }, pendingInteractions: Array.from({ length: overrides.pending ?? 0 }, (_, i) => ({ interactionId: `i${i}` })), config: { mode: "edit" } } as never;
}

test("row 1891: a steer guides a running task, starts a turn in a settled one and waits out an approval", () => {
  assert.deepEqual(decideVoiceSteer(fakeSnapshot({ canStop: true })), { kind: "send", delivery: "guide" });
  assert.deepEqual(decideVoiceSteer(fakeSnapshot({})), { kind: "send", delivery: "default" });
  const refused = decideVoiceSteer(fakeSnapshot({ pending: 1 }));
  assert.equal(refused.kind, "refused");
});

test("row 1891: the start and steer workers send the composer's commands to the right task", { timeout: 60_000 }, async () => {
  const { StartWorker, SteerWorker } = await import("../src/v4/voice/useVoiceTaskCommands.tsx");
  const { V4ConversationContext } = await import("../src/v4/V4ConversationContext.tsx");
  await withDom(async (_dom, render) => {
    const sent: Array<{ type: string; sessionId: string | null; payload: Record<string, unknown> }> = [];
    const listeners = new Set<() => void>();
    const lease = {
      store: { getState: () => ({ snapshot: fakeSnapshot({ canStop: true, sessionId: "t2" }) }), subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)) },
      release: () => undefined,
    };
    const context = {
      layer: { acquire: () => lease },
      sendCommand: async (envelope: { type: string; sessionId: string | null; payload: Record<string, unknown> }) => {
        sent.push(envelope);
        return envelope.type === "createSession" ? { status: "accepted", result: { type: "createSession", sessionId: "new-task" } } : { status: "accepted" };
      },
    };
    const results: unknown[] = [];
    const wrap = (child: unknown) => createElement(V4ConversationContext.Provider, { value: context as never }, child as never);
    await render(
      wrap(
        createElement(StartWorker, {
          request: { id: 1, work: { kind: "start", project: { workspacePath: "/work/app", label: "app" }, prompt: "fix the login bug" }, settle: (r: unknown) => results.push(r) } as never,
          project: { workspacePath: "/work/app", label: "app" } as never,
        }),
      ),
    );
    await render(
      wrap(
        createElement(SteerWorker, {
          request: { id: 2, work: { kind: "steer", entry: entry("t2", "Fix login bug", "running"), message: "also add tests" }, settle: (r: unknown) => results.push(r) } as never,
          entry: entry("t2", "Fix login bug", "running"),
        }),
      ),
    );
    const create = sent.find((c) => c.type === "createSession")!;
    assert.equal(create.sessionId, null);
    assert.equal(create.payload.workspaceId, "/work/app");
    assert.deepEqual(create.payload.firstInput, { text: "fix the login bug", mode: "build", planEnabled: false }, "a task started by voice asks before changes");
    const steer = sent.find((c) => c.type === "sendText")!;
    assert.equal(steer.sessionId, "t2");
    assert.deepEqual(steer.payload, { text: "also add tests", requestedDelivery: "guide" }, "the task keeps its own mode; a running task is guided");
    assert.deepEqual(results, [{ ok: true, spoken: "Started a new task.", taskId: "new-task" }, { ok: true, spoken: "Told Fix login bug.", taskId: "t2" }]);
  });
});

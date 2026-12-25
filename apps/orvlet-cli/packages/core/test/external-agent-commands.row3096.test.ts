// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/external-agent-commands.row3096.test.ts
// Row 3096: the real runtime owns the external-agent command projection. The test uses the real
// switchExternalAgent method and event store with a controllable fake port; no model is invoked.
import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type ExternalAgentBindingData,
  type ExternalAgentCommandInfo,
  type ExternalAgentPort,
  type ExternalAgentSessionOptions,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import { publishExternalAgentBinding } from "../src/runtime/methods/external-agent-turn.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

interface FakePort {
  port: ExternalAgentPort;
  emit(commands: ExternalAgentCommandInfo[]): void;
  listener(): ((options: ExternalAgentSessionOptions) => void) | undefined;
  closed(): boolean;
}

function fakePort(
  agentId: string,
  title: string,
  initial: ExternalAgentCommandInfo[] = [],
  bindingExtras: Partial<Pick<ExternalAgentBindingData, "acpSessionId" | "cwd" | "worktree" | "useWorktree">> = {},
): FakePort {
  let commands = [...initial];
  let listener: ((options: ExternalAgentSessionOptions) => void) | undefined;
  let closed = false;
  const options = (): ExternalAgentSessionOptions => ({ options: [], commands: [...commands] });
  const port = {
    agentId,
    title,
    binding: () => ({ version: 1 as const, agentId, title, useWorktree: false, ...bindingExtras }),
    capabilities: () => ({
      approvals: "relayed",
      advertisedOptions: true,
      fork: false,
      image: false,
      interrupt: true,
      loadSession: true,
      modelSwitch: false,
      planMode: false,
      questions: false,
      resume: true,
    }),
    sessionOptions: options,
    subscribeSessionOptions: (next: (snapshot: ExternalAgentSessionOptions) => void) => {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
    close: async () => {
      closed = true;
    },
  } as unknown as ExternalAgentPort;
  return {
    port,
    emit(next) {
      commands = [...next];
      listener?.(options());
    },
    listener: () => listener,
    closed: () => closed,
  };
}

function runtimeFor(): { runtime: AgentRuntimeInternal; events: SessionEvent[] } {
  const events: SessionEvent[] = [];
  const runtime = new AgentRuntime(
    "sess-row3096" as SessionId,
    { mcp: { enabled: false }, promptProfile: "full", workingDirectory: "/synthetic/row3096" } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => {
        throw new Error("No model inference is authorized in this source test.");
      },
    },
  ) as unknown as AgentRuntimeInternal;
  runtime.subscribeEvents({ onSessionEvent: (event) => events.push(event) });
  return { runtime, events };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("commands: binding projection follows one runtime owner and ignores stale callbacks", async () => {
  const { runtime, events } = runtimeFor();
  try {
    const alpha = fakePort("row3096-agent", "Row3096 alpha", [
      { name: "alpha-initial", description: "Initial command" },
      { name: "$alpha-skill", description: "Initial skill" },
    ]);
    await runtime.switchExternalAgent(alpha.port);
    assert.deepEqual(
      events.find((event) => event.type === SessionEventType.ExternalAgentChanged)?.payload,
      {
        externalAgent: {
          id: "row3096-agent",
          title: "Row3096 alpha",
          bindingGeneration: 1,
          options: [],
          selectedOptions: {},
          commands: [
            { name: "alpha-initial", description: "Initial command" },
            { name: "$alpha-skill", description: "Initial skill" },
          ],
        },
      },
    );

    alpha.emit([{ name: "alpha-live", description: "Live command" }]);
    await waitFor(
      () => events.some((event) => event.type === SessionEventType.ExternalAgentCommandsChanged),
      "the live command event",
    );
    const live = events.find((event) => event.type === SessionEventType.ExternalAgentCommandsChanged)!;
    assert.deepEqual(live.payload, {
      agentId: "row3096-agent",
      title: "Row3096 alpha",
      bindingGeneration: 1,
      commands: [{ name: "alpha-live", description: "Live command" }],
      options: [],
      selectedOptions: {},
    });

    // Same agent id but a different session identity: a replaced binding. The old listener is
    // captured before the switch to model a callback that was already queued; its generation must
    // not repopulate. (An equivalent menu re-selection is a no-op and is covered below.)
    const staleListener = alpha.listener();
    assert.ok(staleListener);
    const replacement = fakePort("row3096-agent", "Row3096 alpha", [], {
      acpSessionId: "replacement-session",
    });
    await runtime.switchExternalAgent(replacement.port);
    assert.equal(alpha.closed(), true, "the replaced port is closed, not the incoming one");
    assert.equal(runtime.getExternalAgent(), replacement.port);
    const changed = events
      .filter((event) => event.type === SessionEventType.ExternalAgentChanged)
      .at(-1)!;
    assert.equal(
      (changed.payload as { externalAgent: { bindingGeneration: number } }).externalAgent
        .bindingGeneration,
      2,
    );
    assert.deepEqual(
      (changed.payload as { externalAgent: { commands: ExternalAgentCommandInfo[] } }).externalAgent
        .commands,
      [],
      "a same-id replacement clears the previous session's list",
    );

    const beforeStale = events.length;
    staleListener!({ options: [], commands: [{ name: "stale", description: "Stale command" }] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(events.length, beforeStale, "a stale callback appends nothing");

    replacement.emit([{ name: "alpha-revised", description: "Revised command" }]);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === SessionEventType.ExternalAgentCommandsChanged &&
            (event.payload as { bindingGeneration: number }).bindingGeneration === 2,
        ),
      "the replacement binding's live event",
    );
    const revised = events
      .filter((event) => event.type === SessionEventType.ExternalAgentCommandsChanged)
      .at(-1)!;
    assert.deepEqual(
      (revised.payload as { commands: ExternalAgentCommandInfo[] }).commands.map(
        (command) => command.name,
      ),
      ["alpha-revised"],
    );

    // Choosing the current agent again is not a replacement: the existing process and session stay.
    const reselection = fakePort("row3096-agent", "Row3096 alpha");
    const beforeReselection = events.length;
    await runtime.switchExternalAgent(reselection.port);
    assert.equal(reselection.closed(), true);
    assert.equal(runtime.getExternalAgent(), replacement.port);
    assert.equal(events.length, beforeReselection);

    await runtime.switchExternalAgent(undefined);
    const cleared = events
      .filter((event) => event.type === SessionEventType.ExternalAgentChanged)
      .at(-1)!;
    assert.equal((cleared.payload as { externalAgent: unknown }).externalAgent, null);
    assert.equal(runtime.externalAgentBindingGeneration, 3);
    assert.deepEqual(runtime.externalAgentCommandsSnapshot, []);
  } finally {
    runtime.beginShutdown();
  }
});


test("reconnect ready catalog follows delayed setup and live publications", async () => {
  const { runtime, events } = runtimeFor();
  const alpha = fakePort("row3096-agent", "Row3096 alpha", [{ name: "initial", description: "Initial" }]);
  const append = runtime.appendEvent.bind(runtime);
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const began = new Promise<void>((resolve) => { entered = resolve; });
  try {
    await runtime.switchExternalAgent(alpha.port);
    runtime.appendEvent = async (event, trace) => {
      if (event.type === SessionEventType.ExternalAgentCommandsChanged &&
          (event.payload as { commands: ExternalAgentCommandInfo[] }).commands[0]?.name === "before-reconnect") {
        entered();
        await held;
      }
      return append(event, trace);
    };
    alpha.emit([{ name: "before-reconnect", description: "Before reconnect" }]);
    await began;
    // ACP setup notifies before its public session accessor becomes available.
    const sessionOptions = alpha.port.sessionOptions;
    alpha.port.sessionOptions = () => undefined;
    alpha.emit([{ name: "ready", description: "Current session catalog" }]);
    alpha.port.sessionOptions = sessionOptions;
    const ready = publishExternalAgentBinding(runtime, alpha.port, runtime.rootTraceContext);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await ready;
    await runtime.externalAgentCommandsPublish;
    const relevant = events.filter((event) => event.type === SessionEventType.ExternalAgentChanged ||
      event.type === SessionEventType.ExternalAgentCommandsChanged);
    const payload = relevant.at(-1)!.payload as { commands?: ExternalAgentCommandInfo[]; externalAgent?: { commands: ExternalAgentCommandInfo[] } };
    assert.deepEqual((payload.externalAgent?.commands ?? payload.commands)?.map((command) => command.name), ["ready"],
      "the delayed setup clear cannot overwrite the newer ready snapshot");
  } finally {
    release();
    runtime.appendEvent = append;
    runtime.beginShutdown();
  }
});

test("failed binding publication still closes the detached previous port", async () => {
  const { runtime } = runtimeFor();
  const alpha = fakePort("row3096-alpha", "Alpha");
  const beta = fakePort("row3096-beta", "Beta");
  const append = runtime.appendEvent.bind(runtime);
  try {
    await runtime.switchExternalAgent(alpha.port);
    runtime.appendEvent = async (event, trace) => {
      if (event.type === SessionEventType.ExternalAgentChanged) throw new Error("ROW3096 binding storage failure");
      return append(event, trace);
    };
    await assert.rejects(runtime.switchExternalAgent(beta.port), /ROW3096 binding storage failure/);
    assert.equal(alpha.closed(), true, "previous port has no remaining runtime owner and must be closed");
  } finally {
    runtime.appendEvent = append;
    runtime.beginShutdown();
  }
});


test("explicit new worktree or working directory replaces a same-id binding", async (t) => {
  const originalWorktree = { path: "/synthetic/worktree-a", branch: "topic-a", baseCommit: "base-a" };
  const cases = [
    { name: "worktree path", before: { useWorktree: true, worktree: originalWorktree },
      after: { useWorktree: true, worktree: { ...originalWorktree, path: "/synthetic/worktree-b" } } },
    { name: "worktree branch", before: { useWorktree: true, worktree: originalWorktree },
      after: { useWorktree: true, worktree: { ...originalWorktree, branch: "topic-b" } } },
    { name: "worktree base", before: { useWorktree: true, worktree: originalWorktree },
      after: { useWorktree: true, worktree: { ...originalWorktree, baseCommit: "base-b" } } },
    { name: "working directory", before: { cwd: "/synthetic/directory-a" },
      after: { cwd: "/synthetic/directory-b" } },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const { runtime, events } = runtimeFor();
    const previous = fakePort("row3096-agent", "Same agent", [{ name: "previous", description: "Old catalog" }], item.before);
    const replacement = fakePort("row3096-agent", "Same agent", [], item.after);
    try {
      await runtime.switchExternalAgent(previous.port);
      const stale = previous.listener();
      await runtime.switchExternalAgent(replacement.port);
      assert.equal(runtime.getExternalAgent(), replacement.port, "explicit identity installs the incoming port");
      assert.equal(runtime.externalAgentBindingGeneration, 2);
      assert.equal(previous.closed(), true);
      assert.equal(replacement.closed(), false);
      const latest = events.filter((event) => event.type === SessionEventType.ExternalAgentChanged).at(-1)!;
      assert.deepEqual((latest.payload as { externalAgent: { commands: ExternalAgentCommandInfo[] } }).externalAgent.commands, []);
      const count = events.length;
      stale?.({ options: [], commands: [{ name: "stale", description: "Old callback" }] });
      await runtime.externalAgentCommandsPublish;
      assert.equal(events.length, count, "replaced worktree callback cannot refill the catalog");
    } finally {
      runtime.beginShutdown();
    }
  });
});

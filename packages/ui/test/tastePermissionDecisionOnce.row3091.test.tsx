// Real controller, permission panel, verification and settings hooks; only external ports are fakes.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, AppSettingsPatch, IPlatformService } from "@orvlet/shared";
import type { CommandAck, CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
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


function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function snapshot(requestId = "permission-1", digest = "digest-1"): ConversationSnapshot {
  return {
    sessionId: "task-taste", meta: { title: "Taste test" }, config: {}, rows: { window: [] },
    pendingInteractions: [{ interactionId: requestId, payload: {
      kind: "permission", toolName: "Write", toolCallId: requestId,
      summary: "high risk tools require confirmation", actionDigest: digest,
      detail: { file_path: "/tmp/taste.ts", content: 'const tasteName = "hello";\nconst otherName = "world";\nconst thirdName = "again";\n' },
      options: [{ optionId: "once", kind: "allowOnce", label: "Allow" },
        { optionId: "deny", kind: "rejectOnce", label: "Reject" }],
    } }],
  } as unknown as ConversationSnapshot;
}

async function fixture(run: (f: {
  dom: JSDOM; container: HTMLElement; commands: CommandEnvelope[]; writes: AppSettingsPatch[];
  render: (props?: Record<string, unknown>) => Promise<void>;
  activate: (kind?: string, times?: number) => Promise<void>;
  ack: (status?: CommandAck["status"], index?: number, reasonCode?: string) => Promise<void>;
  failWrite: () => void;
  failCommand: () => Promise<void>;
  settings: AppSettings;
  verification: ReturnType<typeof deferred<{ approved: boolean }>>;
}) => Promise<void>, verify = false) {
  await withDom(async (dom, renderTree, container) => {
    const { V4InteractionDialogs } = await import("../src/v4/V4InteractionDialogs.tsx");
    const { V4ConversationContext } = await import("../src/v4/V4ConversationContext.tsx");
    const { ServiceProvider } = await import("../src/hooks/useServices.tsx");
    const { PlatformProvider } = await import("../src/hooks/usePlatform.tsx");
    const { TabStoreProvider } = await import("../src/store/TabStoreProvider.tsx");
    const commands: CommandEnvelope[] = [], writes: AppSettingsPatch[] = [];
    const results: ReturnType<typeof deferred<CommandAck>>[] = [];
    const verification = deferred<{ approved: boolean }>();
    const settings = { requireUserVerificationForHighRiskApprovals: verify } as AppSettings;
    let rejectWrite = false;
    const services = { settingService: {
      get: async () => structuredClone(settings),
      update: async (patch: AppSettingsPatch) => { writes.push(patch); if (rejectWrite) throw new Error("test recording failure"); Object.assign(settings, patch); },
    }, fileService: { readTextFile: async () => ({ content: "", truncated: true }) }, orvletAgentService: { previewApprovalScope: async () => ({ editable: true, valid: true, matchesCurrent: true, recentMatches: [], presets: [] }) }, broadcastService: {} } as unknown as IServiceAccessor;
    const platform = { showTaskNotification: async () => undefined, confirmHighRiskApproval: () => verification.promise } as unknown as IPlatformService;
    let context = { sendCommand: (command: CommandEnvelope) => {
      commands.push(command); const result = deferred<CommandAck>(); results.push(result); return result.promise;
    } };
    let props: Record<string, unknown> = { sessionId: "task-taste", workspacePath: "/tmp/project", snapshot: snapshot() };
    const render = async (next: Record<string, unknown> = {}) => {
      props = { ...props, ...next };
      if (next.replaceTransport) { const previous = context.sendCommand; context = { sendCommand: (command) => previous(command) }; }
      await renderTree(createElement(TabStoreProvider, null,
        createElement(ServiceProvider, { services }, createElement(PlatformProvider, { platform },
          createElement(V4ConversationContext.Provider, { value: context as never },
            props.unmounted ? null : createElement(V4InteractionDialogs, props as never))))));
    };
    const activate = async (kind = "rejectOnce", times = 1) => {
      const option = container.querySelector<HTMLButtonElement>(`[data-permission-option-kind='${kind}']`);
      assert.ok(option); await act(async () => option.focus());
      await act(async () => { for (let n = 0; n < times; n++) option.click(); });
      await settle();
    };
    const ack = async (status: CommandAck["status"] = "accepted", i = results.length - 1, reasonCode?: string) => {
      await act(async () => results[i]!.resolve({ commandId: commands[i]!.commandId, status, reasonCode, revisionAtDecision: 1 }));
      await settle();
    };
    await render();
    await run({ dom, container, commands, writes, render, activate, ack, settings, verification,
      failWrite: () => { rejectWrite = true; },
      failCommand: async () => { await act(async () => results.at(-1)!.reject(new Error("test transport failure"))); await settle(); },
    });
  });
}

test("two rapid rejection activations learn only once after newly accepted acknowledgement", async () => {
  await fixture(async (f) => {
    await f.activate("rejectOnce", 2);
    assert.equal(f.commands.length, 1, "one response command is admitted");
    assert.equal(f.writes.length, 0, "learning waits for accepted acknowledgement");
    await f.ack();
    assert.equal(f.writes.length, 1);
    assert.equal(f.settings.tasteProfile?.signals, 1);
    assert.equal(f.settings.tasteProfile?.counters?.["js:quotes"]?.double?.against, 1);
    await f.activate("rejectOnce", 2);
    assert.equal(f.commands.length, 1, "accepted flight remains until pending removal");
    assert.equal(f.writes.length, 1);
    await f.render({ snapshot: snapshot("permission-2") });
    await f.activate(); await f.ack();
    assert.equal(f.commands.length, 2); assert.equal(f.writes.length, 2);
    assert.equal(f.settings.tasteProfile?.signals, 2);
  });
});

for (const status of ["rejected", "failed", "stale", "duplicate", "noop"] as const) {
  test(`${status} acknowledgement never learns; retry only follows failure`, async () => {
    await fixture(async (f) => {
      await f.activate(); await f.ack(status);
      assert.equal(f.writes.length, 0);
      await f.activate();
      const terminal = status === "duplicate" || status === "noop";
      assert.equal(f.commands.length, terminal ? 1 : 2);
      if (!terminal) { await f.ack(); assert.equal(f.writes.length, 1); }
    });
  });
}

test("accepted command preserves option and action digest, with counts only", async () => {
  await fixture(async (f) => {
    await f.activate("allowOnce"); await f.ack();
    assert.equal(f.commands[0]?.type, "resolveInteraction");
    assert.deepEqual(f.commands[0]?.payload, {
      interactionId: "permission-1", answer: { optionId: "once", content: { actionDigest: "digest-1" } },
    });
    assert.equal(f.settings.tasteProfile?.counters?.["js:quotes"]?.double?.for, 1);
    assert.doesNotMatch(JSON.stringify(f.writes), /tasteName|taste\.ts|hello/);
  });
});

test("paused profile suppresses accepted learning", async () => {
  await fixture(async (f) => {
    f.settings.tasteProfile = { paused: true };
    await f.activate(); await f.ack();
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.settings.tasteProfile, { paused: true });
  });
});

for (const approved of [true, false]) {
  test(`valid deferred verification ${approved ? "accepts once" : "cancels without submission"}`, async () => {
    await fixture(async (f) => {
      await f.activate("allowOnce", 2);
      assert.equal(f.commands.length, 0); assert.equal(f.writes.length, 0);
      await act(async () => f.verification.resolve({ approved })); await settle();
      assert.equal(f.commands.length, approved ? 1 : 0);
      if (approved) { await f.ack(); assert.equal(f.writes.length, 1); }
      else assert.equal(f.writes.length, 0);
    }, true);
  });
}

const replacements: Array<[string, Record<string, unknown>]> = [
  ["request", { snapshot: snapshot("permission-2") }],
  ["digest", { snapshot: snapshot("permission-1", "digest-2") }],
  ["workspace path", { workspacePath: "/tmp/other" }],
  ["workspace identity", { workspaceIdentity: "remote-project" }],
  ["session", { sessionId: "other-task" }],
  ["remote route", { remoteSessionId: "remote-session" }],
  ["transport replacement", { replaceTransport: true }],
  ["pending removal", { snapshot: null }],
  ["unmount", { unmounted: true }],
  ["tool input", { snapshot: (() => { const next = snapshot(); (next.pendingInteractions[0]!.payload as { detail: unknown }).detail = { file_path: "/tmp/changed.ts", content: "const differentName = 3;" }; return next; })() }],
];
for (const [name, props] of replacements) {
  test(`late verification cannot submit after ${name} changes`, async () => {
    await fixture(async (f) => {
      await f.activate("allowOnce");
      await f.render(props);
      await act(async () => f.verification.resolve({ approved: true })); await settle();
      assert.equal(f.commands.length, 0); assert.equal(f.writes.length, 0);
    }, true);
  });
  test(`acknowledgement after ${name} change respects captured route ownership`, async () => {
    await fixture(async (f) => {
      await f.activate(); await f.render(props); await f.ack();
      assert.equal(f.writes.length, 1);
    });
  });
}

test("returning to the original route does not revive old verification", async () => {
  await fixture(async (f) => {
    await f.activate("allowOnce");
    await f.render({ workspacePath: "/tmp/other" });
    await f.render({ workspacePath: "/tmp/project" });
    await act(async () => f.verification.resolve({ approved: true })); await settle();
    assert.equal(f.commands.length, 0); assert.equal(f.writes.length, 0);
  }, true);
});

test("pending removal before ACK still learns the admitted decision once", async () => {
  await fixture(async (f) => {
    await f.activate();
    await f.render({ snapshot: null });
    await f.ack();
    assert.equal(f.writes.length, 1);
    assert.equal(f.settings.tasteProfile?.signals, 1);
  });
});

test("an old ACK learns its decision without unlocking or clearing the newer flight", async () => {
  await fixture(async (f) => {
    await f.activate();
    await f.render({ snapshot: snapshot("permission-2") });
    await f.activate();
    await f.ack("accepted", 0);
    assert.equal(f.writes.length, 1);
    await f.activate(); assert.equal(f.commands.length, 2);
    await f.ack("accepted", 1);
    assert.equal(f.writes.length, 2);
    await f.activate(); assert.equal(f.commands.length, 2);
  });
});

test("transport failure permits explicit retry without learning the failed send", async () => {
  await fixture(async (f) => {
    await f.activate(); await f.failCommand();
    assert.equal(f.writes.length, 0);
    await f.activate(); await f.ack();
    assert.equal(f.commands.length, 2); assert.equal(f.writes.length, 1);
  });
});

test("recording failure cannot reopen or resend a settled approval", async () => {
  await fixture(async (f) => {
    f.failWrite(); await f.activate(); await f.ack();
    await f.activate(); assert.equal(f.commands.length, 1); assert.equal(f.writes.length, 1);
  });
});

test("repeated keyboard activation cannot resend an awaiting or accepted permission", async () => {
  await fixture(async (f) => {
    await settle(900);
    const option = f.container.querySelector<HTMLElement>("[data-permission-option-kind='rejectOnce']")!;
    await act(async () => option.focus()); await settle(900);
    const press = async () => act(async () => {
      for (let i = 0; i < 2; i++) {
        option.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, repeat: i > 0 }));
      }
      option.dispatchEvent(new f.dom.window.KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
    });
    await press(); await settle();
    assert.equal(f.commands.length, 1); assert.equal(f.writes.length, 0);
    await f.ack(); await settle(200); await press();
    assert.equal(f.commands.length, 1); assert.equal(f.writes.length, 1);
  });
});

test("a transient missing snapshot does not reopen a retained accepted flight", async () => {
  await fixture(async (f) => {
    await f.activate(); await f.ack();
    await f.render({ snapshot: null });
    await f.render({ snapshot: snapshot() });
    await f.activate();
    assert.equal(f.commands.length, 1); assert.equal(f.writes.length, 1);
  });
});

test("same-ID changed request is answerable while an old attempt settles", async () => {
  await fixture(async (f) => {
    await f.activate();
    await f.render({ snapshot: snapshot("permission-1", "digest-2") });
    await f.activate(); assert.equal(f.commands.length, 2);
    await f.ack("rejected", 0);
    await f.activate(); assert.equal(f.commands.length, 2);
    await f.ack("accepted", 1); assert.equal(f.writes.length, 1);
  });
});

test("free-text feedback preserves its existing no-learning capture path", async () => {
  await fixture(async (f) => {
    const next = snapshot(); (next.pendingInteractions[0]!.payload as { freeText: boolean }).freeText = true;
    await f.render({ snapshot: next });
    const textarea = f.container.querySelector<HTMLTextAreaElement>("[data-permission-feedback-option]")!;
    assert.ok(textarea);
    await act(async () => {
      textarea.focus();
      Object.getOwnPropertyDescriptor(f.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Please reconsider the behavior");
      textarea.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    });
    await settle(900);
    await act(async () => textarea.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    assert.equal(f.commands.length, 1);
    await f.ack(); assert.equal(f.writes.length, 0);
    assert.equal((f.commands[0]!.payload as { answer: { freeText: string } }).answer.freeText, "Please reconsider the behavior");
  });
});

test("Full access pending noop releases the attempt for explicit retry without learning", async () => {
  await fixture(async (f) => {
    await f.activate(); await f.ack("noop", 0, "proto.interactionPending");
    assert.equal(f.writes.length, 0);
    await f.activate(); assert.equal(f.commands.length, 2);
    await f.ack(); assert.equal(f.writes.length, 1);
  });
});

test("lost acknowledgement followed by already-resolved noop does not learn the retry", async () => {
  await fixture(async (f) => {
    await f.activate(); await f.failCommand(); await f.activate("allowOnce");
    await f.ack("noop", 1, "proto.alreadyResolved");
    assert.equal(f.commands.length, 2); assert.equal(f.writes.length, 0);
  });
});

test("edited scope preserves its exact content and existing no-learning capture path", async () => {
  await fixture(async (f) => {
    const next = snapshot();
    const payload = next.pendingInteractions[0]!.payload as { options: unknown[] };
    payload.options.push({ optionId: "project", kind: "allowAlways", label: "Always allow in this project", response: {
      decision: "allow", permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Write", ruleContent: "/tmp/*" }] }],
    } });
    await f.render({ snapshot: next });
    const edit = [...f.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Edit rule"));
    assert.ok(edit); await act(async () => edit.click()); await settle(250);
    const save = [...f.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Save rule and allow"));
    assert.ok(save); assert.equal(save.disabled, false); await act(async () => save.click());
    assert.equal(f.commands.length, 1); await f.ack(); assert.equal(f.writes.length, 0);
    assert.deepEqual(f.commands[0]!.payload, { interactionId: "permission-1", answer: { optionId: "project", content: {
      approvalScope: { ruleContent: "/tmp/*" }, actionDigest: "digest-1",
    } } });
  });
});

test("voice's existing false-result response announces an already answered permission", async () => {
  await withDom(async (dom, render, container) => {
    const { PlatformProvider } = await import("../src/hooks/usePlatform.tsx");
    const { ServiceProvider } = await import("../src/hooks/useServices.tsx");
    const { useVoiceConversation } = await import("../src/v4/voice/useVoiceConversation.ts");
    const spoken: string[] = [];
    let emit: ((event: import("@orvlet/shared").VoiceConversationEvent) => void) | undefined;
    const voiceId = "11111111-1111-4111-8111-111111111111";
    const prior = Object.getOwnPropertyDescriptor(globalThis, "SpeechSynthesisUtterance");
    class Utterance { constructor(public text: string) {} onend?: () => void; }
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", { configurable: true, value: Utterance });
    Object.defineProperty(dom.window, "speechSynthesis", { configurable: true, value: {
      getVoices: () => [{ lang: "en-US", localService: true, default: true, name: "Fixture" }],
      cancel() {}, speak: (utterance: Utterance) => { spoken.push(utterance.text); utterance.onend?.(); },
    } });
    const platform = {
      getVoiceStatus: async () => ({ supported: true, microphone: "granted", speechRecognition: "notRequired", inputSource: "microphone", language: { requested: "en-US", resolved: "en-US", availability: "installed" } }),
      startVoiceConversation: async () => ({ ok: true, sessionId: voiceId, liveTranscripts: true }),
      stopVoiceConversation: async () => undefined,
      onVoiceConversationEvent: (callback: typeof emit) => { emit = callback; return () => {}; },
    } as unknown as IPlatformService;
    const services = { settingService: { get: async () => ({ voiceConversationApprovals: true }) } } as unknown as IServiceAccessor;
    const next = snapshot();
    Object.assign(next.pendingInteractions[0]!, { kind: "permission" });
    Object.assign(next.pendingInteractions[0]!.payload, { summary: "Write source file" });
    let answers = 0;
    function Voice() {
      const api = useVoiceConversation({ sessionId: "task-taste", focused: true, snapshot: next,
        send: async () => true, resolveInteraction: async () => { answers++; return false; }, stopTurn() {},
      });
      return createElement("button", { onClick: api.start }, "Start voice");
    }
    try {
      await render(createElement(ServiceProvider, { services }, createElement(PlatformProvider, { platform }, createElement(Voice))));
      await act(async () => container.querySelector<HTMLButtonElement>("button")!.click()); await settle();
      await act(async () => emit?.({ type: "utterance", sessionId: voiceId, text: "reject", startedAt: Date.now() - 100, endedAt: Date.now() }));
      await settle();
      assert.equal(answers, 1);
      assert.ok(spoken.includes("That request was already answered."));
    } finally {
      if (prior) Object.defineProperty(globalThis, "SpeechSynthesisUtterance", prior);
      else delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    }
  });
});

test("transport function replacement does not reopen a terminal flight", async () => {
  await fixture(async (f) => {
    await f.activate(); await f.ack();
    await f.render({ replaceTransport: true });
    await f.activate(); assert.equal(f.commands.length, 1); assert.equal(f.writes.length, 1);
  });
});

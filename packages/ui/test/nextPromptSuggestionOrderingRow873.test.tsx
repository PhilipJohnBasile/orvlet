import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, IOrvletAgentService, ISettingService } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { NextPromptSuggestionChip, useNextPromptSuggestion } from "../src/v4/composer/NextPromptSuggestion.js";

type Params = Parameters<IOrvletAgentService["generateWorkspaceText"]>[0];
type Props = Parameters<typeof useNextPromptSuggestion>[0];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function agent() {
  const calls: Array<{ params: Params; reply: ReturnType<typeof deferred<string>> }> = [];
  const service = { generateWorkspaceText: (params: Params) => {
    const reply = deferred<string>(); calls.push({ params, reply });
    return reply.promise.then((text) => ({ text, selection: params.selection }));
  } } as IOrvletAgentService;
  return { service, calls };
}
function services(a: ReturnType<typeof agent>, enabled = true, settingService?: ISettingService) {
  let settings = { promptSuggestions: { nextPrompt: enabled } } as AppSettings;
  const setting = settingService ?? {
    get: async () => settings,
    update: async (patch: Partial<AppSettings>) => { settings = { ...settings, ...patch }; },
  } as ISettingService;
  return { orvletAgentService: a.service, settingService: setting,
    broadcastService: { send: async () => {} } } as unknown as IServiceAccessor;
}
function snapshot(rowId = 7, text = "Current public answer", canStop = false): ConversationSnapshot {
  return { sessionId: "same-session", control: { canStop },
    config: { provider: "public-provider", model: "public-model", thoughtLevels: ["low", "high"] },
    rows: { window: [
      { kind: "turnHeader", rowId, state: "completedSuccess" },
      { kind: "userInput", text: "Explain the parser" },
      { kind: "assistantText", text },
      { kind: "toolCall", text: "private tool output marker" },
      { kind: "userInput", privateShell: true, text: "private shell marker" },
    ] },
  } as unknown as ConversationSnapshot;
}
const initial: Props = { workspacePath: "/same/path", workspaceIdentity: "remote://A",
  sessionId: "same-session", snapshot: snapshot(), composerEmpty: true };
async function mount(t: TestContext, initialServices: IServiceAccessor, props: Props = initial, strict = false) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container); const root = createRoot(container);
  let current: ReturnType<typeof useNextPromptSuggestion> = null;
  let settingsHook!: ReturnType<typeof useSettings>;
  let mounted = true, used = 0, renders = 0, preferenceSyncs = 0;
  const observed: Array<string | null> = [];
  const platform = { syncAppSettings: () => { preferenceSyncs++; } } as unknown as IPlatformService;
  function Probe({ options }: { options: Props }) {
    const [draft, setDraft] = useState("");
    settingsHook = useSettings();
    current = useNextPromptSuggestion({ ...options, composerEmpty: options.composerEmpty && !draft });
    renders++;
    useLayoutEffect(() => { observed.push(current?.text ?? null); });
    return <><output>{current?.text ?? ""}</output><input aria-label="Draft" value={draft} readOnly />
      {current ? <NextPromptSuggestionChip text={current.text} onDismiss={current.dismiss} onUse={() => {
        if (current) { used++; setDraft(current.text); current.dismiss(); }
      }} /> : null}</>;
  }
  const render = async (accessor: IServiceAccessor, options: Props = initial) => {
    observed.length = 0;
    const tree = <PlatformProvider platform={platform}><ServiceProvider services={accessor}>
      <Probe options={options} /></ServiceProvider></PlatformProvider>;
    await act(async () => root.render(strict ? <React.StrictMode>{tree}</React.StrictMode> : tree));
  };
  const unmount = async () => { if (mounted) { await act(async () => root.unmount()); mounted = false; } container.remove(); };
  t.after(unmount); await render(initialServices, props);
  return { render, unmount, container, observed,
    reply: (a: ReturnType<typeof agent>, text: string, index = 0) => act(async () => a.calls[index]!.reply.resolve(text)),
    update: (patch: Partial<AppSettings>) => act(async () => settingsHook.update(patch)),
    get current() { return current; }, get text() { return current?.text ?? null; }, get used() { return used; }, get renders() { return renders; },
    get preferenceSyncs() { return preferenceSyncs; },
    refresh: () => act(async () => { void settingsHook.refresh(); }) };
}

test("same task/turn IDs on a new service cannot reuse prior text or request admission", async (t) => {
  const a = agent(), b = agent(), sa = services(a), sb = services(b, true, sa.settingService);
  const f = await mount(t, sa); await f.reply(a, "Review owner A");
  await f.render(sb);
  assert.equal(f.current, null); assert.ok(f.observed.every((value) => value === null), "no old text before passive reset");
  assert.equal(b.calls.length, 1, "new service owns its own request for the identical turn ID");
  await f.reply(b, "Review owner B"); assert.equal(f.text, "Review owner B");
});

test("distinct remote identities on the same path request independently and reject an older reply", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s);
  const next = { ...initial, workspaceIdentity: "remote://B", snapshot: snapshot(7, "Owner B public answer") };
  await f.render(s, next); assert.equal(a.calls.length, 2);
  assert.equal(a.calls[1]!.params.workspaceIdentity, "remote://B");
  assert.match(JSON.stringify(a.calls[1]!.params.messages), /Owner B public answer/u);
  await f.reply(a, "Review owner B", 1); await f.reply(a, "Review owner A", 0);
  assert.equal(f.text, "Review owner B");
});

test("workspace paths are the owner fallback when an explicit identity is absent", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s, { ...initial, workspaceIdentity: undefined });
  await f.reply(a, "Review path A");
  await f.render(s, { ...initial, workspaceIdentity: undefined, workspacePath: "/other/path" });
  assert.equal(f.current, null); assert.equal(a.calls.length, 2);
  assert.equal(a.calls[1]!.params.workspacePath, "/other/path");
  await f.reply(a, "Review path B", 1); assert.equal(f.text, "Review path B");
});

test("dismissal belongs to its workspace owner rather than a colliding task/turn key", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s); await f.reply(a, "Review owner A");
  await act(async () => f.current!.dismiss()); assert.equal(f.current, null);
  await f.render(s, { ...initial, workspaceIdentity: "remote://B" }); assert.equal(a.calls.length, 2);
  await f.reply(a, "Review owner B", 1); assert.equal(f.text, "Review owner B");
});

test("a saved old Dismiss callback cannot remove a newer service's suggestion", async (t) => {
  const a = agent(), b = agent(), sa = services(a), f = await mount(t, sa); await f.reply(a, "Review owner A");
  const oldDismiss = f.current!.dismiss;
  await f.render(services(b, true, sa.settingService)); assert.equal(b.calls.length, 1);
  await f.reply(b, "Review owner B"); await act(async () => oldDismiss());
  assert.equal(f.text, "Review owner B");
});

test("returning to the same owner IDs does not readmit a retired generation", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s);
  await f.render(s, { ...initial, workspaceIdentity: "remote://B" }); await f.render(s);
  assert.equal(a.calls.length, 3);
  await f.reply(a, "Review current A", 2); await f.reply(a, "Review retired A", 0); await f.reply(a, "Review retired B", 1);
  assert.equal(f.text, "Review current A");
});

test("a late previous-turn response cannot erase the current turn's accepted result", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s);
  await f.render(s, { ...initial, snapshot: snapshot(8, "New turn public answer") }); assert.equal(a.calls.length, 2);
  await f.reply(a, "Review current turn", 1); await f.reply(a, "Review previous turn", 0);
  assert.equal(f.text, "Review current turn");
});

test("typing retires an issued suggestion without another request when the composer empties", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s); await f.reply(a, "Review the parser");
  await f.render(s, { ...initial, composerEmpty: false }); assert.equal(f.current, null);
  await f.render(s); assert.equal(f.current, null); assert.equal(a.calls.length, 1);
});

test("an in-flight suggestion cannot appear after typing and clearing the composer", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s);
  await f.render(s, { ...initial, composerEmpty: false }); await f.reply(a, "Review retired response");
  await f.render(s); assert.equal(f.current, null); assert.equal(a.calls.length, 1);
});

test("opt-in defaults off and a disabled generation cannot appear after re-enabling", async (t) => {
  const a = agent(), s = services(a, false), f = await mount(t, s); assert.equal(a.calls.length, 0);
  await f.update({ promptSuggestions: { nextPrompt: true } }); assert.equal(a.calls.length, 1);
  await f.update({ promptSuggestions: { nextPrompt: false } }); await f.reply(a, "Review retired opt-in response");
  assert.equal(f.current, null);
  await f.update({ promptSuggestions: { nextPrompt: true } }); assert.equal(a.calls.length, 2);
  await f.reply(a, "Review newly enabled owner", 1); assert.equal(f.text, "Review newly enabled owner");
});

test("a new provider with opt-in off cannot inherit the previous provider's enabled setting", async (t) => {
  const a = agent(), b = agent(), f = await mount(t, services(a));
  await f.render(services(b, false)); assert.equal(f.current, null); assert.equal(b.calls.length, 0);
});

test("canonical trimmed identity avoids duplicate requests and blank identity uses the path", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s, { ...initial, workspaceIdentity: " remote://A " });
  assert.equal(a.calls[0]!.params.workspaceIdentity, "remote://A"); await f.reply(a, "Review the parser");
  await f.render(s); assert.equal(a.calls.length, 1); assert.equal(f.text, "Review the parser");
  const b = agent(), sb = services(b), g = await mount(t, sb, { ...initial, workspaceIdentity: "   " });
  assert.equal(b.calls[0]!.params.workspaceIdentity, undefined);
  await g.render(sb, { ...initial, workspaceIdentity: undefined }); assert.equal(b.calls.length, 1);
});

test("successful eligible owner requests once with existing budgets and Use never sends", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s); await f.render(s);
  assert.equal(a.calls.length, 1);
  const p = a.calls[0]!.params;
  assert.equal(p.querySource, "prompt_suggestion"); assert.equal(p.maxOutputTokens, 64); assert.equal(p.requestTimeoutMs, 30_000);
  assert.deepEqual(p.selection, { providerId: "public-provider", modelId: "public-model", options: { reasoningLevel: "low" } });
  assert.doesNotMatch(JSON.stringify(p.messages), /private tool output marker|private shell marker/u);
  await f.reply(a, "Next prompt: Review the parser");
  assert.equal(f.used, 0); assert.equal(f.container.querySelector<HTMLInputElement>("input")!.value, "");
  await act(async () => f.container.querySelector<HTMLButtonElement>("button")!.click());
  assert.equal(f.used, 1); assert.equal(f.container.querySelector<HTMLInputElement>("input")!.value, "Review the parser");
  assert.equal(f.current, null); assert.equal(a.calls.length, 1); assert.equal(f.preferenceSyncs, 0);
});

test("running, failed, missing task and missing selection remain ineligible", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s, { ...initial, snapshot: snapshot(7, "Answer", true) });
  assert.equal(a.calls.length, 0);
  const failed = snapshot(); (failed.rows.window[0] as { state: string }).state = "failed";
  await f.render(s, { ...initial, snapshot: failed }); await f.render(s, { ...initial, sessionId: null });
  const missing = snapshot(); missing.config = {} as ConversationSnapshot["config"];
  await f.render(s, { ...initial, snapshot: missing }); assert.equal(a.calls.length, 0);
});

test("failure and unusable answers remain one request per eligible owner with no hidden retry", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s);
  await act(async () => a.calls[0]!.reply.reject(new Error("Synthetic suggestion failure")));
  await f.render(s); assert.equal(a.calls.length, 1); assert.equal(f.current, null);
  await f.render(s, { ...initial, snapshot: snapshot(8) }); await f.reply(a, "Sure, here is an answer", 1);
  await f.render(s, { ...initial, snapshot: snapshot(8) }); assert.equal(a.calls.length, 2); assert.equal(f.current, null);
});

test("StrictMode effect replay does not duplicate admission or discard the active response", async (t) => {
  const a = agent(), f = await mount(t, services(a), initial, true); assert.equal(a.calls.length, 1);
  await f.reply(a, "Review the active owner"); assert.equal(f.text, "Review the active owner");
});

test("disposed hook cannot project an old response into a remounted owner", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s); await f.unmount(); const renders = f.renders;
  const g = await mount(t, s); await g.reply(a, "Review remounted owner", 1); await g.reply(a, "Review disposed owner", 0);
  assert.equal(f.renders, renders); assert.equal(g.text, "Review remounted owner");
});


test("a replacement settings provider must finish its own opted-in read before admission", async (t) => {
  const a = agent(), b = agent(), f = await mount(t, services(a));
  const loaded = deferred<AppSettings>();
  const setting = { get: () => loaded.promise, update: async () => {} } as unknown as ISettingService;
  const next = services(b, true, setting); await f.render(next);
  assert.equal(b.calls.length, 0); assert.equal(f.current, null);
  await act(async () => loaded.resolve({ promptSuggestions: { nextPrompt: true } } as AppSettings));
  assert.equal(b.calls.length, 1); await f.reply(b, "Review opted-in replacement");
  assert.equal(f.text, "Review opted-in replacement");
});

test("typing before the first eligible request does not consume the turn's admission", async (t) => {
  const a = agent(), s = services(a), f = await mount(t, s, { ...initial, composerEmpty: false });
  assert.equal(a.calls.length, 0); await f.render(s); assert.equal(a.calls.length, 1);
  await f.reply(a, "Review the now-empty composer"); assert.equal(f.text, "Review the now-empty composer");
});


test("review cached provider return waits for its fresh disabled preference", async (t) => {
  const a = agent(), b = agent();
  let saved = { recentProjects: [], locale: "en-US", promptSuggestions: { nextPrompt: true } } as AppSettings;
  let blocked = false;
  const fresh = deferred<AppSettings>();
  const settingsPort = {
    get: async () => blocked ? fresh.promise : saved,
    update: async (patch: Partial<AppSettings>) => { saved = { ...saved, ...patch }; },
  } as ISettingService;
  const sb = services(b, true, settingsPort), sa = services(a);
  const f = await mount(t, sb);
  assert.equal(b.calls.length, 1, "original B was explicitly opted in");
  await f.render(sa);
  await settingsPort.update({ promptSuggestions: { nextPrompt: false } });
  blocked = true;
  await f.render(sb);
  assert.equal(b.calls.length, 1, "returning B must finish its fresh read before sending while its actual setting is disabled");
  await act(async () => fresh.resolve(saved));
  assert.equal(b.calls.length, 1);
});


test("review speculative suspended B cannot retire the still-committed A response", async (t) => {
  const a = agent(), source = services(a);
  const waitForB = deferred<void>();
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  let choose!: (identity: string) => void;
  let attemptedB = 0;
  const committed: string[] = [];
  function Probe({ identity }: { identity: string }) {
    const suggestion = useNextPromptSuggestion({ ...initial, workspaceIdentity: identity });
    useLayoutEffect(() => { committed.push(identity); });
    if (identity === "remote://B") { attemptedB++; throw waitForB.promise; }
    return React.createElement("output", null, suggestion?.text ?? "");
  }
  function Owner() {
    const [identity, setIdentity] = useState("remote://A");
    choose = setIdentity;
    return React.createElement(React.Suspense, { fallback: React.createElement("span", null, "Suspended") }, React.createElement(Probe, { identity }));
  }
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  const tree = React.createElement(PlatformProvider, { platform: {} as IPlatformService,
    children: React.createElement(ServiceProvider, { services: source, children: React.createElement(Owner) }) });
  await act(async () => root.render(tree));
  assert.equal(a.calls.length, 1);
  await act(async () => React.startTransition(() => choose("remote://B")));
  assert.ok(attemptedB > 0);
  assert.ok(committed.every((identity) => identity === "remote://A"));
  assert.equal(a.calls.length, 1, "B did not commit or admit a request");
  await act(async () => a.calls[0]!.reply.resolve("Review committed A"));
  assert.equal(container.querySelector("output")?.textContent, "Review committed A", "A remains committed and owns its admitted response");
});

test("review speculative aborted B cannot reissue A's already admitted turn", async (t) => {
  const a = agent(), source = services(a);
  const waitForB = deferred<void>();
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  let choose!: (identity: string) => void;
  let attemptedB = 0;
  const committed: string[] = [];
  function Probe({ identity }: { identity: string }) {
    const suggestion = useNextPromptSuggestion({ ...initial, workspaceIdentity: identity });
    useLayoutEffect(() => { committed.push(identity); });
    if (identity === "remote://B") { attemptedB++; throw waitForB.promise; }
    return React.createElement("output", null, suggestion?.text ?? "");
  }
  function Owner() {
    const [identity, setIdentity] = useState("remote://A");
    choose = setIdentity;
    return React.createElement(React.Suspense, { fallback: React.createElement("span", null, "Suspended") }, React.createElement(Probe, { identity }));
  }
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  const tree = React.createElement(PlatformProvider, { platform: {} as IPlatformService,
    children: React.createElement(ServiceProvider, { services: source, children: React.createElement(Owner) }) });
  await act(async () => root.render(tree));
  await act(async () => a.calls[0]!.reply.resolve("Review committed A"));
  assert.equal(container.querySelector("output")?.textContent, "Review committed A");
  await act(async () => React.startTransition(() => choose("remote://B")));
  assert.ok(attemptedB > 0);
  await act(async () => choose("remote://A"));
  assert.ok(committed.every((identity) => identity === "remote://A"), "B never committed");
  assert.equal(a.calls.length, 1, "the same committed A turn must retain its admission across an abandoned B render");
  assert.equal(container.querySelector("output")?.textContent, "Review committed A");
});


test("ordinary same-provider refresh retains the existing request and accepted suggestion", async (t) => {
  const a = agent(), fresh = deferred<AppSettings>();
  const enabled = { promptSuggestions: { nextPrompt: true } } as AppSettings;
  let pending = false;
  const port = { get: async () => pending ? fresh.promise : enabled,
    update: async () => {} } as unknown as ISettingService;
  const f = await mount(t, services(a, true, port));
  await f.reply(a, "Review accepted current turn");
  pending = true; await f.refresh();
  assert.equal(a.calls.length, 1, "refresh must not renew the active turn's admission");
  await act(async () => fresh.resolve(enabled));
  assert.equal(a.calls.length, 1); assert.equal(f.text, "Review accepted current turn");
});

test("same-provider refresh keeps an already admitted pending reply without another request", async (t) => {
  const a = agent(), fresh = deferred<AppSettings>();
  const enabled = { promptSuggestions: { nextPrompt: true } } as AppSettings;
  let pending = false;
  const port = { get: async () => pending ? fresh.promise : enabled,
    update: async () => {} } as unknown as ISettingService;
  const f = await mount(t, services(a, true, port));
  pending = true; await f.refresh();
  await f.reply(a, "Review response during refresh");
  await act(async () => fresh.resolve(enabled));
  assert.equal(a.calls.length, 1); assert.equal(f.text, "Review response during refresh");
});

test("a returning provider whose fresh read fails cannot admit using its cached opt-in", async (t) => {
  const a = agent(), b = agent(), fresh = deferred<AppSettings>();
  const enabled = { promptSuggestions: { nextPrompt: true } } as AppSettings;
  let pending = false;
  const port = { get: async () => pending ? fresh.promise : enabled,
    update: async () => {} } as unknown as ISettingService;
  const sb = services(b, true, port), f = await mount(t, sb);
  assert.equal(b.calls.length, 1);
  await f.render(services(a)); pending = true; await f.render(sb);
  const whilePending = b.calls.length;
  await act(async () => fresh.reject(new Error("Synthetic fresh preference read failure")));
  assert.equal(b.calls.length, 1, "failed current read must not authorize from retained cached enabled settings");
  assert.equal(whilePending, 1); assert.equal(f.current, null);
});

test("a remounted cached provider waits for its own fresh preference read", async (t) => {
  const a = agent(), fresh = deferred<AppSettings>();
  let saved = { promptSuggestions: { nextPrompt: true } } as AppSettings, pending = false;
  const port = { get: async () => pending ? fresh.promise : saved,
    update: async (patch: Partial<AppSettings>) => { saved = { ...saved, ...patch }; } } as unknown as ISettingService;
  const s = services(a, true, port), f = await mount(t, s); assert.equal(a.calls.length, 1);
  await f.unmount(); await port.update({ promptSuggestions: { nextPrompt: false } }); pending = true;
  const g = await mount(t, s); const whilePending = a.calls.length;
  await act(async () => fresh.resolve(saved));
  assert.equal(a.calls.length, 1, "new mounted owner cannot authorize from a cached opt-in before its fresh read");
  assert.equal(whilePending, 1); assert.equal(g.current, null);
});

test("speculative suspended typing cannot dismiss the still-committed empty composer", async (t) => {
  const a = agent(), source = services(a), wait = deferred<void>();
  const container = testDom.window.document.createElement("div"); testDom.window.document.body.append(container);
  const root = createRoot(container); let choose!: (empty: boolean) => void, attempted = 0;
  const committed: boolean[] = [];
  function Probe({ empty }: { empty: boolean }) {
    const suggestion = useNextPromptSuggestion({ ...initial, composerEmpty: empty });
    useLayoutEffect(() => { committed.push(empty); });
    if (!empty) { attempted++; throw wait.promise; }
    return <output>{suggestion?.text ?? ""}</output>;
  }
  function Owner() {
    const [empty, setEmpty] = useState(true); choose = setEmpty;
    return <React.Suspense fallback={<span>Suspended</span>}><Probe empty={empty} /></React.Suspense>;
  }
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}>
    <ServiceProvider services={source}><Owner /></ServiceProvider></PlatformProvider>));
  assert.equal(a.calls.length, 1);
  await act(async () => React.startTransition(() => choose(false)));
  assert.ok(attempted > 0); assert.ok(committed.every(Boolean));
  await act(async () => a.calls[0]!.reply.resolve("Review committed empty composer"));
  assert.equal(container.querySelector("output")?.textContent, "Review committed empty composer");
  assert.equal(a.calls.length, 1);
});

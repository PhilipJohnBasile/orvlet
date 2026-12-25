// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/draft-session-prewarm.test.ts
// Prewarmed sessions: the composer's real useDraftSessionPrewarm hook, dispatching v4 commands to the
// real protocol agent (fake desktop Host stdio, scripted model on 127.0.0.1, isolated home), creates
// a draft session while the pane has none. The first send reuses that session (no second
// createSession) and the model answers in it; a prewarmed session that was never used is deleted
// when the pane lets it go, and a used one is kept.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("a draft pane prewarms one session, the first send reuses it, and an unused one is deleted", { timeout: 60_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "Answer from the prewarmed session." }));
  const dom = new JSDOM("<!doctype html><div id='a'></div><div id='b'></div>", { url: "http://localhost" });
  const prior = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  try {
    const { host } = harness;
    const { createRoot } = await import("react-dom/client");
    const { useDraftSessionPrewarm } = await import("../packages/ui/src/v4/composer/useDraftSessionPrewarm.ts");
    const commands: Array<{ type: string; sessionId: string | null; status: string }> = [];
    const dispatchCommand = async (type: string, payload: Record<string, unknown>, sessionId: string | null) => {
      const ack = await host.command(type, sessionId, payload);
      commands.push({ type, sessionId, status: String(ack.status) });
      return ack as never;
    };
    const transportIdentity = {};
    const bindings = new Map<string, ReturnType<typeof useDraftSessionPrewarm>["binding"]>();
    function Pane({ paneId }: { paneId: string }) {
      const { binding } = useDraftSessionPrewarm({
        enabled: true,
        workspaceKey: harness.home.workspace,
        paneId,
        transportIdentity,
        dispatchCommand,
      });
      bindings.set(paneId, binding);
      return null;
    }
    const rootA = createRoot(document.getElementById("a")!);
    const rootB = createRoot(document.getElementById("b")!);
    await act(async () => {
      rootA.render(createElement(Pane, { paneId: "pane-a" }));
      rootB.render(createElement(Pane, { paneId: "pane-b" }));
    });
    await host.waitFor(() => Boolean(bindings.get("pane-a") && bindings.get("pane-b")), 20_000, "both prewarmed sessions");
    await act(async () => undefined);
    const used = bindings.get("pane-a")!;
    const unused = bindings.get("pane-b")!;
    assert.notEqual(used.sessionId, unused.sessionId, "each draft pane has its own session");
    assert.equal(commands.filter((command) => command.type === "createSession").length, 2);

    // The first send goes to the prewarmed session (SessionPane: beginPromotion → sendText → promote).
    assert.equal(used.beginPromotion(), true);
    await host.subscribe(used.sessionId);
    const sent = await dispatchCommand("sendText", { text: "Hello" }, used.sessionId);
    assert.equal((sent as { status: string }).status, "accepted");
    used.promote();
    await host.waitForAnswer(used.sessionId, "Answer from the prewarmed session.");
    assert.equal(commands.filter((command) => command.type === "createSession").length, 2, "no extra session was created for the send");

    // Letting both panes go: the unused draft is deleted, the used session stays.
    await act(async () => {
      rootA.unmount();
      rootB.unmount();
    });
    await host.waitFor(
      () => commands.some((command) => command.type === "deleteSession" && command.sessionId === unused.sessionId),
      20_000,
      "the unused prewarmed session to be deleted",
    );
    assert.equal(commands.some((command) => command.type === "deleteSession" && command.sessionId === used.sessionId), false);
    assert.equal(commands.find((command) => command.type === "deleteSession")?.status, "accepted");
    const followUp = await host.command("sendText", used.sessionId, { text: "Still here?" });
    assert.equal(followUp.status, "accepted", "the used session keeps working");
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await harness.close();
  }
});

// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/externalAgentCompactControl.test.ts
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  addExternalAgentCompactListener,
  compactTargetKey,
  requestCompactExternalAgent,
  useExternalAgentCompactStateStore,
} from "../src/v4/externalAgentCompactRequests.js";
import { EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS } from "@orvlet/shared/external-agents";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { ExternalAgentIdleCompactionMode } from "@orvlet/shared/external-agents";

void testDom;
Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });

const { shouldOfferIdleCompactionChip, IdleExternalAgentCompactChip } =
  await import("../src/v4/IdleExternalAgentCompactChip.js");
type ChipProps = Parameters<typeof IdleExternalAgentCompactChip>[0];

const alpha = { workspacePath: "/same/path", workspaceIdentity: "ssh:alpha", taskId: "task-alpha" };
const beta = { workspacePath: "/same/path", workspaceIdentity: "ssh:beta", taskId: "task-beta" };

function mountChip(props: ChipProps) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: ChipProps) =>
    act(() =>
      root.render(
        createElement(OrvletIntlProvider, null, createElement(IdleExternalAgentCompactChip, next)),
      ),
    );
  render(props);
  return {
    host,
    render,
    compactButton: () =>
      host.querySelector('[data-testid="v4-pane-idle-agent-compact"]') as HTMLButtonElement | null,
    keepButton: () =>
      host.querySelector('[data-testid="v4-pane-idle-agent-keep"]') as HTMLButtonElement | null,
    focus: () => act(() => window.dispatchEvent(new window.Event("focus"))),
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function chipProps(
  mode: ExternalAgentIdleCompactionMode,
  overrides: Partial<ChipProps> = {},
): ChipProps {
  const now = Date.now();
  return {
    mode,
    lastPromptAt: now - 20 * 60_000,
    lastTurnEndedAt: now - EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS - 1,
    isIdle: true,
    onCompact: async () => {},
    onKeep: async () => {},
    ...overrides,
  };
}

test("the five-minute heuristic uses turn end and suppresses active or just-finished turns", () => {
  const promptAt = 10_000;
  assert.equal(
    shouldOfferIdleCompactionChip(
      "when-you-return",
      promptAt,
      promptAt + 60 * 60_000,
      undefined,
      promptAt + 60 * 60_000 + EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS,
      true,
      true,
    ),
    true,
  );
  assert.equal(
    shouldOfferIdleCompactionChip(
      "when-you-return",
      promptAt,
      promptAt + 60 * 60_000,
      undefined,
      promptAt + 60 * 60_000 + EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS - 1,
      true,
      true,
    ),
    false,
  );
  assert.equal(
    shouldOfferIdleCompactionChip(
      "when-you-return",
      promptAt,
      undefined,
      undefined,
      Date.now(),
      false,
      true,
    ),
    false,
  );
});

test("mounted chip stays hidden during a turn and until the turn-end idle threshold", () => {
  const props = chipProps("when-you-return", { lastTurnEndedAt: undefined, isIdle: false });
  const view = mountChip(props);
  try {
    view.focus();
    assert.equal(
      view.compactButton(),
      null,
      "an old prompt age cannot show the chip during a turn",
    );
    const justFinished = Date.now() - 1;
    view.render({ ...props, lastTurnEndedAt: justFinished, isIdle: true });
    assert.equal(view.compactButton(), null, "idle time starts at turn completion");
  } finally {
    view.unmount();
  }
});

test("mounted when-you-return chip waits for window focus", () => {
  const view = mountChip(chipProps("when-you-return"));
  try {
    assert.equal(view.compactButton(), null);
    view.focus();
    assert.ok(view.compactButton());
  } finally {
    view.unmount();
  }
});

test("mounted before-cache-expires chip is limited to the final thirty seconds", () => {
  const lifetime = EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS;
  const before = mountChip(
    chipProps("before-cache-expires", { lastTurnEndedAt: Date.now() - lifetime + 15_000 }),
  );
  try {
    assert.ok(before.compactButton());
    before.render(
      chipProps("before-cache-expires", { lastTurnEndedAt: Date.now() - lifetime - 1 }),
    );
    assert.equal(
      before.compactButton(),
      null,
      "the chip is absent after the heuristic cache window",
    );
  } finally {
    before.unmount();
  }
});

test("mounted before-cache-expires chip disappears automatically at the five-minute boundary", () => {
  const originalNow = Date.now;
  const originalSetTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  let now = 10_000_000;
  const scheduled: Array<() => void> = [];
  Date.now = () => now;
  window.setTimeout = ((callback: TimerHandler) => {
    if (typeof callback === "function") scheduled.push(callback as () => void);
    return scheduled.length as unknown as number;
  }) as typeof window.setTimeout;
  window.clearTimeout = (() => {}) as typeof window.clearTimeout;
  const lastTurnEndedAt = now - EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS + 15_000;
  const view = mountChip(
    chipProps("before-cache-expires", { lastPromptAt: now - 20 * 60_000, lastTurnEndedAt }),
  );
  try {
    assert.ok(view.compactButton());
    const expire = scheduled.shift();
    assert.ok(expire, "the component schedules the expiry boundary");
    now = lastTurnEndedAt + EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS;
    act(expire);
    assert.equal(view.compactButton(), null);
  } finally {
    view.unmount();
    Date.now = originalNow;
    window.setTimeout = originalSetTimeout;
    window.clearTimeout = originalClearTimeout;
  }
});

test("mounted never mode does not offer a chip", () => {
  const view = mountChip(chipProps("never"));
  try {
    view.focus();
    assert.equal(view.compactButton(), null);
  } finally {
    view.unmount();
  }
});

test("mounted Compact and Keep persist handled prompt state across rerenders and remounts", async () => {
  for (const action of ["compact", "keep"] as const) {
    let persistedPromptAt: number | undefined;
    const onCompact = async () => {
      persistedPromptAt = promptAt;
    };
    const onKeep = async (timestamp: number) => {
      persistedPromptAt = timestamp;
    };
    const promptAt = Date.now() - 20 * 60_000;
    const props = chipProps("when-you-return", { lastPromptAt: promptAt, onCompact, onKeep });
    let view = mountChip(props);
    try {
      view.focus();
      const button = action === "compact" ? view.compactButton() : view.keepButton();
      assert.ok(button);
      await act(async () => {
        button.click();
      });
      assert.equal(persistedPromptAt, promptAt);
      const handled = { ...props, compactionHandledForPromptAt: persistedPromptAt };
      view.render(handled);
      assert.equal(view.compactButton(), null);
      view.unmount();
      view = mountChip(handled);
      view.focus();
      assert.equal(view.compactButton(), null, `${action} stays dismissed after remount`);
    } finally {
      view.unmount();
    }
  }
});

test("agent projections isolate same-path remote tasks and release only their own lease", () => {
  const store = useExternalAgentCompactStateStore.getState();
  const a1 = store.attach(alpha, { agentTitle: "Codex" });
  const a2 = store.attach(alpha, { agentTitle: "Codex" });
  const b = store.attach(beta, { agentTitle: "Claude Code" });
  try {
    assert.equal(compactTargetKey(alpha), alpha.taskId);
    assert.equal(compactTargetKey({ ...alpha, workspacePath: "/private/same/path" }), alpha.taskId);
    assert.equal(
      useExternalAgentCompactStateStore.getState().byTaskKey[compactTargetKey(alpha)]?.agentTitle,
      "Codex",
    );
    assert.equal(
      useExternalAgentCompactStateStore.getState().byTaskKey[compactTargetKey(beta)]?.agentTitle,
      "Claude Code",
    );
    a1();
    assert.equal(
      useExternalAgentCompactStateStore.getState().byTaskKey[compactTargetKey(alpha)]?.agentTitle,
      "Codex",
    );
    a2();
    assert.equal(
      useExternalAgentCompactStateStore.getState().byTaskKey[compactTargetKey(alpha)],
      undefined,
    );
    assert.equal(
      useExternalAgentCompactStateStore.getState().byTaskKey[compactTargetKey(beta)]?.agentTitle,
      "Claude Code",
    );
  } finally {
    a1();
    a2();
    b();
  }
});

test("compact requests route by workspace and session once across split panes", () => {
  const calls: string[] = [];
  const a = addExternalAgentCompactListener(alpha, () => calls.push("alpha"));
  const b1 = addExternalAgentCompactListener(beta, () => calls.push("beta-one"));
  const b2 = addExternalAgentCompactListener(beta, () => calls.push("beta-two"));
  try {
    assert.equal(requestCompactExternalAgent(beta), true);
    assert.deepEqual(calls, ["beta-one"]);
    b1();
    assert.equal(requestCompactExternalAgent(beta), true);
    assert.deepEqual(calls, ["beta-one", "beta-two"]);
    a();
    assert.equal(requestCompactExternalAgent(alpha), false);
  } finally {
    a();
    b1();
    b2();
  }
});

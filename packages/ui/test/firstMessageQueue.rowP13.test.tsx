// specs/ui-redesign.md "P1-3": the real first-model card holds a message while the model downloads
// and asks the shell to start the first task with it as soon as the model is ready.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/firstMessageQueue.rowP13.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { FirstModelCard } from "../src/onboarding/FirstModelCard.js";
import type { FirstModelSetup } from "../src/onboarding/useFirstModelSetup.js";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";
import {
  clearPendingComposerModelHandoff,
  peekPendingComposerModelHandoff,
  takePendingComposerModelHandoff,
} from "../src/lib/composerModelHandoff.js";

function setup(phase: FirstModelSetup["phase"], overrides: Partial<FirstModelSetup> = {}): FirstModelSetup {
  return {
    recommendation: {
      kind: "local",
      entry: { repositoryId: "mlx-community/Qwen3-0.6B-4bit", name: "Qwen3 0.6B", totalBytes: 400_000_000, note: "Tiny and fast." },
      alternatives: [],
      sentence: "Recommended for this Mac: Qwen3 0.6B, 0.4 GB. Tiny and fast.",
      speedSentence: "Speed is not measured on this Mac yet.",
    },
    machine: null,
    phase,
    progress: 0.25,
    error: null,
    start: async () => {},
    cancel: async () => {},
    ...overrides,
  };
}

async function setTextarea(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="first-model-message"]');
  assert.ok(textarea, "the message field is shown while downloading");
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

async function click(testId: string) {
  const button = document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `${testId} is shown`);
  await act(async () => {
    button.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
}

test("a message queued while the model downloads is submitted in a new task when it is ready", async () => {
  const events: SuggestedTaskStartRequest[] = [];
  const listener = (event: Event) => {
    events.push((event as CustomEvent<SuggestedTaskStartRequest>).detail);
    event.preventDefault();
  };
  testDom.window.addEventListener("orvlet:start-suggested-task", listener);
  const onDone: boolean[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<FirstModelCard setup={setup("downloading")} onDone={() => onDone.push(true)} onCloud={() => {}} workspacePath="/tmp/project" />));
    await setTextarea("What is a monad?");
    await click("first-model-queue");
    assert.match(container.textContent ?? "", /Queued: “What is a monad\?”\. It will run as soon as your model is ready\./u);
    assert.equal(events.length, 0, "nothing is sent while the model downloads");
    await act(async () => root.render(<FirstModelCard setup={setup("ready")} onDone={() => onDone.push(true)} onCloud={() => {}} workspacePath="/tmp/project" />));
    assert.equal(events.length, 1, "the held message is submitted once the model is ready");
    assert.deepEqual(events[0], { workspacePath: "/tmp/project", prompt: "What is a monad?", submit: true });
    assert.deepEqual(onDone, [true], "the card closes so the answer appears in the new task");
  } finally {
    await act(async () => root.unmount());
    testDom.window.removeEventListener("orvlet:start-suggested-task", listener);
  }
});

test("a cancelled download returns the held text to the field instead of losing it", async () => {
  let starts = 0;
  const listener = (event: Event) => { starts += 1; event.preventDefault(); };
  testDom.window.addEventListener("orvlet:start-suggested-task", listener);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<FirstModelCard setup={setup("downloading")} onDone={() => {}} onCloud={() => {}} workspacePath="/tmp/project" />));
    await setTextarea("Keep this text");
    await click("first-model-queue");
    await act(async () => root.render(<FirstModelCard setup={setup("cancelled")} onDone={() => {}} onCloud={() => {}} workspacePath="/tmp/project" />));
    assert.equal(starts, 0);
    assert.equal(document.querySelector<HTMLTextAreaElement>('[data-testid="first-model-message"]')?.value, "Keep this text");
  } finally {
    await act(async () => root.unmount());
    testDom.window.removeEventListener("orvlet:start-suggested-task", listener);
  }
});

test("without a workspace the ready message stays in the field", async () => {
  let starts = 0;
  const listener = (event: Event) => { starts += 1; event.preventDefault(); };
  testDom.window.addEventListener("orvlet:start-suggested-task", listener);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<FirstModelCard setup={setup("downloading")} onDone={() => {}} onCloud={() => {}} />));
    await setTextarea("No workspace");
    await click("first-model-queue");
    await act(async () => root.render(<FirstModelCard setup={setup("ready")} onDone={() => {}} onCloud={() => {}} />));
    assert.equal(starts, 0);
    assert.match(container.textContent ?? "", /Your model is downloaded\./u);
    await act(async () => root.render(<FirstModelCard setup={setup("idle")} onDone={() => {}} onCloud={() => {}} />));
    assert.equal(document.querySelector<HTMLTextAreaElement>('[data-testid="first-model-message"]')?.value, "No workspace");
  } finally {
    await act(async () => root.unmount());
    testDom.window.removeEventListener("orvlet:start-suggested-task", listener);
  }
});

test("ready local model hands off to the workspace composer via requestComposerModelHandoff without firing in idle/downloading", async () => {
  clearPendingComposerModelHandoff();
  const onDone: boolean[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <FirstModelCard
          setup={setup("idle")}
          onDone={() => onDone.push(true)}
          onCloud={() => {}}
          workspacePath="/tmp/project"
          workspaceIdentity="remote:mac-1:/tmp/project"
        />,
      ),
    );
    assert.equal(peekPendingComposerModelHandoff("remote:mac-1:/tmp/project"), null, "idle must never auto-handoff");

    await act(async () =>
      root.render(
        <FirstModelCard
          setup={setup("downloading")}
          onDone={() => onDone.push(true)}
          onCloud={() => {}}
          workspacePath="/tmp/project"
          workspaceIdentity="remote:mac-1:/tmp/project"
        />,
      ),
    );
    assert.equal(peekPendingComposerModelHandoff("remote:mac-1:/tmp/project"), null, "downloading must not handoff early");

    await act(async () =>
      root.render(
        <FirstModelCard
          setup={setup("ready", {
            readyModel: {
              providerId: "orvlet-engine-1",
              modelId: "orvlet/mlx-community--Qwen3-0.6B-4bit",
              label: "Qwen3 0.6B",
            },
          })}
          onDone={() => onDone.push(true)}
          onCloud={() => {}}
          workspacePath="/tmp/project"
          workspaceIdentity="remote:mac-1:/tmp/project"
        />,
      ),
    );
    const pending = takePendingComposerModelHandoff("remote:mac-1:/tmp/project");
    assert.ok(pending, "reaching ready queues a workspace-scoped composer model handoff");
    assert.equal(pending.providerId, "orvlet-engine-1");
    assert.equal(pending.modelId, "orvlet/mlx-community--Qwen3-0.6B-4bit");
    assert.equal(pending.label, "Qwen3 0.6B");
    assert.equal(peekPendingComposerModelHandoff("/tmp/project"), null, "workspaceIdentity scoping stays intact");

    // Clicking Start re-ensures handoff when not already queued and invokes onDone cleanly.
    await click("first-model-done");
    const afterStart = takePendingComposerModelHandoff("remote:mac-1:/tmp/project");
    assert.equal(afterStart?.modelId, "orvlet/mlx-community--Qwen3-0.6B-4bit");
    assert.deepEqual(onDone, [true]);
  } finally {
    clearPendingComposerModelHandoff();
    await act(async () => root.unmount());
  }
});

test("when the built-in Orvlet Engine is unavailable, FirstModelCard hides Get it and promotes cloud setup", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let startCalls = 0;
  let cloudCalls = 0;
  try {
    await act(async () =>
      root.render(
        <FirstModelCard
          setup={setup("idle", {
            engineAvailable: false,
            start: async () => {
              startCalls += 1;
            },
          })}
          onDone={() => {}}
          onCloud={() => {
            cloudCalls += 1;
          }}
          workspacePath="/tmp/project"
        />,
      ),
    );
    assert.equal(
      document.querySelector('[data-testid="first-model-get"]'),
      null,
      "Get it is omitted when the built-in engine is absent",
    );
    const notice = document.querySelector('[data-testid="first-model-engine-unavailable"]');
    assert.ok(notice, "an honest notice explains why one-click local downloads are unavailable");
    assert.match(notice.textContent ?? "", /Orvlet Engine is not available in this build/u);
    const cloudButton = document.querySelector<HTMLButtonElement>('[data-testid="first-model-cloud"]');
    assert.ok(cloudButton, "Use a cloud model remains available");
    assert.ok(cloudButton.className.includes("bg-primary"), "Use a cloud model is promoted to the primary CTA");
    await click("first-model-cloud");
    assert.equal(cloudCalls, 1);
    assert.equal(startCalls, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Use a cloud model is hidden while a download runs or is paused, and otherwise returns unsent text first", async () => {
  const events: SuggestedTaskStartRequest[] = [];
  const listener = (event: Event) => {
    events.push((event as CustomEvent<SuggestedTaskStartRequest>).detail);
    event.preventDefault();
  };
  testDom.window.addEventListener("orvlet:start-suggested-task", listener);
  let cloudCalls = 0;
  const onCloud = () => {
    cloudCalls += 1;
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    for (const phase of ["starting", "downloading", "paused"] as const) {
      await act(async () => root.render(<FirstModelCard setup={setup(phase)} onDone={() => {}} onCloud={onCloud} workspacePath="/tmp/project" />));
      assert.equal(document.querySelector('[data-testid="first-model-cloud"]'), null, `no cloud button while ${phase}`);
    }
    await setTextarea("Hold on to this");
    await click("first-model-queue");
    await act(async () => root.render(<FirstModelCard setup={setup("cancelled")} onDone={() => {}} onCloud={onCloud} workspacePath="/tmp/project" />));
    assert.equal(events.length, 0);
    await click("first-model-cloud");
    assert.equal(cloudCalls, 1);
    assert.deepEqual(events, [{ workspacePath: "/tmp/project", prompt: "Hold on to this", submit: false }]);
  } finally {
    await act(async () => root.unmount());
    testDom.window.removeEventListener("orvlet:start-suggested-task", listener);
  }
});

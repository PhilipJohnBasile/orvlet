import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";
import {
  describeSetupProfile,
  describeSetupProfileSize,
  SETUP_PROFILES,
  setupProfile,
  setupProfileSizeMB,
} from "../src/onboarding/onboardingSetupProfile.js";
import { WelcomeCard } from "../src/onboarding/WelcomeCard.js";
import { TrainInstallProfileView } from "../src/settings/model-library/TrainInstallProfileCard.js";

test("chat only adds nothing; chat and training shows the pinned training set size", () => {
  assert.deepEqual(SETUP_PROFILES.map((profile) => profile.id), ["chat", "chat-training"]);
  const chat = setupProfile(undefined);
  assert.equal(chat.id, "chat");
  assert.equal(chat.componentsBytes, 0);
  assert.equal(describeSetupProfileSize(chat), "No extra components");
  const training = setupProfile("chat-training");
  assert.ok(training.componentsBytes > 300 * 1024 ** 2);
  assert.ok(setupProfileSizeMB(training) >= 324);
  assert.match(describeSetupProfileSize(training), /^About 3\d\d MB of training components$/);
  assert.match(describeSetupProfile(chat), /chat only/);
  assert.match(describeSetupProfile(training), /includes training/);
  assert.equal(setupProfile("something-else").id, "chat", "an invalid stored value reads as chat only");
});

async function renderWelcome(element: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    container,
    byTestId: (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("the welcome card offers no setup profile and keeps one primary action outside More options", async () => {
  const calls: string[] = [];
  const view = await renderWelcome(
    <WelcomeCard
      onContinue={() => calls.push("continue")}
      onImport={() => calls.push("import")}
      onApiKey={() => calls.push("api-key")}
      onSetupAgents={() => calls.push("setup-agents")}
      onTailor={() => calls.push("tailor")}
    />,
  );
  try {
    assert.equal(view.byTestId("welcome-setup-profile"), null, "the profile choice lives only on the Train card");
    assert.equal(view.container.querySelector('input[type="radio"]'), null);
    assert.doesNotMatch(view.container.textContent!, /Chat and training|setup profile/iu);
    assert.match(view.byTestId("welcome-privacy-line")!.textContent!, /runs on this Mac.*There is no telemetry\./u);
    assert.match(view.byTestId("welcome-training-note")!.textContent!, /Training tools can be added later in Models\./u);
    assert.equal(view.container.innerHTML.includes("shadow-lg"), false, "the icon has no drop shadow");

    const trigger = view.byTestId("welcome-more-options")!;
    const actions = [...view.container.querySelectorAll("button")].filter((button) => button !== trigger);
    assert.deepEqual(actions.map((button) => button.textContent?.trim()), ["Get started"], "one primary button outside the disclosure");
    assert.equal(actions[0]!.getAttribute("data-testid"), "welcome-continue");
    assert.equal(trigger.getAttribute("aria-expanded"), "false", "More options starts closed");
    for (const id of ["welcome-setup-agents", "welcome-import", "welcome-tailor", "welcome-api-key"]) {
      assert.equal(view.byTestId(id), null, `${id} is hidden until More options opens`);
    }

    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const rows: Array<[string, string, string]> = [
      ["welcome-setup-agents", "Set up agents and projects", "setup-agents"],
      ["welcome-import", "Bring in chats from other agents", "import"],
      ["welcome-tailor", "Tailor Orvlet to how I work", "tailor"],
      ["welcome-api-key", "Use an API key", "api-key"],
    ];
    for (const [id, label, call] of rows) {
      const row = view.byTestId(id);
      assert.ok(row, `${id} is shown under More options`);
      assert.equal(row.textContent?.trim(), label);
      assert.ok(view.byTestId("welcome-more-options-list")!.contains(row), `${id} sits inside the disclosure`);
      await act(async () => row.click());
      assert.equal(calls.at(-1), call, `${id} calls its handler`);
    }
    await act(async () => view.byTestId("welcome-continue")!.click());
    assert.equal(calls.at(-1), "continue");
  } finally {
    await view.cleanup();
  }
});

test("the welcome card omits optional rows without handlers and the training note where training cannot run", async () => {
  const view = await renderWelcome(
    <WelcomeCard onContinue={() => {}} onImport={() => {}} onApiKey={() => {}} trainingAvailable={false} />,
  );
  try {
    assert.equal(view.byTestId("welcome-training-note"), null, "no training claim in a host without local training");
    assert.doesNotMatch(view.container.textContent!, /Training tools/u);
    await act(async () => view.byTestId("welcome-more-options")!.click());
    assert.equal(view.byTestId("welcome-setup-agents"), null);
    assert.equal(view.byTestId("welcome-tailor"), null);
    assert.ok(view.byTestId("welcome-import"));
    assert.ok(view.byTestId("welcome-api-key"));
  } finally {
    await view.cleanup();
  }
});

test("the Train install profile card shows both profiles with sizes and switches", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const picked: string[] = [];
  try {
    await act(async () =>
      root.render(<TrainInstallProfileView current={setupProfile("chat")} choose={(id) => picked.push(id)} />),
    );
    const card = container.querySelector('[data-testid="train-install-profile"]')!;
    assert.match(card.textContent!, /Install profile/);
    assert.match(card.textContent!, /This install is chat only/);
    assert.match(card.textContent!, /No extra components/);
    assert.match(card.textContent!, /About 3\d\d MB of training components/);
    const chat = container.querySelector('[data-testid="train-install-profile-chat"]') as HTMLInputElement;
    const training = container.querySelector('[data-testid="train-install-profile-chat-training"]') as HTMLInputElement;
    assert.equal(chat.checked, true);
    await act(async () => training.click());
    assert.deepEqual(picked, ["chat-training"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

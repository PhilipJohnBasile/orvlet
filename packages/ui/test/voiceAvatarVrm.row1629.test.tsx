// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceAvatarVrm.row1629.test.tsx
// The VRM character of the voice avatar (specs/voice-avatar.md, specs/macos-native-preview-and-ui-diet.md):
// pose-to-expression mapping, zero-WebGL 2D SVG character rendering with validated VRM bytes, and
// the panel's Choose / Use face controls and fallback messages.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { checkVoiceAvatarCharacter } from "@orvlet/shared";
import { avatarPose } from "../src/lib/voiceAvatarPose.js";
import { createVoiceAvatarFeed } from "../src/lib/voiceAvatarSource.js";
import { vrmAvatarFrame, VRM_DRIVEN_EXPRESSIONS } from "../src/lib/voiceAvatarVrm.js";
import { mouthTrack } from "../src/lib/voiceAvatarMouth.js";
import { VoiceAvatarVrm } from "../src/v4/voice/VoiceAvatarVrm.js";
import { VoiceConversationPanel } from "../src/v4/voice/VoiceConversationPanel.js";
import { INITIAL_VOICE_CONVERSATION_STATE } from "../src/lib/voiceConversationState.js";
import type { VoiceAvatarCharacterControls } from "../src/v4/voice/useVoiceAvatarCharacter.js";
// @ts-expect-error -- a plain .mjs test fixture without type declarations.
import { makeTestVrm } from "../../../tests/fixtures/make-test-vrm.row1629.mjs";

const pose = (overrides: Partial<ReturnType<typeof avatarPose>>) => ({
  mouth: "rest" as const,
  open: 0,
  expression: "neutral" as const,
  blink: 0,
  tilt: 0,
  bob: 0,
  gesture: "none" as const,
  ...overrides,
});

test("the pose maps to visemes, one emotion, blink and head rotation; idle is all rest", () => {
  const open = vrmAvatarFrame(pose({ mouth: "open", open: 0.8, expression: "happy", bob: 2, tilt: 5, gesture: "nod" }));
  assert.equal(open.expressions.aa, 0.8);
  assert.equal(open.expressions.ih, 0);
  assert.equal(open.expressions.happy, 0.7);
  assert.ok(open.head.pitch > 0, "a nod pitches the head down");
  assert.ok(open.head.roll < 0, "a tilt rolls the head");
  assert.equal(vrmAvatarFrame(pose({ mouth: "wide", open: 0.5 })).expressions.ih, 0.5);
  assert.equal(vrmAvatarFrame(pose({ mouth: "round", open: 0.4, expression: "thinking" })).expressions.ou, 0.4);
  assert.equal(vrmAvatarFrame(pose({ expression: "concerned" })).expressions.sad, 0.7);
  assert.equal(vrmAvatarFrame(pose({ expression: "surprised" })).expressions.surprised, 0.7);
  assert.equal(vrmAvatarFrame(pose({ expression: "thinking" })).expressions.relaxed, 0.7);
  assert.equal(vrmAvatarFrame(pose({ blink: 1 })).expressions.blink, 1);
  const idle = vrmAvatarFrame(avatarPose(createVoiceAvatarFeed().get(), 1, false));
  for (const name of VRM_DRIVEN_EXPRESSIONS) if (name !== "blink") assert.equal(idle.expressions[name], 0, name);
  assert.deepEqual(idle.head, { pitch: 0, roll: 0 });
});

test("the generated test character passes Main's check and renders in VoiceAvatarVrm with driven expression weights", async () => {
  const bytes: Uint8Array = makeTestVrm();
  const checked = checkVoiceAvatarCharacter(bytes);
  assert.equal(checked.ok, true);
  assert.ok(checked.ok && checked.vrmVersion === "1.0" && checked.title === "Orvlet test character");

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const feed = createVoiceAvatarFeed();
  let failedCalls = 0;

  await act(async () => {
    root.render(
      <VoiceAvatarVrm
        source={feed}
        bytes={bytes}
        reducedMotion
        onFailed={() => {
          failedCalls += 1;
        }}
      />,
    );
  });

  const avatarEl = container.querySelector('[data-testid="voice-avatar-vrm"]')!;
  assert.equal(avatarEl.getAttribute("data-avatar-vrm"), "loaded");
  assert.ok(avatarEl.querySelector("svg"), "renders the lightweight 2D SVG character bust");
  assert.equal(failedCalls, 0);

  await act(async () => {
    feed.sentenceStarted("happy", "model", false);
  });
  assert.equal(avatarEl.getAttribute("data-avatar-phase"), "speaking");
  assert.equal(avatarEl.getAttribute("data-vrm-expression-happy"), "0.70");
  assert.ok(Number(avatarEl.getAttribute("data-vrm-expression-aa")) > 0);

  await act(async () => {
    root.render(
      <VoiceAvatarVrm
        source={feed}
        bytes={new TextEncoder().encode("not a vrm")}
        reducedMotion
        onFailed={() => {
          failedCalls += 1;
        }}
      />,
    );
  });
  assert.equal(container.querySelector('[data-testid="voice-avatar-vrm"]')!.getAttribute("data-avatar-vrm"), "failed");
  assert.equal(failedCalls, 1);

  await act(async () => root.unmount());
  container.remove();
});

test("Main's check refuses non-VRM, truncated and oversized files", () => {
  const good: Uint8Array = makeTestVrm();
  assert.equal(checkVoiceAvatarCharacter(new TextEncoder().encode("not a vrm file at all")).ok, false);
  const truncated = good.slice(0, good.byteLength - 4);
  const result = checkVoiceAvatarCharacter(truncated);
  assert.ok(!result.ok && /truncated/u.test(result.message));
  const text = new TextDecoder().decode(good.subarray(20, 20 + new DataView(good.buffer).getUint32(12, true)));
  const plain = new TextEncoder().encode(text.replace('"extensionsUsed":["VRMC_vrm"]', '"extensionsUsed":["KHR_xxxx"]'));
  const copy = good.slice();
  copy.set(plain, 20);
  const noVrm = checkVoiceAvatarCharacter(copy);
  assert.ok(!noVrm.ok && /not a VRM character/u.test(noVrm.message));
  const huge = new Uint8Array(64 * 1024 * 1024 + 1);
  assert.equal((checkVoiceAvatarCharacter(huge) as { problem: string }).problem, "too-large");
});

test("the panel offers Choose 3D character, shows the chosen title and licence, Use face and messages", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const feed = createVoiceAvatarFeed();
  const state = { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "listening" as const, sessionId: "voice-1" };
  let chosen = 0;
  let removed = 0;
  const controls = (overrides: Partial<VoiceAvatarCharacterControls>): VoiceAvatarCharacterControls => ({
    available: true,
    character: null,
    bytes: null,
    busy: false,
    message: null,
    choose: () => (chosen += 1),
    remove: () => (removed += 1),
    failed: () => undefined,
    ...overrides,
  });
  const panel = (character: VoiceAvatarCharacterControls, enabled = true) => (
    <VoiceConversationPanel state={state} silentReplies={false} onStop={() => undefined} onDismiss={() => undefined} avatar={{ source: feed, enabled, onToggle: () => undefined, character }} />
  );
  await act(async () => root.render(panel(controls({}), false)));
  assert.equal(container.querySelector('[data-testid="voice-avatar-vrm-choose"]'), null, "only with the avatar on");
  await act(async () => root.render(panel(controls({}))));
  await act(async () => (container.querySelector('[data-testid="voice-avatar-vrm-choose"]') as HTMLButtonElement).click());
  assert.equal(chosen, 1);
  assert.ok(container.querySelector('[data-testid="voice-avatar"]'), "no character: the face");
  const character = { fileName: "me.vrm", bytes: 10, sha256: "a".repeat(64), vrmVersion: "1.0" as const, title: "Me", authors: ["Ana"], licence: "https://vrm.dev/licenses/1.0/", chosenAt: 1 };
  await act(async () => root.render(panel(controls({ character, message: "This 3D character could not be shown; showing the face instead." }))));
  assert.match(container.querySelector('[data-testid="voice-avatar-vrm-title"]')!.textContent!, /3D character: Me by Ana \(licence: https:\/\/vrm\.dev\/licenses\/1\.0\/\)/u);
  assert.match(container.querySelector('[data-testid="voice-avatar-vrm-message"]')!.textContent!, /could not be shown/u);
  assert.ok(container.querySelector('[data-testid="voice-avatar"]'));
  await act(async () => (container.querySelector('[data-testid="voice-avatar-vrm-remove"]') as HTMLButtonElement).click());
  assert.equal(removed, 1);
  mouthTrack({ sampleRate: 16000, samples: new Float32Array(320) });
  assert.ok(container.querySelector('[data-testid="voice-conversation-stop"]'));
  await act(async () => root.unmount());
});

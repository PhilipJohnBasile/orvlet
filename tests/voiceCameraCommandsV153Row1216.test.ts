// Run with: pnpm exec tsx --test tests/voiceCameraCommandsV153Row1216.test.ts
// Row 1216: Main's camera start/stop commands bind the lease to the window that owns voice mode.
import assert from "node:assert/strict";
import test from "node:test";
import { createVoiceCameraCommands } from "../packages/desktop/src/main/voice/voiceCameraAccessV153Row1216.ts";
import {
  hasVoiceCameraLease,
  grantVoiceCameraLease,
  revokeVoiceCameraLease,
} from "../packages/desktop/src/main/voice/voiceCameraPermissionsV153Row1216.ts";
import { resolveVoiceTestCameraStatus } from "../packages/desktop/src/main/voice/voiceTestMode.ts";

function commands(owner: { id: number; session: string } | null, status: "granted" | "not-determined" | "denied" = "granted") {
  const asked: number[] = [];
  return {
    asked,
    api: createVoiceCameraCommands({
      ownsActiveConversation: async (ownerId, sessionId) => owner?.id === ownerId && owner.session === sessionId,
      getAccessStatus: () => status,
      askForAccess: async () => {
        asked.push(1);
        return true;
      },
      grant: grantVoiceCameraLease,
      revoke: revokeVoiceCameraLease,
    }),
  };
}

test("only the owner of the active voice session gets a lease, and stop revokes exactly it", async () => {
  const owner = { id: 41, session: "voice-a" };
  const { api } = commands(owner);
  assert.equal((await api.start(42, "voice-a")).ok, false, "another window is refused");
  assert.equal(hasVoiceCameraLease(42), false);
  assert.equal((await api.start(41, "voice-stale")).ok, false, "a stale session is refused");
  assert.deepEqual(await api.start(41, "voice-a"), { ok: true });
  assert.equal(hasVoiceCameraLease(41, "voice-a"), true);
  api.stop(41, "voice-old");
  assert.equal(hasVoiceCameraLease(41, "voice-a"), true, "a stale stop keeps the current lease");
  api.stop(41, "voice-a");
  assert.equal(hasVoiceCameraLease(41), false);
});

test("voice mode that ends during the OS prompt gets no lease", async () => {
  const owner: { id: number; session: string } | null = { id: 51, session: "voice-b" };
  let current: typeof owner | null = owner;
  const api = createVoiceCameraCommands({
    ownsActiveConversation: async (ownerId, sessionId) => current?.id === ownerId && current.session === sessionId,
    getAccessStatus: () => "not-determined",
    askForAccess: async () => {
      current = null;
      return true;
    },
    grant: grantVoiceCameraLease,
    revoke: revokeVoiceCameraLease,
  });
  const result = await api.start(51, "voice-b");
  assert.equal(result.ok, false);
  assert.equal(hasVoiceCameraLease(51), false);
});

test("denied OS access leaves no lease", async () => {
  const { api, asked } = commands({ id: 61, session: "voice-c" }, "denied");
  const result = await api.start(61, "voice-c");
  assert.equal(result.ok, false);
  assert.equal(asked.length, 0);
  assert.equal(hasVoiceCameraLease(61), false);
});

test("the test camera status is honored only by an unpackaged voice test run", () => {
  const env = { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/a.wav", ORVLET_VOICE_TEST_CAMERA: "granted" };
  assert.equal(resolveVoiceTestCameraStatus({ isPackaged: false, env }), "granted");
  assert.equal(resolveVoiceTestCameraStatus({ isPackaged: true, env }), null);
  assert.equal(resolveVoiceTestCameraStatus({ isPackaged: false, env: { ORVLET_VOICE_TEST_CAMERA: "granted" } }), null);
  assert.equal(resolveVoiceTestCameraStatus({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_CAMERA: "yes" } }), null);
});

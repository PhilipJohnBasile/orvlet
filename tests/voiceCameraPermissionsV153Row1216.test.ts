import assert from "node:assert/strict";
import test from "node:test";
import {
  grantVoiceCameraLease,
  hasVoiceCameraLease,
  revokeVoiceCameraLease,
} from "../packages/desktop/src/main/voice/voiceCameraPermissionsV153Row1216.ts";

test("camera access is bound to one window and the active voice session", () => {
  grantVoiceCameraLease(101, "voice-session-1");
  assert.equal(hasVoiceCameraLease(101), true);
  assert.equal(hasVoiceCameraLease(101, "voice-session-1"), true);
  assert.equal(hasVoiceCameraLease(102, "voice-session-1"), false);
  assert.equal(hasVoiceCameraLease(101, "stale-session"), false);
  revokeVoiceCameraLease(101);
});

test("a stale stop cannot revoke a newer lease held by the same window", () => {
  grantVoiceCameraLease(101, "voice-session-old");
  grantVoiceCameraLease(101, "voice-session-new");
  revokeVoiceCameraLease(101, "voice-session-old");
  assert.equal(hasVoiceCameraLease(101, "voice-session-new"), true);
  revokeVoiceCameraLease(101, "voice-session-new");
  assert.equal(hasVoiceCameraLease(101), false);
});

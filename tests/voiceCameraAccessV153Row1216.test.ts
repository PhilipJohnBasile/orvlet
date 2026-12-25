import assert from "node:assert/strict";
import test from "node:test";
import { authorizeVoiceCamera } from "../packages/desktop/src/main/voice/voiceCameraAccessV153Row1216.ts";

test("only an active voice owner can request camera access, and a pending OS prompt is revalidated", async () => {
  let active = false;
  let prompts = 0;
  let grants = 0;
  const refused = await authorizeVoiceCamera({
    isActiveVoiceSession: () => active,
    getAccessStatus: () => "not-determined",
    askForAccess: async () => {
      prompts += 1;
      return true;
    },
    grant: () => (grants += 1),
  });
  assert.equal(refused.ok, false);
  assert.equal(prompts, 0);
  assert.equal(grants, 0);

  active = true;
  let resolvePermission!: (granted: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    resolvePermission = resolve;
  });
  const request = authorizeVoiceCamera({
    isActiveVoiceSession: () => active,
    getAccessStatus: () => "not-determined",
    askForAccess: () => {
      prompts += 1;
      return pending;
    },
    grant: () => (grants += 1),
  });
  active = false;
  resolvePermission(true);
  const stale = await request;
  assert.equal(stale.ok, false);
  if (stale.ok) throw new Error("stale voice camera request unexpectedly succeeded");
  assert.equal(stale.code, "session_ended");
  assert.equal(prompts, 1);
  assert.equal(grants, 0);
});

test("only a granted Camera result creates a lease; denied, restricted and unknown states fail closed", async () => {
  let grants = 0;
  const options = {
    isActiveVoiceSession: () => true,
    askForAccess: async () => true,
    grant: () => (grants += 1),
  };
  assert.deepEqual(await authorizeVoiceCamera({ ...options, getAccessStatus: () => "granted" }), {
    ok: true,
  });
  assert.equal(grants, 1);
  for (const status of ["denied", "restricted"] as const) {
    const result = await authorizeVoiceCamera({ ...options, getAccessStatus: () => status });
    assert.equal(result.ok, false);
    assert.equal(result.code, "permission_denied");
  }
  const unknown = await authorizeVoiceCamera({ ...options, getAccessStatus: () => "unknown" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "not_supported");
  assert.equal(grants, 1);
});

test("a denied OS prompt and a status lookup error never create a camera lease", async () => {
  let grants = 0;
  const base = {
    isActiveVoiceSession: () => true,
    getAccessStatus: () => "not-determined" as const,
    grant: () => (grants += 1),
  };
  const denied = await authorizeVoiceCamera({ ...base, askForAccess: async () => false });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "permission_denied");
  const unavailable = await authorizeVoiceCamera({
    ...base,
    getAccessStatus: () => {
      throw new Error("unavailable");
    },
    askForAccess: async () => true,
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "not_supported");
  assert.equal(grants, 0);
});

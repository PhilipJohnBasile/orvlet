// Run with: pnpm exec tsx --test tests/power-resume-forwarding.test.ts
// specs/interrupted-turns.md, "Sleep": Main remembers when the Mac slept and tells every window's
// Local Host when it wakes; the message is runtime-validated on the Host side, and the agent's
// request parameters are bounded. No real power event is involved (never sleeps the Mac).
import assert from "node:assert/strict";
import test from "node:test";
import { hostIncomingMessageSchema } from "../packages/shared/src/validation.ts";
import {
  orvletWorkspacePowerResumedParamsSchema,
  orvletWorkspacePowerResumedResultSchema,
} from "../packages/shared/src/orvlet-protocol/index.ts";
import { createPowerResumeForwarder } from "../packages/desktop/src/main/desktopPowerResume.ts";
import { parsePowerResumedParams } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/turn-interruption-host.ts";

test("a wake after a suspend is posted to every host with both times; a failing host does not stop the rest", () => {
  let now = 1_000;
  const received: unknown[][] = [[], [], []];
  const failures: unknown[] = [];
  const hosts = [
    { postMessage: (message: unknown) => void received[0]!.push(message) },
    {
      postMessage: () => {
        throw new Error("host exiting");
      },
    },
    { postMessage: (message: unknown) => void received[2]!.push(message) },
  ];
  const forwarder = createPowerResumeForwarder({ listHosts: () => hosts, now: () => now, onPostFailed: (error) => failures.push(error) });
  forwarder.onSuspend();
  now = 61_000;
  const message = forwarder.onResume();
  assert.deepEqual(message, { type: "power-resumed", resumedAtMs: 61_000, suspendedAtMs: 1_000 });
  assert.deepEqual(received[0], [message]);
  assert.deepEqual(received[2], [message]);
  assert.equal(failures.length, 1);
  assert.equal(hostIncomingMessageSchema.safeParse(message).success, true);

  // A second wake without a new suspend carries no suspend time.
  now = 70_000;
  assert.deepEqual(forwarder.onResume(), { type: "power-resumed", resumedAtMs: 70_000 });
});

test("without hosts nothing is posted", () => {
  const forwarder = createPowerResumeForwarder({ listHosts: () => [], now: () => 5 });
  assert.equal(forwarder.onResume(), null);
});

test("the host message and the agent request are validated", () => {
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "power-resumed", resumedAtMs: -1 }).success, false);
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "power-resumed", resumedAtMs: 1, extra: true }).success, false);
  assert.equal(orvletWorkspacePowerResumedParamsSchema.safeParse({ resumedAtMs: 5, graceMs: 500 }).success, false);
  assert.equal(orvletWorkspacePowerResumedResultSchema.safeParse({ watchedSessionIds: ["s"] }).success, true);
  // The agent clamps the grace period and tolerates missing fields.
  assert.deepEqual(parsePowerResumedParams({ resumedAtMs: 10, graceMs: 999_999 }), { resumedAtMs: 10, graceMs: 120_000 });
  assert.deepEqual(parsePowerResumedParams({ resumedAtMs: 10, suspendedAtMs: 4, graceMs: 10 }), {
    resumedAtMs: 10,
    suspendedAtMs: 4,
    graceMs: 1_000,
  });
  assert.equal(typeof parsePowerResumedParams(null).resumedAtMs, "number");
});

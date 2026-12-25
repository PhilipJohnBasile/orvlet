// Row 2809 (specs/model-studio-background-row2809.md): the user's presence pauses a running fine-tune and releasing it
// resumes the same job; the engine's battery/thermal policy still applies; a new job cannot start while the user is active.
import assert from "node:assert/strict";
import test from "node:test";
import { createTrainingPowerPolicy } from "../packages/desktop/src/main/training/trainingPowerPolicy.ts";
import { userIsActive } from "../packages/shared/src/train-and-export/studioBackgroundRow2809.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("userIsActive needs idle-only on and an idle reading below the threshold", () => {
  const on = { idleOnly: true, idleSeconds: 120 };
  assert.equal(userIsActive(on, 5), true);
  assert.equal(userIsActive(on, 120), false);
  assert.equal(userIsActive(on, undefined), false);
  assert.equal(userIsActive({ ...on, idleOnly: false }, 0), false);
});

test("activity pauses the running job; idleness resumes it; the engine policy still pauses on its own", async () => {
  const job: { id: string; kind: "train"; state: string; baseModel: string } = { id: "j1", kind: "train", state: "running", baseModel: "m" };
  const calls: string[] = [];
  const store = {
    load: async () => {},
    active: () => (job.state === "running" ? job : undefined),
    get: (id: string) => (id === job.id ? job : undefined),
  };
  const runner = {
    pause: (id: string) => { calls.push(`pause:${id}`); job.state = "paused"; },
    apply: (_id: string, event: { command: string }) => { calls.push(`apply:${event.command}`); job.state = "queued"; return job; },
    runTraining: async () => { calls.push("run"); job.state = "running"; },
  };
  const policy = createTrainingPowerPolicy(store as never, runner as never, async () => ({ path: "/m" }) as never, { warn() {} });
  try {
    policy.applyActivity(true);
    await wait(700);
    assert.deepEqual(calls, ["pause:j1"]);
    assert.match(policy.view(job as never).detail ?? "", /use the Mac/);
    assert.throws(() => policy.assertAllowed(), /only while you are away/);
    policy.applyActivity(false);
    await wait(700);
    assert.deepEqual(calls, ["pause:j1", "apply:resume", "run"]);
    assert.equal(job.state, "running");
    assert.doesNotThrow(() => policy.assertAllowed());

    // The engine's own policy pauses it too, and idleness alone does not release that.
    calls.length = 0;
    policy.apply({ backgroundPaused: true, reasons: ["battery"] });
    await wait(700);
    assert.deepEqual(calls, ["pause:j1"]);
    policy.applyActivity(true);
    policy.applyActivity(false);
    await wait(700);
    assert.deepEqual(calls, ["pause:j1"]);
  } finally {
    policy.dispose();
  }
});

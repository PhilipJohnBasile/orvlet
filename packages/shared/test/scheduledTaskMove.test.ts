// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/scheduledTaskMove.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import {
  describeScheduledTaskBackLink,
  validateScheduledTaskTargetMove,
} from "../src/scheduled-task-move.js";

test("validateScheduledTaskTargetMove moves between threads and preserves back-link", () => {
  const moved = validateScheduledTaskTargetMove({
    currentTargetTaskId: "task-alpha",
    nextTargetTaskId: "task-beta",
  });
  assert.deepEqual(moved, {
    ok: true,
    nextTargetTaskId: "task-beta",
    changed: true,
    previousTargetTaskId: "task-alpha",
  });

  const same = validateScheduledTaskTargetMove({
    currentTargetTaskId: "task-beta",
    nextTargetTaskId: "task-beta",
  });
  assert.deepEqual(same, {
    ok: true,
    nextTargetTaskId: "task-beta",
    changed: false,
    previousTargetTaskId: null,
  });

  const detached = validateScheduledTaskTargetMove({
    currentTargetTaskId: "task-beta",
    nextTargetTaskId: null,
  });
  assert.deepEqual(detached, {
    ok: true,
    nextTargetTaskId: null,
    changed: true,
    previousTargetTaskId: "task-beta",
  });
});

test("validateScheduledTaskTargetMove enforces single-thread invariants", () => {
  assert.equal(validateScheduledTaskTargetMove({ nextTargetTaskId: "   " }).ok, false);
  assert.equal(
    validateScheduledTaskTargetMove({ nextTargetTaskId: "task-1", hasRunnerTarget: true }).ok,
    false,
  );
  assert.equal(
    validateScheduledTaskTargetMove({ nextTargetTaskId: "task-1", isIdle: true }).ok,
    false,
  );
  assert.equal(
    validateScheduledTaskTargetMove({ nextTargetTaskId: "task-1", hasAgentProfile: true }).ok,
    false,
  );
  assert.equal(
    validateScheduledTaskTargetMove({ nextTargetTaskId: "task-1", hasExtraProjects: true }).ok,
    false,
  );
  assert.equal(
    validateScheduledTaskTargetMove({ nextTargetTaskId: "task-1", hasBaseBranch: true }).ok,
    false,
  );
});

test("describeScheduledTaskBackLink omits self-links and empty previous ids", () => {
  assert.equal(describeScheduledTaskBackLink({ targetTaskId: "t1" }), null);
  assert.equal(
    describeScheduledTaskBackLink({ targetTaskId: "t1", previousTargetTaskId: "t1" }),
    null,
  );
  assert.deepEqual(
    describeScheduledTaskBackLink({
      targetTaskId: "t2",
      previousTargetTaskId: "t1",
      targetTaskMovedAt: 1700000000000,
    }),
    { previousTargetTaskId: "t1", movedAt: 1700000000000 },
  );
});

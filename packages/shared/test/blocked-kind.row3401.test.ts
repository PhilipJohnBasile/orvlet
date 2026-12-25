// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3401: semantic `blockedKind` dialog descriptors — canonical kinds, Pi-style
// alias normalization, and fail-closed rejection of unknown kinds.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BLOCKED_DIALOG_KINDS,
  blockedDialogDescriptorSchema,
  createBlockedDialogDescriptor,
  normalizeBlockedKind,
} from "../src/cli-and-ops/terminal-osc7577-and-notices.js";

test("row 3401: every canonical blockedKind round-trips through the descriptor schema", () => {
  assert.ok(BLOCKED_DIALOG_KINDS.includes("question"));
  for (const kind of BLOCKED_DIALOG_KINDS) {
    const descriptor = createBlockedDialogDescriptor({
      blockedKind: kind,
      title: `Blocked on ${kind}`,
      detail: "Action needed before resuming.",
    });
    assert.equal(descriptor.blockedKind, kind);
    assert.equal(descriptor.canRetry, true);
  }
});

test("row 3401: Pi-style aliases normalize to canonical kinds", () => {
  assert.equal(normalizeBlockedKind("permission"), "approval");
  assert.equal(normalizeBlockedKind("login"), "credential");
  assert.equal(normalizeBlockedKind("question"), "question");
  assert.equal(normalizeBlockedKind("approval"), "approval");

  const permission = createBlockedDialogDescriptor({
    blockedKind: "permission",
    title: "Approve tool run",
    detail: "The agent is waiting for permission.",
  });
  assert.equal(permission.blockedKind, "approval");

  const login = blockedDialogDescriptorSchema.parse({
    blockedKind: "login",
    title: "Sign in",
    detail: "A credential is required.",
  });
  assert.equal(login.blockedKind, "credential");
});

test("row 3401: unknown or non-string blockedKind values fail closed", () => {
  for (const bad of ["Permission", "LOGIN", "unknown", "", 42, null, undefined, {}]) {
    assert.throws(() => normalizeBlockedKind(bad), /Unknown blockedKind/u);
    assert.throws(() =>
      createBlockedDialogDescriptor({ blockedKind: bad, title: "Blocked", detail: "Detail." }),
    );
  }
});

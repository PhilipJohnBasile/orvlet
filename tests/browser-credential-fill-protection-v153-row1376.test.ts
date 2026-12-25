import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserCredentialFillApproval,
  BrowserCredentialPageObservationGuard,
  browserCredentialFillOwner,
} from "../packages/desktop/src/main/browserView/browserCredentialFillProtectionV153Row1376.js";

const baseScope = {
  browserId: "iab:one",
  browserGeneration: 4,
  tabId: "browser:tab-a",
  sessionId: "task-a",
  workspaceKey: "local:/work/project",
  workspacePath: "/work/project",
  workspaceIdentity: "local:/work/project",
  documentId: "loader-a",
  origin: "https://accounts.example.test",
} as const;

test("credential fill approvals require a canonical HTTPS origin", () => {
  assert.throws(
    () =>
      BrowserCredentialFillApproval.create({
        requestId: "request-1",
        scope: { ...baseScope, origin: "http://accounts.example.test" },
        now: 100,
        lifetimeMs: 10_000,
      }),
    /canonical HTTPS origin/u,
  );
  assert.throws(
    () =>
      BrowserCredentialFillApproval.create({
        requestId: "request-long",
        scope: baseScope,
        now: 100,
        lifetimeMs: 30_001,
      }),
    /invalid/u,
  );
  assert.throws(
    () =>
      BrowserCredentialFillApproval.create({
        requestId: "request-1",
        scope: { ...baseScope, origin: "https://user:pass@accounts.example.test" },
        now: 100,
        lifetimeMs: 10_000,
      }),
    /canonical HTTPS origin/u,
  );
});

test("approval is bound to exact origin, document, tab, owner and one use", () => {
  const wrongOrigin = BrowserCredentialFillApproval.create({
    requestId: "request-2",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  assert.equal(
    wrongOrigin.approve({
      requestId: "request-2",
      approvedOrigin: "https://attacker.example.test",
      currentScope: baseScope,
      now: 200,
    }),
    false,
  );
  assert.equal(wrongOrigin.revocationReason, "navigation");

  const wrongDocument = BrowserCredentialFillApproval.create({
    requestId: "request-2a",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  assert.equal(
    wrongDocument.approve({
      requestId: "request-2a",
      approvedOrigin: baseScope.origin,
      currentScope: { ...baseScope, documentId: "loader-b" },
      now: 200,
    }),
    false,
  );
  assert.equal(wrongDocument.revocationReason, "navigation");

  const wrongOwner = BrowserCredentialFillApproval.create({
    requestId: "request-2b",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  assert.equal(
    wrongOwner.approve({
      requestId: "request-2b",
      approvedOrigin: baseScope.origin,
      currentScope: { ...baseScope, sessionId: "other-task" },
      now: 200,
    }),
    false,
  );
  assert.equal(wrongOwner.revocationReason, "owner-changed");

  const approval = BrowserCredentialFillApproval.create({
    requestId: "request-2c",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  assert.equal(
    approval.approve({
      requestId: "request-2c",
      approvedOrigin: baseScope.origin,
      currentScope: baseScope,
      now: 200,
    }),
    true,
  );
  assert.equal(
    approval.consume({
      requestId: "request-2c",
      currentScope: { ...baseScope, remoteSessionId: "other-remote-session" },
      now: 300,
    }),
    false,
  );
  assert.equal(approval.revocationReason, "owner-changed");

  const oneUse = BrowserCredentialFillApproval.create({
    requestId: "request-2d",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  assert.equal(
    oneUse.approve({
      requestId: "request-2d",
      approvedOrigin: baseScope.origin,
      currentScope: baseScope,
      now: 200,
    }),
    true,
  );
  assert.equal(oneUse.consume({ requestId: "request-2d", currentScope: baseScope, now: 300 }), true);
  assert.equal(oneUse.revocationReason, "consumed");
  assert.equal(oneUse.consume({ requestId: "request-2d", currentScope: baseScope, now: 301 }), false);
});

test("approval expires and lifecycle changes revoke it", () => {
  const expired = BrowserCredentialFillApproval.create({
    requestId: "request-3",
    scope: baseScope,
    now: 100,
    lifetimeMs: 20,
  });
  assert.equal(
    expired.approve({
      requestId: "request-3",
      approvedOrigin: baseScope.origin,
      currentScope: baseScope,
      now: 120,
    }),
    false,
  );
  assert.equal(expired.revocationReason, "expired");

  const navigated = BrowserCredentialFillApproval.create({
    requestId: "request-4",
    scope: baseScope,
    now: 100,
    lifetimeMs: 1_000,
  });
  navigated.invalidate("navigation");
  assert.equal(
    navigated.approve({
      requestId: "request-4",
      approvedOrigin: baseScope.origin,
      currentScope: baseScope,
      now: 200,
    }),
    false,
  );
  assert.equal(navigated.revocationReason, "navigation");
});

test("page observation remains hidden across navigation until human release", () => {
  const guard = new BrowserCredentialPageObservationGuard("request-5", browserCredentialFillOwner(baseScope));
  const afterRedirect = { ...baseScope, documentId: "loader-after-redirect", origin: "https://sso.example.test" };

  assert.equal(guard.canInspect(browserCredentialFillOwner(afterRedirect)), false);
  assert.equal(
    guard.releaseFromHuman({
      requestId: "request-5",
      currentOwner: browserCredentialFillOwner(afterRedirect),
      currentOrigin: "https://sso.example.test",
      displayedOrigin: "https://unexpected.example.test",
      userGesture: true,
    }),
    false,
  );
  assert.equal(
    guard.releaseFromHuman({
      requestId: "request-5",
      currentOwner: browserCredentialFillOwner(afterRedirect),
      currentOrigin: "https://sso.example.test/consent?state=redacted",
      displayedOrigin: "https://sso.example.test",
      userGesture: true,
    }),
    true,
  );
  assert.equal(guard.canInspect(browserCredentialFillOwner(afterRedirect)), true);
  assert.equal(
    guard.releaseFromHuman({
      requestId: "request-5",
      currentOwner: browserCredentialFillOwner(afterRedirect),
      currentOrigin: "https://sso.example.test",
      displayedOrigin: "https://sso.example.test",
      userGesture: true,
    }),
    false,
  );
});

test("page observation cannot move to another owner before human release", () => {
  const guard = new BrowserCredentialPageObservationGuard("request-6", browserCredentialFillOwner(baseScope));
  const otherOwner = browserCredentialFillOwner({ ...baseScope, sessionId: "task-b" });

  assert.equal(guard.canInspect(otherOwner), false);
  assert.equal(
    guard.releaseFromHuman({
      requestId: "request-6",
      currentOwner: otherOwner,
      currentOrigin: baseScope.origin,
      displayedOrigin: baseScope.origin,
      userGesture: true,
    }),
    false,
  );
  guard.revoke("tab-closed");
  assert.equal(guard.isActive, false);
  assert.equal(guard.canInspect(otherOwner), false);
});

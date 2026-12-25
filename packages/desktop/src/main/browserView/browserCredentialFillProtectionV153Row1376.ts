/**
 * Prototype state machine for the row 1376 browser credential request boundary.
 * This module is intentionally not wired into an existing caller until its integration paths are
 * granted and reviewed. It contains identity and lifecycle metadata only; credentials never enter
 * this module.
 */

export interface BrowserCredentialFillScope {
  browserId: string;
  browserGeneration: number;
  tabId: string;
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  documentId: string;
  origin: string;
}

export interface BrowserCredentialFillOwner {
  browserId: string;
  browserGeneration: number;
  tabId: string;
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export type CredentialFillRevocationReason =
  | "cancelled"
  | "expired"
  | "navigation"
  | "owner-changed"
  | "tab-closed"
  | "consumed";

export interface BrowserCredentialFillApprovalRequest {
  requestId: string;
  scope: BrowserCredentialFillScope;
  expiresAt: number;
}

const MAX_APPROVAL_LIFETIME_MS = 30_000;

function normalizedHttpsOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function sameOwner(left: BrowserCredentialFillOwner, right: BrowserCredentialFillOwner): boolean {
  return (
    left.browserId === right.browserId &&
    left.browserGeneration === right.browserGeneration &&
    left.tabId === right.tabId &&
    left.sessionId === right.sessionId &&
    left.workspaceKey === right.workspaceKey &&
    left.workspacePath === right.workspacePath &&
    left.workspaceIdentity === right.workspaceIdentity &&
    left.remoteSessionId === right.remoteSessionId
  );
}

function sameScope(left: BrowserCredentialFillScope, right: BrowserCredentialFillScope): boolean {
  return sameOwner(left, right) && left.documentId === right.documentId && left.origin === right.origin;
}

export function browserCredentialFillOwner(
  scope: BrowserCredentialFillScope,
): BrowserCredentialFillOwner {
  const {
    browserId,
    browserGeneration,
    tabId,
    sessionId,
    workspaceKey,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  } = scope;
  return {
    browserId,
    browserGeneration,
    tabId,
    sessionId,
    workspaceKey,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
}

/** A short-lived, exact-origin approval which authorizes one paste and never contains a secret. */
export class BrowserCredentialFillApproval {
  private approved = false;
  private revoked: CredentialFillRevocationReason | undefined;

  private constructor(readonly request: BrowserCredentialFillApprovalRequest) {}

  static create(input: {
    requestId: string;
    scope: BrowserCredentialFillScope;
    now: number;
    lifetimeMs: number;
  }): BrowserCredentialFillApproval {
    const origin = normalizedHttpsOrigin(input.scope.origin);
    if (!origin || origin !== input.scope.origin) {
      throw new Error("Credential fill requires a canonical HTTPS origin");
    }
    if (
      !input.requestId ||
      !Number.isFinite(input.now) ||
      !Number.isFinite(input.lifetimeMs) ||
      input.lifetimeMs <= 0 ||
      input.lifetimeMs > MAX_APPROVAL_LIFETIME_MS
    ) {
      throw new Error("Credential fill approval request is invalid");
    }
    return new BrowserCredentialFillApproval({
      requestId: input.requestId,
      scope: { ...input.scope },
      expiresAt: input.now + input.lifetimeMs,
    });
  }

  approve(input: {
    requestId: string;
    approvedOrigin: string;
    currentScope: BrowserCredentialFillScope;
    now: number;
  }): boolean {
    if (this.revoked || this.approved) return false;
    if (this.isExpired(input.now)) {
      this.revoke("expired");
      return false;
    }
    const approvedOrigin = normalizedHttpsOrigin(input.approvedOrigin);
    if (input.requestId !== this.request.requestId) return false;
    if (!sameOwner(input.currentScope, this.request.scope)) {
      this.revoke("owner-changed");
      return false;
    }
    if (
      approvedOrigin !== this.request.scope.origin ||
      !sameScope(input.currentScope, this.request.scope)
    ) {
      this.revoke("navigation");
      return false;
    }
    this.approved = true;
    return true;
  }

  consume(input: { requestId: string; currentScope: BrowserCredentialFillScope; now: number }): boolean {
    if (this.revoked || !this.approved || this.isExpired(input.now)) {
      if (this.isExpired(input.now)) this.revoke("expired");
      return false;
    }
    if (input.requestId !== this.request.requestId) return false;
    if (!sameOwner(input.currentScope, this.request.scope)) {
      this.revoke("owner-changed");
      return false;
    }
    if (!sameScope(input.currentScope, this.request.scope)) {
      this.revoke("navigation");
      return false;
    }
    this.revoke("consumed");
    return true;
  }

  invalidate(reason: Exclude<CredentialFillRevocationReason, "consumed">): void {
    this.revoke(reason);
  }

  get revocationReason(): CredentialFillRevocationReason | undefined {
    return this.revoked;
  }

  private isExpired(now: number): boolean {
    return !Number.isFinite(now) || now >= this.request.expiresAt;
  }

  private revoke(reason: CredentialFillRevocationReason): void {
    this.approved = false;
    this.revoked = reason;
  }
}

/**
 * Keeps page inspection closed for a credential sign-in until an explicit human Resume action.
 * Navigation changes the document but does not release access: an authentication response can
 * echo submitted data. The caller must destroy this guard with the owning tab or Host.
 */
export class BrowserCredentialPageObservationGuard {
  private active = true;

  constructor(readonly requestId: string, readonly owner: BrowserCredentialFillOwner) {}

  canInspect(currentOwner: BrowserCredentialFillOwner): boolean {
    if (!sameOwner(this.owner, currentOwner)) return false;
    return !this.active;
  }

  releaseFromHuman(input: {
    requestId: string;
    currentOwner: BrowserCredentialFillOwner;
    currentOrigin: string;
    displayedOrigin: string;
    userGesture: true;
  }): boolean {
    const currentOrigin = normalizedHttpsOrigin(input.currentOrigin);
    const displayedOrigin = normalizedHttpsOrigin(input.displayedOrigin);
    if (
      !this.active ||
      input.userGesture !== true ||
      input.requestId !== this.requestId ||
      !sameOwner(input.currentOwner, this.owner) ||
      !currentOrigin ||
      currentOrigin !== displayedOrigin
    ) {
      return false;
    }
    this.active = false;
    return true;
  }

  revoke(reason: "tab-closed"): void {
    if (reason === "tab-closed") this.active = false;
  }

  get isActive(): boolean {
    return this.active;
  }
}

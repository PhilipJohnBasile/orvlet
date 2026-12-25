// The single owner of remote MCP OAuth state (specs/remote-mcp-oauth.md): stateless public-client
// registration, pending approvals, one-time authorization codes, grants and their tokens. Every
// spend (approval request id, authorization code, refresh token) happens synchronously before any
// `await`, so two concurrent requests can never both succeed. Persistence is derived from this
// owner through the sealed store. Electron-free; time and randomness are injectable for tests.
import { MCP_ACCESS_MAX_LAUNCHED, MCP_ACCESS_READ_ONLY_GRANT, mcpAccessGrantSchema, type McpAccessGrant, type McpAccessMode } from "@orvlet/shared/mcp-access";
import { randomBytes } from "node:crypto";
import type { RemoteMcpPersistedState, RemoteMcpGrantRecord } from "./remoteMcpGrantStore.js";
import { registerRemoteMcpClient, resolveRemoteMcpClient } from "./remoteMcpClientRegistration.js";
import {
  ACCESS_PREFIX,
  MAX_RETIRED_REFRESH,
  PKCE_VALUE,
  REFRESH_PREFIX,
  REMOTE_MCP_ACCESS_TOKEN_TTL_MS,
  REMOTE_MCP_APPROVAL_TTL_MS,
  REMOTE_MCP_CODE_TTL_MS,
  REMOTE_MCP_GRANT_TTL_MS,
  REMOTE_MCP_MAX_GRANTS,
  REMOTE_MCP_MAX_PENDING_APPROVALS,
  REMOTE_MCP_SCOPE,
  appendQuery,
  parseToken,
  pkceS256,
  sameHex,
  sha256Hex,
  type PendingCode,
  type RemoteMcpApprovalResult,
  type RemoteMcpApprover,
  type RemoteMcpAuthorizedGrant,
  type RemoteMcpAuthorizeInput,
  type RemoteMcpAuthorizeResult,
  type RemoteMcpClient,
  type RemoteMcpGrantView,
  type RemoteMcpOAuthDeps,
  type RemoteMcpPendingApproval,
  type RemoteMcpRegistrationInput,
  type RemoteMcpRegistrationResult,
  type RemoteMcpTokenAnswer,
  type RemoteMcpTokenResult,
} from "./remoteMcpOAuthRules.js";

export * from "./remoteMcpOAuthRules.js";
export { registerRemoteMcpClient, resolveRemoteMcpClient } from "./remoteMcpClientRegistration.js";

export class RemoteMcpOAuth {
  private readonly random: (bytes: number) => Buffer;
  private registrationKey: Buffer;
  private grants = new Map<string, RemoteMcpGrantRecord>();
  private readonly pending = new Map<string, RemoteMcpPendingApproval>();
  private readonly codes = new Map<string, PendingCode>();
  /** Hashes of codes already spent, with the grant they produced (replay → revoke). */
  private readonly spentCodes = new Map<string, { grantId: string; expiresAt: number }>();
  private readonly signals = new Map<string, AbortController>();

  constructor(
    private readonly deps: RemoteMcpOAuthDeps,
    initial: RemoteMcpPersistedState | null,
  ) {
    this.random = deps.random ?? ((bytes) => randomBytes(bytes));
    if (initial) {
      this.registrationKey = Buffer.from(initial.registrationKey, "base64url");
      for (const grant of initial.grants) this.grants.set(grant.grantId, { ...grant, retiredRefreshHashes: [...grant.retiredRefreshHashes] });
    } else {
      this.registrationKey = this.random(32);
    }
  }

  /** The complete state to persist (token hashes only). */
  snapshot(): RemoteMcpPersistedState {
    return {
      registrationKey: this.registrationKey.toString("base64url"),
      grants: [...this.grants.values()].map((grant) => ({ ...grant, retiredRefreshHashes: [...grant.retiredRefreshHashes] })),
    };
  }

  private changed(): Promise<void> {
    this.deps.onChange?.();
    return this.deps.persist(this.snapshot());
  }

  private id(bytes: number): string {
    return this.random(bytes).toString("base64url");
  }

  // ── Registration ──

  register(input: RemoteMcpRegistrationInput): RemoteMcpRegistrationResult {
    return registerRemoteMcpClient(input, this.registrationKey, this.deps.now());
  }

  resolveClient(clientId: string | null | undefined): RemoteMcpClient | null {
    return resolveRemoteMcpClient(clientId, this.registrationKey);
  }

  // ── Authorization ──

  authorize(input: RemoteMcpAuthorizeInput, resource: string): RemoteMcpAuthorizeResult {
    const client = this.resolveClient(input.client_id);
    if (!client) return { kind: "page-error", message: "This MCP client is not registered with this Orvlet. Ask it to connect again." };
    const redirectUri = input.redirect_uri;
    // Exact, byte-for-byte match against the registered list; never a prefix or normalized match.
    if (typeof redirectUri !== "string" || !client.redirectUris.includes(redirectUri)) {
      return { kind: "page-error", message: "The return address this client asked for is not one it registered. Nothing was sent to it." };
    }
    const state = input.state;
    if (state !== null && state.length > 1024) {
      return { kind: "redirect-error", redirectUri, error: "invalid_request", description: "state is too long", state: null };
    }
    const fail = (error: string, description: string): RemoteMcpAuthorizeResult => ({ kind: "redirect-error", redirectUri, error, description, state });
    if (input.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
    if (input.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    if (!input.code_challenge || !PKCE_VALUE.test(input.code_challenge)) return fail("invalid_request", "code_challenge is missing or malformed.");
    if (input.scope !== null && input.scope.split(" ").some((scope) => scope !== "" && scope !== REMOTE_MCP_SCOPE)) {
      return fail("invalid_scope", "Only the mcp scope is offered.");
    }
    if (input.resource !== null && input.resource !== resource) return fail("invalid_target", "This server protects only its own /mcp resource.");
    const now = this.deps.now();
    this.dropExpired(now);
    while (this.pending.size >= REMOTE_MCP_MAX_PENDING_APPROVALS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const pending: RemoteMcpPendingApproval = {
      requestId: this.id(32),
      client,
      redirectUri,
      returnOrigin: new URL(redirectUri).origin,
      state,
      codeChallenge: input.code_challenge,
      resource,
      expiresAt: now + REMOTE_MCP_APPROVAL_TTL_MS,
    };
    this.pending.set(pending.requestId, pending);
    return { kind: "approval", pending };
  }

  /**
   * Spends the pending approval synchronously (one-time), then checks the proof. `proof` runs after
   * the spend, so a replayed or concurrent answer with the same request id is always refused.
   */
  async answer(
    requestId: unknown,
    decision: "approve" | "deny",
    proof: () => Promise<{ ok: true; approver: RemoteMcpApprover } | { ok: false; message: string }>,
  ): Promise<RemoteMcpApprovalResult> {
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(requestId)) {
      return { ok: false, reason: "unknownRequest", message: "This approval request is not known. Start again from the MCP client." };
    }
    const pending = this.pending.get(requestId);
    this.pending.delete(requestId);
    if (!pending) return { ok: false, reason: "unknownRequest", message: "This approval request was already answered or is not known. Start again from the MCP client." };
    const now = this.deps.now();
    if (pending.expiresAt <= now) return { ok: false, reason: "expired", message: "This approval request expired. Start again from the MCP client." };
    if (decision === "deny") {
      return {
        ok: false,
        reason: "proofRefused",
        message: "Access was denied.",
        redirectTo: appendQuery(pending.redirectUri, {
          error: "access_denied",
          error_description: "The user denied access.",
          state: pending.state,
          iss: new URL(pending.resource).origin,
        }),
      };
    }
    const checked = await proof();
    if (!checked.ok) return { ok: false, reason: "proofRefused", message: checked.message };
    await this.sweep();
    const approvedAt = this.deps.now();
    if (this.grants.size >= REMOTE_MCP_MAX_GRANTS) {
      return { ok: false, reason: "proofRefused", message: `At most ${REMOTE_MCP_MAX_GRANTS} MCP clients can be approved. Revoke one in Settings first.` };
    }
    const grantId = this.id(16);
    const grant: RemoteMcpGrantRecord = {
      grantId,
      clientId: pending.client.clientId,
      clientName: pending.client.clientName,
      redirectUri: pending.redirectUri,
      returnOrigin: pending.returnOrigin,
      resource: pending.resource,
      approvedBy: checked.approver,
      approvedAt,
      expiresAt: approvedAt + REMOTE_MCP_GRANT_TTL_MS,
      lastUsedAt: null,
      accessHash: null,
      accessExpiresAt: 0,
      refreshHash: null,
      retiredRefreshHashes: [],
      access: { ...MCP_ACCESS_READ_ONLY_GRANT, workspaces: [], launched: [] },
    };
    this.grants.set(grantId, grant);
    const code = this.id(32);
    const codeHash = sha256Hex(code);
    this.codes.set(codeHash, {
      codeHash,
      grantId,
      clientId: pending.client.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      resource: pending.resource,
      expiresAt: approvedAt + REMOTE_MCP_CODE_TTL_MS,
    });
    try {
      await this.changed();
    } catch (error) {
      // Nothing half-approved survives a failed save.
      this.grants.delete(grantId);
      this.codes.delete(codeHash);
      throw error;
    }
    return {
      ok: true,
      grantId,
      redirectTo: appendQuery(pending.redirectUri, {
        code,
        state: pending.state,
        iss: new URL(pending.resource).origin,
      }),
    };
  }

  // ── Tokens ──

  async exchangeCode(input: { code: unknown; clientId: unknown; redirectUri: unknown; codeVerifier: unknown; resource: unknown }, resource: string): Promise<RemoteMcpTokenResult> {
    const invalid = (description: string): RemoteMcpTokenResult => ({ ok: false, status: 400, error: "invalid_grant", description });
    if (typeof input.code !== "string" || input.code.length > 256) return { ok: false, status: 400, error: "invalid_request", description: "code is missing." };
    const codeHash = sha256Hex(input.code);
    const now = this.deps.now();
    const pending = this.codes.get(codeHash);
    // Spent before anything else: one presentation per code.
    this.codes.delete(codeHash);
    if (!pending) {
      const spent = this.spentCodes.get(codeHash);
      if (spent) {
        // Replay of a used code: the grant it produced may be compromised (OAuth 2.1 §4.1.3).
        this.spentCodes.delete(codeHash);
        await this.revoke(spent.grantId);
      }
      return invalid("The authorization code is not valid.");
    }
    this.spentCodes.set(codeHash, { grantId: pending.grantId, expiresAt: now + REMOTE_MCP_GRANT_TTL_MS });
    if (pending.expiresAt <= now) {
      await this.revoke(pending.grantId);
      return invalid("The authorization code expired.");
    }
    const grant = this.grants.get(pending.grantId);
    if (!grant || grant.expiresAt <= now) return invalid("The approval for this client ended.");
    if (input.clientId !== pending.clientId || input.redirectUri !== pending.redirectUri) {
      await this.revoke(pending.grantId);
      return invalid("client_id or redirect_uri does not match the authorization.");
    }
    if (typeof input.codeVerifier !== "string" || !PKCE_VALUE.test(input.codeVerifier) || pkceS256(input.codeVerifier) !== pending.codeChallenge) {
      await this.revoke(pending.grantId);
      return invalid("The PKCE code_verifier does not match.");
    }
    if (pending.resource !== resource || grant.resource !== resource ||
      (input.resource !== undefined && input.resource !== null && input.resource !== resource)) {
      await this.revoke(pending.grantId);
      return invalid("This server protects only its own /mcp resource.");
    }
    return { ok: true, answer: await this.issueTokens(grant, now) };
  }

  async refresh(input: { refreshToken: unknown; clientId: unknown; resource: unknown }, resource: string): Promise<RemoteMcpTokenResult> {
    const invalid = (description: string): RemoteMcpTokenResult => ({ ok: false, status: 400, error: "invalid_grant", description });
    if (typeof input.refreshToken !== "string") return { ok: false, status: 400, error: "invalid_request", description: "refresh_token is missing." };
    const parsed = parseToken(REFRESH_PREFIX, input.refreshToken);
    if (!parsed) return invalid("The refresh token is not valid.");
    const grant = this.grants.get(parsed.grantId);
    if (!grant) return invalid("The approval for this client ended.");
    const now = this.deps.now();
    const presented = sha256Hex(input.refreshToken);
    if (grant.retiredRefreshHashes.some((hash) => sameHex(hash, presented))) {
      // A rotated refresh token came back: someone else holds a copy. End the grant.
      await this.revoke(grant.grantId);
      return invalid("This refresh token was already used. The approval was ended; approve the client again.");
    }
    if (!grant.refreshHash || !sameHex(grant.refreshHash, presented)) return invalid("The refresh token is not valid.");
    if (input.clientId !== grant.clientId) return { ok: false, status: 401, error: "invalid_client", description: "client_id does not match." };
    if (grant.resource !== resource || (input.resource !== undefined && input.resource !== null && input.resource !== resource)) return invalid("This server protects only its own /mcp resource.");
    if (grant.expiresAt <= now) {
      await this.revoke(grant.grantId);
      return invalid("The 30-day approval expired. Approve the client again.");
    }
    return { ok: true, answer: await this.issueTokens(grant, now) };
  }

  private async issueTokens(grant: RemoteMcpGrantRecord, now: number): Promise<RemoteMcpTokenAnswer> {
    const access = `${ACCESS_PREFIX}.${grant.grantId}.${this.id(32)}`;
    const refresh = `${REFRESH_PREFIX}.${grant.grantId}.${this.id(32)}`;
    const accessExpiresAt = Math.min(now + REMOTE_MCP_ACCESS_TOKEN_TTL_MS, grant.expiresAt);
    const retired = grant.refreshHash ? [grant.refreshHash, ...grant.retiredRefreshHashes].slice(0, MAX_RETIRED_REFRESH) : grant.retiredRefreshHashes;
    const next: RemoteMcpGrantRecord = { ...grant, accessHash: sha256Hex(access), accessExpiresAt, refreshHash: sha256Hex(refresh), retiredRefreshHashes: retired, lastUsedAt: now };
    this.grants.set(grant.grantId, next);
    try {
      await this.changed();
    } catch (error) {
      // The client never receives these tokens; keep the grant as it was (unless it was revoked meanwhile).
      if (this.grants.get(grant.grantId) === next) this.grants.set(grant.grantId, grant);
      throw error;
    }
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
      refresh_token: refresh,
      scope: REMOTE_MCP_SCOPE,
    };
  }

  /** The live grant an access token belongs to, checked now; null for anything else. */
  authorizeAccess(authorization: string | undefined, resource: string): RemoteMcpAuthorizedGrant | null {
    const match = /^Bearer ([A-Za-z0-9._-]{1,200})$/u.exec(authorization?.trim() ?? "");
    if (!match?.[1]) return null;
    const parsed = parseToken(ACCESS_PREFIX, match[1]);
    if (!parsed) return null;
    const grant = this.grants.get(parsed.grantId);
    if (!grant || !grant.accessHash || !sameHex(grant.accessHash, sha256Hex(match[1]))) return null;
    const now = this.deps.now();
    if (grant.accessExpiresAt <= now || grant.expiresAt <= now || grant.resource !== resource) return null;
    let controller = this.signals.get(grant.grantId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.signals.set(grant.grantId, controller);
    }
    this.grants.set(grant.grantId, { ...grant, lastUsedAt: now });
    return { grantId: grant.grantId, clientName: grant.clientName, expiresAt: grant.expiresAt, accessExpiresAt: grant.accessExpiresAt, signal: controller.signal };
  }

  accessTimeRemaining(expiresAt: number): number {
    return Math.max(0, expiresAt - this.deps.now());
  }

  /** Re-checks a grant at the moment a call runs (revocation and expiry are immediate). */
  isLive(grantId: string): boolean {
    const grant = this.grants.get(grantId);
    return grant !== undefined && grant.expiresAt > this.deps.now();
  }

  /** RFC 7009: a token of a grant ends that grant. Unknown tokens are ignored. */
  async revokeToken(token: unknown): Promise<void> {
    if (typeof token !== "string") return;
    const parsed = parseToken(ACCESS_PREFIX, token) ?? parseToken(REFRESH_PREFIX, token);
    if (!parsed) return;
    const grant = this.grants.get(parsed.grantId);
    if (!grant) return;
    const hash = sha256Hex(token);
    if ((grant.accessHash && sameHex(grant.accessHash, hash)) || (grant.refreshHash && sameHex(grant.refreshHash, hash))) {
      await this.revoke(grant.grantId);
    }
  }

  /** Removes the grant synchronously, aborts its in-flight calls, then persists. */
  async revoke(grantId: string): Promise<boolean> {
    const existed = this.grants.delete(grantId);
    for (const [hash, code] of this.codes) if (code.grantId === grantId) this.codes.delete(hash);
    const controller = this.signals.get(grantId);
    this.signals.delete(grantId);
    controller?.abort(new Error("The MCP client was revoked."));
    if (existed) await this.changed();
    return existed;
  }

  /** Expired grants are removed (they can only be approved again). */
  async sweep(): Promise<void> {
    const now = this.deps.now();
    this.dropExpired(now);
    const expired = [...this.grants.values()].filter((grant) => grant.expiresAt <= now).map((grant) => grant.grantId);
    for (const grantId of expired) await this.revoke(grantId);
  }

  private dropExpired(now: number): void {
    for (const [id, pending] of this.pending) if (pending.expiresAt <= now) this.pending.delete(id);
    for (const [hash, code] of this.codes) if (code.expiresAt <= now) this.codes.delete(hash);
    for (const [hash, spent] of this.spentCodes) if (spent.expiresAt <= now) this.spentCodes.delete(hash);
  }

  /** Ends every request of every grant (remote control turned off); grants stay. */
  abortAll(): void {
    for (const controller of this.signals.values()) controller.abort(new Error("Remote control was turned off."));
    this.signals.clear();
    this.pending.clear();
    this.codes.clear();
  }

  listGrants(): RemoteMcpGrantView[] {
    const now = this.deps.now();
    return [...this.grants.values()]
      .filter((grant) => grant.expiresAt > now)
      .sort((left, right) => right.approvedAt - left.approvedAt)
      .map((grant) => ({
        grantId: grant.grantId,
        clientName: grant.clientName,
        clientId: grant.clientId,
        redirectUri: grant.redirectUri,
        returnOrigin: grant.returnOrigin,
        approvedBy: grant.approvedBy,
        approvedAt: grant.approvedAt,
        expiresAt: grant.expiresAt,
        lastUsedAt: grant.lastUsedAt,
        access: grant.access,
      }));
  }

  /** The grant's mode and scope now (re-read at every call, so a downgrade in Settings applies at once). */
  accessOf(grantId: string): McpAccessGrant | null {
    const grant = this.grants.get(grantId);
    return grant && grant.expiresAt > this.deps.now() ? grant.access : null;
  }

  /** The user chose a mode and scope in Settings. `launched` is kept. Rolls back when the save fails. */
  async setAccess(grantId: string, next: { mode: McpAccessMode; workspaces: readonly string[] }): Promise<boolean> {
    const grant = this.grants.get(grantId);
    if (!grant) return false;
    const access = mcpAccessGrantSchema.parse({ mode: next.mode, workspaces: [...new Set(next.workspaces)], launched: grant.access.launched });
    this.grants.set(grantId, { ...grant, access });
    if (JSON.stringify([...grant.access.workspaces].sort()) !== JSON.stringify([...access.workspaces].sort())) {
      const controller = this.signals.get(grantId);
      this.signals.delete(grantId);
      controller?.abort(new Error("The MCP client's workspace scope changed."));
    }
    try {
      await this.changed();
    } catch (error) {
      if (this.grants.get(grantId)?.access === access) this.grants.set(grantId, grant);
      throw error;
    }
    return true;
  }

  /** A task this grant started joins its scope. Best effort: a failed save only loses the memory of it. */
  async recordLaunched(grantId: string, taskId: string): Promise<void> {
    const grant = this.grants.get(grantId);
    if (!grant || grant.access.launched.includes(taskId)) return;
    const launched = [...grant.access.launched, taskId].slice(-MCP_ACCESS_MAX_LAUNCHED);
    this.grants.set(grantId, { ...grant, access: { ...grant.access, launched } });
    await this.changed().catch(() => undefined);
  }
}

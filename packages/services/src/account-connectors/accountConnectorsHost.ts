// The Local Host's account connector executor (specs/account-connectors.md, "Ownership",
// "Operations", "Failure semantics"): one `AccountRead` / `AccountWrite` call at a time against a
// Microsoft 365 or Google account of the task's own project. Access tokens live only here, in
// memory; a refresh answered `invalid_grant` deletes the refresh token and fails closed.
import { createHash } from "node:crypto";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  accountSecretTransitionConflictMessage,
  hasCoherentSignedInOAuthGrant,
  oauthGrantConflictMessage,
  oauthRevisionSecretMaterial,
  withOAuthTransitionLock,
} from "@orvlet/shared/node";
import {
  ACCOUNT_OPERATION_KINDS,
  orvletAccountConnectorRequestParamsSchema,
  type AccountConnectorAccount,
  type AccountConnectorSummary,
  type AccountOfKind,
  type AccountOperation,
  type AccountProvenance,
  type OAuthAccountKind,
  type OrvletAccountConnectorRequestParams,
  type OrvletAccountConnectorResponse,
} from "@orvlet/shared/account-connectors";
import { accountError, toAccountFailure } from "./accountErrors.js";
import type { AccountSecretStore } from "./accountSecrets.js";
import type { AccountStore } from "./accountStore.js";
import type { AccountServiceClient, ClientContext } from "./clientSupport.js";
import { createGoogleClient } from "./googleClient.js";
import type { FetchLike } from "./httpJson.js";
import { createMicrosoftGraphClient } from "./microsoftGraphClient.js";
import { endpointsFor, serviceLabel } from "./oauthEndpoints.js";
import type { OAuthClient } from "./oauthFlow.js";
import { createOAuthTokenManager, type AccountStatusRecord } from "./oauthTokenManager.js";
export type { AccountStatusRecord };

export const OAUTH_KINDS: readonly OAuthAccountKind[] = ["microsoft365", "google"];
export const isOAuthAccount = (account: AccountConnectorAccount): account is AccountOfKind<OAuthAccountKind> =>
  account.kind === "microsoft365" || account.kind === "google";

/** The scope an operation needs (any one of the listed) for each service. */
const REQUIRED_SCOPES: Record<OAuthAccountKind, Record<AccountOperation, readonly string[]>> = {
  microsoft365: {
    mail_search: ["Mail.Read"],
    mail_read: ["Mail.Read"],
    mail_send: ["Mail.Send"],
    files_list: ["Files.Read", "Files.ReadWrite"],
    files_read: ["Files.Read", "Files.ReadWrite"],
    files_write: ["Files.ReadWrite"],
    slack_history: [],
    slack_post: [],
    contact_search: [],
    contact_update: [],
  },
  google: {
    mail_search: ["https://www.googleapis.com/auth/gmail.readonly"],
    mail_read: ["https://www.googleapis.com/auth/gmail.readonly"],
    mail_send: ["https://www.googleapis.com/auth/gmail.send"],
    files_list: ["https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/drive.file"],
    files_read: ["https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/drive.file"],
    files_write: ["https://www.googleapis.com/auth/drive.file"],
    slack_history: [],
    slack_post: [],
    contact_search: [],
    contact_update: [],
  },
};

export interface AccountConnectorsHostDeps {
  store: AccountStore;
  secrets: AccountSecretStore;
  /** Work offline (specs/offline-mode.md): every account request is refused while it is on. */
  isOffline: () => Promise<boolean>;
  fetch?: FetchLike;
  testBase?: string;
  now?: () => number;
}

export interface AccountConnectorsHost {
  handle(params: OrvletAccountConnectorRequestParams): Promise<OrvletAccountConnectorResponse>;
  /** The accounts a task of `projectKey` may use, as names and resources only. */
  summariesFor(projectKey: string): Promise<AccountConnectorSummary[]>;
  statusOf(account: AccountConnectorAccount, hasRefreshToken: boolean): AccountStatusRecord;
  /** One identity read (the Check button and the end of a sign-in); records the identity on success. */
  check(account: AccountOfKind<OAuthAccountKind>): Promise<string>;
  clientFor(account: AccountOfKind<OAuthAccountKind>): AccountServiceClient;
  oauthClientFor(account: AccountOfKind<OAuthAccountKind>, clientSecret?: string): OAuthClient;
  /** Forgets the in-memory access token (sign-out, removal, a new sign-in). */
  forgetTokens(accountId: string): void;
  setStatus(accountId: string, record: AccountStatusRecord): void;
}

function isRemoteWorkspaceIdentityValue(identity: string | undefined): boolean {
  const clean = identity?.trim();
  return Boolean(
    clean &&
      (isRemoteWorkspaceIdentity(clean) ||
        /^(?:remote|ssh|wsl|docker):/iu.test(clean) ||
        /^[a-z][a-z0-9+.-]*:\/\//iu.test(clean)),
  );
}

function resolvedOAuthSender(account: AccountOfKind<OAuthAccountKind>, fallback: string | undefined, refreshToken: string | undefined): string | undefined {
  if (account.oauthGrant && !hasCoherentSignedInOAuthGrant(account, refreshToken)) return undefined;
  return (account.identity ?? fallback)?.trim();
}

function oauthAccountRevision(
  account: AccountOfKind<OAuthAccountKind>,
  senderIdentity: string | undefined,
  secret: unknown,
  transitionFenced = false,
): string {
  const record = (secret ?? {}) as Record<string, unknown>;
  const payload = JSON.stringify({
    id: account.id,
    kind: account.kind,
    senderIdentity: transitionFenced ? null : (senderIdentity ?? null),
    settings: account.settings,
    secret: oauthRevisionSecretMaterial({ account, clientSecret: record.clientSecret, refreshToken: record.refreshToken }),
    ...(transitionFenced ? { transitionFenced: true } : {}),
  });
  return `rev_${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
}

/** Which operations an OAuth account's chosen scopes allow, for the model's summary. */
export function allowedOperations(account: AccountOfKind<OAuthAccountKind>): { reads: AccountConnectorSummary["reads"]; writes: AccountConnectorSummary["writes"] } {
  const has = (operation: AccountOperation) =>
    ACCOUNT_OPERATION_KINDS[operation].includes(account.kind) &&
    REQUIRED_SCOPES[account.kind][operation].some((scope) => (account.settings.scopes as readonly string[]).includes(scope));
  return {
    reads: (["mail_search", "mail_read", "files_list", "files_read"] as const).filter(has),
    writes: (["mail_send", "files_write"] as const).filter(has),
  };
}

export function createAccountConnectorsHost(deps: AccountConnectorsHostDeps): AccountConnectorsHost {
  const now = deps.now ?? Date.now;
  const statuses = new Map<string, AccountStatusRecord>();
  const identities = new Map<string, string>();

  const oauthClientFor = (account: AccountOfKind<OAuthAccountKind>, clientSecret?: string): OAuthClient => ({
    kind: account.kind,
    clientId: account.settings.clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scopes: account.settings.scopes,
    ...(account.settings.loginHint ? { loginHint: account.settings.loginHint } : {}),
    endpoints: endpointsFor(account, deps.testBase),
  });
  const clientFor = (account: AccountOfKind<OAuthAccountKind>, pinnedIdentity?: string): AccountServiceClient =>
    account.kind === "microsoft365"
      ? createMicrosoftGraphClient(endpointsFor(account, deps.testBase))
      : createGoogleClient(endpointsFor(account, deps.testBase), () => pinnedIdentity ?? account.identity ?? identities.get(account.id));

  const tokenManager = createOAuthTokenManager({
    store: deps.store,
    secrets: deps.secrets,
    fetch: deps.fetch,
    now,
    oauthClientFor,
    clientFor,
    statuses,
    identities,
  });

  const requireScope = (account: AccountOfKind<OAuthAccountKind>, operation: AccountOperation) => {
    const needed = REQUIRED_SCOPES[account.kind][operation];
    if (!ACCOUNT_OPERATION_KINDS[operation].includes(account.kind) || needed.length === 0) {
      throw accountError("resource", `${account.label} (${account.kind}) does not offer ${operation}.`);
    }
    if (!needed.some((scope) => (account.settings.scopes as readonly string[]).includes(scope))) {
      throw accountError("scope", `${account.label} was set up without the ${needed.join(" or ")} scope, so ${operation} is refused before any request. Edit the account, add the scope and sign in again.`);
    }
  };

  const withTransition = <T>(fn: () => Promise<T>): Promise<T> =>
    withOAuthTransitionLock({ storeKey: deps.store, lockFilePath: deps.store.filePath }, fn);

  const provenanceOf = (
    account: AccountOfKind<OAuthAccountKind>,
    secret: { refreshToken?: string; clientSecret?: string } | null,
    resource: string,
    resolvedIdentity?: string,
  ): AccountProvenance => {
    const identity = resolvedIdentity ?? resolvedOAuthSender(account, identities.get(account.id), secret?.refreshToken);
    return {
      accountId: account.id,
      accountLabel: account.label,
      kind: account.kind,
      ...(identity ? { identity } : {}),
      revision: oauthAccountRevision(account, identity, secret),
      service: serviceLabel(account.kind),
      resource: resource.slice(0, 1_100),
      at: now(),
    };
  };

  const run = async (rawParams: OrvletAccountConnectorRequestParams): Promise<OrvletAccountConnectorResponse> => {
    const parsedParams = orvletAccountConnectorRequestParamsSchema.safeParse(rawParams);
    if (!parsedParams.success) {
      const issue = parsedParams.error.issues[0];
      const detail = issue ? (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message) : "invalid parameters";
      throw accountError("invalid", `Invalid account connector request: ${detail}`);
    }
    const params = parsedParams.data;
    if (params.workspace.remoteSessionId || isRemoteWorkspaceIdentityValue(params.workspace.workspaceIdentity)) {
      throw accountError("unavailable", "Account connectors are available in local workspaces only; this task runs in a remote workspace.");
    }
    if (await deps.isOffline()) {
      throw accountError("offline", "Work offline is on, so Orvlet does not connect to this account. Turn off Work offline to use it.");
    }
    const projectKey = params.workspace.workspaceKey;
    const { account, secret } = await withTransition(async () => {
      const { accounts } = await deps.store.read();
      const found = accounts.find((candidate) => candidate.id === params.account);
      if (!found || !found.projects.includes(projectKey)) {
        throw accountError("unavailable", "This account is not used in this project. Turn it on in Settings → Connectors → Accounts.");
      }
      if (!isOAuthAccount(found)) throw accountError("unavailable", `${found.label} (${found.kind}) is not available yet.`);
      const loadedSecret = await deps.secrets.load(found.kind, found.id);
      const transitionProblem = await accountSecretTransitionConflictMessage({
        storeFilePath: deps.store.filePath,
        account: found,
        secret: loadedSecret,
      });
      if (transitionProblem) throw accountError("conflict", transitionProblem);
      return { account: structuredClone(found), secret: loadedSecret ? structuredClone(loadedSecret) : null };
    });
    const requireBoundGrant = params.call.tool === "write" || params.expectedSenderIdentity !== undefined || params.expectedRevision !== undefined;
    const grantProblem = oauthGrantConflictMessage({ account, refreshToken: secret?.refreshToken, requireBoundGrant });
    if (grantProblem) throw accountError("conflict", grantProblem);
    const currentSender = resolvedOAuthSender(account, identities.get(account.id), secret?.refreshToken);
    if (params.expectedSenderIdentity !== undefined && (!currentSender || currentSender !== params.expectedSenderIdentity)) {
      throw accountError(
        "conflict",
        `The sender identity for "${account.label}" changed since this action was proposed (expected ${params.expectedSenderIdentity}, now ${currentSender ?? "not signed in"}); nothing was sent.`,
      );
    }
    if (params.expectedRevision !== undefined && oauthAccountRevision(account, currentSender, secret) !== params.expectedRevision) {
      throw accountError(
        "conflict",
        `The configuration or credentials of "${account.label}" changed since this action was proposed; nothing was sent.`,
      );
    }
    const operation = params.call.request.operation;
    requireScope(account, operation);
    const { token, secrets, generation, account: coherentAccount, secret: coherentSecret } = await tokenManager.accessTokenFor(account, secret);
    const client = clientFor(coherentAccount, currentSender);
    const context: ClientContext = { accessToken: token, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
    try {
      const call = params.call;
      let response: OrvletAccountConnectorResponse;
      if (call.tool === "read") {
        const request = call.request;
        if (request.operation === "mail_search") {
          const result = await client.mailSearch(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `mailbox/${result.mailbox}`), result: { operation: "mail_search", ...result } };
        } else if (request.operation === "mail_read") {
          const result = await client.mailRead(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `mailbox/${result.mailbox}/${request.id}`), result: { operation: "mail_read", ...result } };
        } else if (request.operation === "files_list") {
          const result = await client.filesList(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `path/${result.path}`), result: { operation: "files_list", ...result } };
        } else if (request.operation === "files_read") {
          const result = await client.filesRead(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `path/${result.path}`), result: { operation: "files_read", ...result } };
        } else {
          throw accountError("resource", `${account.label} does not offer ${request.operation}.`);
        }
      } else {
        const request = call.request;
        if (request.operation === "mail_send") {
          const result = await client.mailSend(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `mail/${[...request.to, ...(request.cc ?? [])].join(",")}`, currentSender), result: { operation: "mail_send", ...result } };
        } else if (request.operation === "files_write") {
          const result = await client.filesWrite(context, request);
          response = { ok: true, provenance: provenanceOf(coherentAccount, coherentSecret, `path/${result.path}`), result: { operation: "files_write", ...result } };
        } else {
          throw accountError("resource", `${account.label} does not offer ${request.operation}.`);
        }
      }
      if (tokenManager.hasCachedGrantKey(account.id, generation.grantKey)) {
        statuses.set(account.id, { status: "ready", lastCheckedAt: now() });
      }
      return response;
    } catch (error) {
      const failure = toAccountFailure(error, secrets);
      const stale = Boolean((error as { staleGeneration?: boolean } | null)?.staleGeneration);
      if (failure.code === "auth" && !stale && tokenManager.hasCachedGrantKey(account.id, generation.grantKey)) {
        tokenManager.deleteToken(account.id);
        statuses.set(account.id, { status: "rejected", lastError: failure.message, lastCheckedAt: now() });
      }
      if (params.call.tool === "read" && failure.outcomeUncertain !== undefined) {
        const { outcomeUncertain: _ignored, ...readFailure } = failure;
        return readFailure;
      }
      return failure;
    }
  };

  return {
    async handle(params) {
      try {
        return await run(params);
      } catch (error) {
        return toAccountFailure(error, []);
      }
    },
    async summariesFor(projectKey) {
      return withTransition(async () => {
        const { accounts } = await deps.store.read();
        const matching = accounts.filter(isOAuthAccount).filter((account) => account.projects.includes(projectKey));
        return Promise.all(
          matching.map(async (account) => {
            const secret = await deps.secrets.load(account.kind, account.id);
            const transitionFenced =
              (await accountSecretTransitionConflictMessage({
                storeFilePath: deps.store.filePath,
                account,
                secret,
              })) !== null;
            const identity = transitionFenced ? undefined : resolvedOAuthSender(account, identities.get(account.id), secret?.refreshToken);
            return {
              id: account.id,
              label: account.label,
              kind: account.kind,
              ...(identity ? { identity, senderIdentity: identity } : {}),
              revision: oauthAccountRevision(account, identity, secret, transitionFenced),
              resources:
                account.kind === "microsoft365"
                  ? ["mailbox/inbox", "mailbox/sentitems", "mailbox/drafts", "mailbox/archive", "path/ (OneDrive root)"]
                  : ["mailbox/INBOX", "mailbox/SENT", "path/ (Drive root)"],
              ...allowedOperations(account),
            };
          }),
        );
      });
    },
    statusOf(account, hasRefreshToken) {
      const known = statuses.get(account.id);
      if (known) return known;
      if (isOAuthAccount(account) && !hasRefreshToken) return { status: "signInNeeded" };
      return { status: "notChecked" };
    },
    check: (account) => tokenManager.checkAccount(account),
    clientFor,
    oauthClientFor,
    forgetTokens(accountId) {
      tokenManager.deleteToken(accountId);
      identities.delete(accountId);
      statuses.delete(accountId);
    },
    setStatus(accountId, record) {
      statuses.set(accountId, record);
    },
  };
}

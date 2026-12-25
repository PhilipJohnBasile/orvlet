/* eslint-disable max-lines -- The account service owns the accounts file, secrets and every provider request in one place. */
// The Local Host's account connector service (specs/account-connectors.md): owns the accounts
// file, the secrets in the OS-backed credential file and every request to a service. Settings
// talks to it over the service RPC; the agent's AccountRead / AccountWrite tools reach it through
// `interaction/accountConnector` with the runtime's own workspace binding. Nothing here retries,
// nothing contacts a service at startup, and no secret ever leaves this process.
import { createHash, randomBytes } from "node:crypto";
import {
  accountSecretTransitionConflictMessage,
  beginAccountSecretTransition,
  canonicalSecretSnapshotJson,
  clearAccountSecretTransition,
  clearOAuthSignInClaim,
  computeAccountSecretBinding,
  hasIncompleteAccountSecretTransition,
  createOAuthGrantBinding,
  createOAuthSignInAttemptId,
  hasCoherentSignedInOAuthGrant,
  matchesOAuthCredentialGeneration,
  oauthGrantConflictMessage,
  oauthRevisionSecretMaterial,
  oauthSignInCommitConflictMessage,
  rotateOAuthGrantBinding,
  withOAuthTransitionLock,
  writeOAuthSignInClaim,
  type OAuthCredentialGeneration,
  type OAuthSignInAttemptSnapshot,
} from "@orvlet/shared/node";
import {
  ACCOUNT_LIMITS,
  ACCOUNT_OPERATION_KINDS,
  ACCOUNT_READ_OPERATIONS,
  ACCOUNT_WRITE_OPERATIONS,
  CONTACT_LIMITS,
  accountConnectorAccountSchema,
  accountConnectorSecretKey,
  accountConnectorSecretSchemas,
  accountSecretValues,
  isBuiltAccountConnectorKind,
  orvletAccountConnectorRequestParamsSchema,
  OAUTH_SCOPE_DESCRIPTIONS,
  type AccountConnectorAccount,
  type AccountConnectorsCommand,
  type AccountConnectorsCommandResult,
  type AccountConnectorsState,
  type AccountConnectorStatus,
  type AccountConnectorSummary,
  type AccountConnectorView,
  type AccountFailure,
  type AccountOfKind,
  type AccountProvenance,
  type AccountReadOperation,
  type AccountReadRequest,
  type AccountReadResponse,
  type AccountReadResult,
  type AccountSignInPreview,
  type AccountSignInStatus,
  type AccountWriteOperation,
  type AccountWriteRequest,
  type AccountWriteResponse,
  type AccountWriteResult,
  type GoogleScope,
  type OrvletAccountConnectorRequestParams,
  type OrvletAccountConnectorResponse,
} from "@orvlet/shared/account-connectors";
import { accountError, AccountConnectorError, redactSecrets, toAccountFailure } from "./accountErrors.js";
import { AccountStore, accountsFilePath } from "./accountStore.js";
import { CardDavClient } from "./carddavClient.js";
import {
  applyContactImport,
  exportContacts,
  planContactImport,
  type ContactImportItem,
} from "./contactImport.js";
import { parseVCard, updateVCardFields, validateVCardSize, vcardUidOf } from "./vcard.js";
import { GOOGLE_API_BASES, GoogleClient, type GoogleApiBases } from "./googleClient.js";
import {
  buildGoogleAuthorizationUrl,
  createPkcePair,
  exchangeGoogleCode,
  fetchGoogleIdentity,
  GOOGLE_ENDPOINTS,
  GOOGLE_SIGN_IN_TIMEOUT_MS,
  refreshGoogleToken,
  startLoopbackListener,
  type GoogleOAuthEndpoints,
  type LoopbackListener,
} from "./googleOAuth.js";
import { checkMailAccount, readMail, searchMail, sendMail, type MailAccountAccess } from "./mailOperations.js";
import { SLACK_API_BASE_URL, SlackClient } from "./slackClient.js";

export const ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV = "ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL";

export interface AccountConnectorCredentials {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface AccountConnectorsServiceOptions {
  dataRoot: string;
  credentials: AccountConnectorCredentials;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Work offline (specs/offline-mode.md): every account request is refused while it is on. */
  isOffline?: () => Promise<boolean> | boolean;
  logger?: { info(message: string, details?: unknown): void; warn(message: string, details?: unknown): void };
  now?: () => number;
  signInTimeoutMs?: number;
  /** Tests: an extra trusted TLS root for loopback IMAP/SMTP servers. */
  tlsCa?: string | Buffer;
}

/** The agent's binding, resolved by the Host from the requesting runtime, never from the request. */
export interface AccountConnectorAgentBinding {
  workspaceKey: string;
  remote: boolean;
}

interface AccountRuntimeStatus {
  status: AccountConnectorStatus;
  lastError?: string;
  lastCheckedAt?: number;
}

interface PendingSignIn {
  snapshot: OAuthSignInAttemptSnapshot;
  cancelled: boolean;
  superseded: boolean;
  listener: LoopbackListener;
  done: Promise<void>;
  authorizeUrl: string;
  redirectUri: string;
  startedAt: number;
  expiresAt: number;
}

interface PendingContactImport {
  accountId: string;
  addressBook: string;
  items: ContactImportItem[];
  createdAt: number;
}

interface GoogleTokenCache {
  accessToken: string;
  expiresAt: number;
  grantKey: string;
}

interface ServiceBases {
  slack: string;
  googleOAuth: GoogleOAuthEndpoints;
  googleApi: GoogleApiBases;
  testBase?: string;
}

type SecretOf<K extends AccountConnectorAccount["kind"]> = ReturnType<(typeof accountConnectorSecretSchemas)[K]["parse"]>;

const GOOGLE_SCOPE = {
  gmailRead: "https://www.googleapis.com/auth/gmail.readonly",
  gmailSend: "https://www.googleapis.com/auth/gmail.send",
  driveRead: "https://www.googleapis.com/auth/drive.readonly",
  driveFile: "https://www.googleapis.com/auth/drive.file",
} as const;

function resolveTestApiBase(env: NodeJS.ProcessEnv, warn: (message: string) => void): string | undefined {
  const raw = env[ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV]?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^\[|\]$/gu, "");
    if (url.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "::1")) return raw.replace(/\/+$/u, "");
  } catch {
    // Fall through to the warning.
  }
  warn(`[account-connectors] ${ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV} is ignored: only an http: URL on 127.0.0.1, localhost or [::1] is accepted.`);
  return undefined;
}

function resolveBases(env: NodeJS.ProcessEnv, warn: (message: string) => void): ServiceBases {
  const testBase = resolveTestApiBase(env, warn);
  if (!testBase) return { slack: SLACK_API_BASE_URL, googleOAuth: GOOGLE_ENDPOINTS, googleApi: GOOGLE_API_BASES };
  return {
    slack: `${testBase}/slack`,
    googleOAuth: { authorization: `${testBase}/google/auth`, token: `${testBase}/google/token`, userinfo: `${testBase}/google/userinfo` },
    googleApi: { gmail: `${testBase}/google/gmail/v1`, drive: `${testBase}/google/drive/v3`, driveUpload: `${testBase}/google/upload/drive/v3` },
    testBase,
  };
}

function newAccountId(): string {
  return `acct-${randomBytes(6).toString("hex")}`;
}

function issuesText(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join(" ");
}

/** `/A/B/` → `/A/B`; `` → `/`; refuses `..` and control characters (also checked by the schema). */
export function normalizeAccountPath(path: string | undefined): string {
  const raw = (path ?? "/").trim();
  if (/[\u0000-\u001f\u007f]/u.test(raw)) throw accountError("invalid", "A path cannot contain control characters.");
  const segments = raw.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.includes("..")) throw accountError("invalid", "A path cannot contain ..");
  return `/${segments.join("/")}`;
}

/** The project rule resource of a request (specs/account-connectors.md, "Approvals"). */
export function accountRuleResource(request: AccountReadRequest, account: AccountConnectorAccount): string {
  switch (request.operation) {
    case "mail_search":
    case "mail_read":
      return `mailbox/${defaultMailbox(account, request.mailbox)}`;
    case "slack_history":
      return `channel/${request.channel}`;
    case "files_list":
      return `path${normalizeAccountPath(request.path)}/*`.replace(/\/\/\*$/u, "/*");
    case "contact_search":
      return "contacts";
    case "files_read": {
      const normalized = normalizeAccountPath(request.path);
      const folder = normalized.slice(0, normalized.lastIndexOf("/"));
      return `path${folder}/*`;
    }
    default:
      throw accountError("invalid", "This account operation has no resource.");
  }
}

function defaultMailbox(account: AccountConnectorAccount, mailbox: string | undefined): string {
  if (mailbox) return mailbox;
  if (account.kind === "mail") return account.settings.mailboxes[0] ?? "INBOX";
  return "INBOX";
}

function googleGrantKey(settings: AccountOfKind<"google">["settings"], clientSecret: string, refreshToken: string): string {
  return createHash("sha256").update(JSON.stringify([settings, clientSecret, refreshToken])).digest("hex");
}

function senderIdentityOf(account: AccountConnectorAccount, secret?: unknown): string | undefined {
  if (account.kind === "mail") return account.settings.address;
  if (account.kind === "google" && secret !== undefined) {
    const refreshToken = (secret as { refreshToken?: unknown } | null)?.refreshToken;
    if (account.oauthGrant && !hasCoherentSignedInOAuthGrant(account, typeof refreshToken === "string" ? refreshToken : undefined)) {
      return undefined;
    }
  }
  return account.identity;
}

function secretRevisionMaterial(account: AccountConnectorAccount, secret: unknown): Record<string, unknown> {
  const record = (secret ?? {}) as Record<string, unknown>;
  const digest = (value: unknown) =>
    typeof value === "string" && value.length > 0 ? createHash("sha256").update(value).digest("hex") : null;
  if (account.kind === "google") {
    return oauthRevisionSecretMaterial({
      account,
      clientSecret: record.clientSecret,
      refreshToken: record.refreshToken,
    });
  }
  if (account.kind === "slack") {
    return { tokenHash: digest(record.token) };
  }
  return { passwordHash: digest(record.password) };
}

function accountRevisionOf(account: AccountConnectorAccount, secret: unknown, transitionFenced = false): string {
  const payload = JSON.stringify({
    id: account.id,
    kind: account.kind,
    senderIdentity: transitionFenced ? null : (senderIdentityOf(account, secret) ?? null),
    settings: account.settings,
    secret: secretRevisionMaterial(account, secret),
    ...(transitionFenced ? { transitionFenced: true } : {}),
  });
  return `rev_${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
}

export class AccountConnectorsService {
  private readonly store: AccountStore;
  private readonly statuses = new Map<string, AccountRuntimeStatus>();
  private readonly tokens = new Map<string, GoogleTokenCache>();
  private readonly pendingSignIns = new Map<string, PendingSignIn>();
  private readonly signInOutcomes = new Map<string, AccountSignInStatus>();
  /** Import previews exist only in this Host's memory; they expire and are deleted before an apply. */
  private readonly pendingContactImports = new Map<string, PendingContactImport>();
  private readonly fetch: typeof fetch;
  private readonly bases: ServiceBases;
  private readonly logger: NonNullable<AccountConnectorsServiceOptions["logger"]>;
  private readonly now: () => number;
  private disposed = false;

  constructor(private readonly options: AccountConnectorsServiceOptions) {
    this.store = new AccountStore(accountsFilePath(options.dataRoot));
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.logger = options.logger ?? { info: () => undefined, warn: () => undefined };
    this.now = options.now ?? (() => Date.now());
    this.bases = resolveBases(options.env ?? process.env, (message) => this.logger.warn(message));
  }

  get accountsFile(): string {
    return this.store.file;
  }

  dispose(): void {
    this.disposed = true;
    for (const pending of this.pendingSignIns.values()) {
      pending.superseded = true;
      pending.cancelled = true;
      pending.listener.close();
    }
    this.pendingSignIns.clear();
    this.pendingContactImports.clear();
    this.tokens.clear();
  }

  // ── Settings ──

  async getState(_project: string | null): Promise<AccountConnectorsState> {
    const read = await this.store.read();
    const views: AccountConnectorView[] = [];
    for (const account of read.accounts) views.push(await this.view(account));
    return { accounts: views, ...(read.problem ? { problem: read.problem } : {}) };
  }

  private async transitionConflictOf(account: AccountConnectorAccount, secret: unknown): Promise<string | null> {
    return accountSecretTransitionConflictMessage({
      storeFilePath: this.store.file,
      account,
      secret,
    });
  }

  private async view(account: AccountConnectorAccount): Promise<AccountConnectorView> {
    const secret = await this.loadSecret(account);
    const transitionConflict = await this.transitionConflictOf(account, secret);
    const runtime = this.statuses.get(account.id);
    let status: AccountConnectorStatus = runtime?.status ?? "notChecked";
    if (account.kind === "google" && !(secret as SecretOf<"google"> | null)?.refreshToken && status !== "error") status = "signInNeeded";
    if (!secret && account.kind !== "google") status = runtime?.status === "error" ? "error" : "notChecked";
    if (transitionConflict) status = "error";
    const lastError = transitionConflict ?? runtime?.lastError;
    return {
      account,
      hasSecret: secret !== null,
      status,
      ...(lastError ? { lastError } : {}),
      ...(runtime?.lastCheckedAt ? { lastCheckedAt: runtime.lastCheckedAt } : {}),
      ...(this.signInStatusOf(account.id) ? { signIn: this.signInStatusOf(account.id) } : {}),
    };
  }

  private signInStatusOf(accountId: string): AccountSignInStatus | undefined {
    const pending = this.pendingSignIns.get(accountId);
    if (pending) {
      return {
        state: "pending",
        authorizeUrl: pending.authorizeUrl,
        redirectUri: pending.redirectUri,
        startedAt: pending.startedAt,
        expiresAt: pending.expiresAt,
      };
    }
    return this.signInOutcomes.get(accountId);
  }

  private commandTail: Promise<unknown> = Promise.resolve();

  run(project: string | null, command: AccountConnectorsCommand): Promise<AccountConnectorsCommandResult> {
    const result = this.commandTail.then(() => this.runCommand(project, command));
    this.commandTail = result.catch(() => undefined);
    return result;
  }

  private async runCommand(project: string | null, command: AccountConnectorsCommand): Promise<AccountConnectorsCommandResult> {
    try {
      switch (command.type) {
        case "save":
          return await this.save(command);
        case "remove":
          return await this.remove(command.accountId);
        case "setProject": {
          const key = command.project.trim();
          if (!key) throw accountError("invalid", "The project is not known.");
          await this.withTransition(() =>
            this.store.mutate((accounts) => {
              const account = accounts.find((candidate) => candidate.id === command.accountId);
              if (!account) throw accountError("notFound", "This account no longer exists.");
              const projects = account.projects.filter((candidate) => candidate !== key);
              if (command.enabled) {
                if (projects.length >= 50) throw accountError("invalid", "An account can be used in at most 50 projects.");
                projects.push(key);
              }
              account.projects = projects;
              return { accounts, result: undefined };
            }),
          );
          return { ok: true, state: await this.getState(project), accountId: command.accountId };
        }
        case "check":
          return await this.check(project, command.accountId);
        case "previewContactImport":
          return await this.previewContactImport(command);
        case "applyContactImport":
          return await this.applyPendingContactImport(command);
        case "exportContacts":
          return await this.exportContactAccount(command);
      }
    } catch (error) {
      const failure = await this.failureOf(error, command.type === "save" ? undefined : (command as { accountId?: string }).accountId);
      return { ok: false, state: await this.getState(project), message: failure.message };
    }
  }

  private withTransition<T>(fn: () => Promise<T>): Promise<T> {
    return withOAuthTransitionLock({ storeKey: this.store, lockFilePath: this.store.file }, fn);
  }

  private async save(command: Extract<AccountConnectorsCommand, { type: "save" }>): Promise<AccountConnectorsCommandResult> {
    return this.withTransition(() => this.saveLocked(command));
  }

  private async saveLocked(command: Extract<AccountConnectorsCommand, { type: "save" }>): Promise<AccountConnectorsCommandResult> {
    const draft = command.draft;
    const kind = typeof draft.kind === "string" ? draft.kind : "";
    if (!isBuiltAccountConnectorKind(kind)) throw accountError("invalid", "This kind of account is not available in this version of Orvlet.");
    const existing = command.accountId ? (await this.store.read()).accounts.find((candidate) => candidate.id === command.accountId) : undefined;
    if (command.accountId && !existing) throw accountError("notFound", "This account no longer exists.");
    if (existing && existing.kind !== kind) throw accountError("invalid", "The kind of an account cannot change; add a new account instead.");
    const candidate = accountConnectorAccountSchema.safeParse({
      id: existing?.id ?? newAccountId(),
      kind,
      label: draft.label,
      projects: existing?.projects ?? [],
      createdAt: existing?.createdAt ?? this.now(),
      ...(existing?.identity ? { identity: existing.identity } : {}),
      ...(existing?.kind === "google" && existing.oauthGrant ? { oauthGrant: existing.oauthGrant } : {}),
      settings: draft.settings,
    });
    if (!candidate.success) throw accountError("invalid", issuesText(candidate.error));
    const account = candidate.data;
    const secretSchema = accountConnectorSecretSchemas[account.kind];
    const previousSecret = existing ? await this.loadSecret(existing) : null;
    const previousRecord = (previousSecret ?? null) as Record<string, string> | null;
    let secret: Record<string, string> | null = previousRecord ? { ...previousRecord } : null;
    const provided = command.secret
      ? Object.fromEntries(Object.entries(command.secret).filter(([, value]) => value.length > 0))
      : {};
    const secretChanged = Object.entries(provided).some(([key, value]) => previousRecord?.[key] !== value);
    const settingsChanged = Boolean(existing && JSON.stringify(existing.settings) !== JSON.stringify(account.settings));
    if (Object.keys(provided).length > 0) {
      secret = { ...secret, ...provided };
    }
    if (existing) {
      if (account.kind === "google" && (settingsChanged || secretChanged)) {
        // Changed client, scopes, login hint or client secret invalidates the previous OAuth grant and identity.
        this.supersedePendingSignIn(account.id);
        await clearOAuthSignInClaim(this.store.file, account.id);
        delete secret?.refreshToken;
        delete account.identity;
        delete account.oauthGrant;
        this.signInOutcomes.delete(account.id);
      } else if (
        account.kind === "mail" &&
        existing.kind === "mail" &&
        (existing.settings.address !== account.settings.address ||
          existing.settings.username !== account.settings.username ||
          JSON.stringify(existing.settings.imap) !== JSON.stringify(account.settings.imap) ||
          secretChanged)
      ) {
        delete account.identity;
      } else if (account.kind === "slack" && secretChanged) {
        delete account.identity;
      } else if (
        account.kind === "carddav" &&
        existing.kind === "carddav" &&
        (existing.settings.url !== account.settings.url ||
          existing.settings.addressBookUrl !== account.settings.addressBookUrl ||
          existing.settings.username !== account.settings.username ||
          secretChanged)
      ) {
        delete account.identity;
      }
    }
    if (!secret || Object.keys(secret).length === 0) {
      if (!existing) throw accountError("invalid", account.kind === "google" ? "Enter the client secret of your Google OAuth client." : account.kind === "slack" ? "Enter the Slack token." : "Enter the password.");
      throw accountError("invalid", "The saved secret could not be read; enter it again.");
    }
    const parsedSecret = secretSchema.safeParse(secret);
    if (!parsedSecret.success) throw accountError("invalid", issuesText(parsedSecret.error));
    const hadIncompleteBefore = await hasIncompleteAccountSecretTransition(this.store.file, account.id);
    account.secretBinding = computeAccountSecretBinding(account, parsedSecret.data);
    await beginAccountSecretTransition(this.store.file, {
      accountId: account.id,
      op: "save",
      startedAt: this.now(),
    });
    try {
      await this.saveSecret(account.id, parsedSecret.data as Record<string, string>);
    } catch (saveErr) {
      if (!hadIncompleteBefore) {
        if (existing) {
          const afterSecret = await this.loadSecret(existing);
          if (canonicalSecretSnapshotJson(afterSecret) === canonicalSecretSnapshotJson(previousSecret)) {
            await clearAccountSecretTransition(this.store.file, account.id).catch(() => undefined);
          }
        } else {
          const rawAfter = await this.options.credentials.load(accountConnectorSecretKey(account.id)).catch(() => "unknown");
          if (rawAfter === null) {
            await clearAccountSecretTransition(this.store.file, account.id).catch(() => undefined);
          }
        }
      }
      throw saveErr;
    }
    await this.store.mutate((accounts) => {
      const index = accounts.findIndex((candidateAccount) => candidateAccount.id === account.id);
      if (index >= 0) accounts[index] = { ...account, projects: accounts[index]!.projects };
      else {
        if (accounts.length >= 50) throw accountError("invalid", "At most 50 accounts can be saved.");
        accounts.push(account);
      }
      return { accounts, result: undefined };
    });
    await clearAccountSecretTransition(this.store.file, account.id);
    this.invalidateContactImports(account.id);
    this.tokens.delete(account.id);
    const changed = !existing || settingsChanged || secretChanged;
    if (changed) {
      this.statuses.set(account.id, {
        status: account.kind === "google" && !(parsedSecret.data as { refreshToken?: string }).refreshToken ? "signInNeeded" : "notChecked",
      });
    }
    this.logger.info(`[account-connectors] saved ${account.kind} account ${account.id}`);
    return { ok: true, state: await this.getState(null), accountId: account.id, message: existing ? "Account updated." : "Account added. Turn it on for a project to use it." };
  }

  private supersedePendingSignIn(accountId: string): void {
    const pending = this.pendingSignIns.get(accountId);
    if (!pending) return;
    pending.superseded = true;
    pending.cancelled = true;
    pending.listener.close();
    this.pendingSignIns.delete(accountId);
  }

  private async remove(accountId: string): Promise<AccountConnectorsCommandResult> {
    this.invalidateContactImports(accountId);
    this.supersedePendingSignIn(accountId);
    await this.withTransition(async () => {
      await beginAccountSecretTransition(this.store.file, { accountId, op: "remove", startedAt: this.now() });
      await clearOAuthSignInClaim(this.store.file, accountId);
      this.signInOutcomes.delete(accountId);
      await this.store.mutate((accounts) => ({ accounts: accounts.filter((candidate) => candidate.id !== accountId), result: undefined }));
      await this.options.credentials.delete(accountConnectorSecretKey(accountId));
      await clearAccountSecretTransition(this.store.file, accountId);
      this.statuses.delete(accountId);
      this.tokens.delete(accountId);
    });
    this.logger.info(`[account-connectors] removed account ${accountId}`);
    return { ok: true, state: await this.getState(null), message: "Account removed." };
  }

  private async check(project: string | null, accountId: string): Promise<AccountConnectorsCommandResult> {
    await this.refuseOffline();
    const snapshot = await this.withTransition(async () => {
      const currentAccount = await this.requireAccount(accountId);
      const currentSecret = await this.loadSecret(currentAccount);
      const transitionConflict = await this.transitionConflictOf(currentAccount, currentSecret);
      return {
        account: structuredClone(currentAccount),
        secret: currentSecret ? structuredClone(currentSecret) : null,
        transitionConflict,
        expectedSettingsJson: JSON.stringify(currentAccount.settings),
        expectedSecretJson: canonicalSecretSnapshotJson(currentSecret),
      };
    });
    const { account, secret, transitionConflict } = snapshot;
    if (transitionConflict) throw accountError("conflict", transitionConflict);
    const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
    let identity: string;
    let message: string;
    try {
      switch (account.kind) {
        case "mail": {
          if (!secret) throw accountError("auth", "The account's password is not saved. Update it in Settings → Connectors → Accounts.");
          const result = await checkMailAccount(await this.mailAccess(account, signal, secret));
          identity = result.identity;
          message = `Signed in as ${identity}; ${result.mailboxes.map((mailbox) => `${mailbox.name} (${mailbox.exists} messages)`).join(", ")}.`;
          if (account.settings.smtp) message += " The outgoing server is used only when a message is sent.";
          break;
        }
        case "slack": {
          if (!secret) throw accountError("auth", "The account's Slack token is not saved. Update it in Settings → Connectors → Accounts.");
          const client = await this.slackClient(account, signal, secret);
          const who = await client.authTest();
          identity = `${who.team} / ${who.user}`;
          const names: string[] = [];
          for (const channel of account.settings.channels) names.push(`#${await client.channelName(channel.id)}`);
          message = `Signed in to ${who.team} as ${who.user}; channels: ${names.join(", ")}.`;
          break;
        }
        case "google": {
          const { accessToken, generation } = await this.googleAccessTokenWithGeneration(account, secret ?? undefined);
          identity = await fetchGoogleIdentity({ fetch: this.fetch, signal, origin: new URL(this.bases.googleOAuth.userinfo).origin }, this.bases.googleOAuth.userinfo, accessToken);
          message = `Signed in as ${identity}.`;
          await this.withTransition(async () => {
            const latestSecret = (await this.loadSecret(account)) as SecretOf<"google"> | null;
            await this.store.mutate((accounts) => {
              const stored = accounts.find((candidate) => candidate.id === accountId);
              const latestGrantKey =
                stored?.kind === "google" && latestSecret?.clientSecret && latestSecret.refreshToken
                  ? googleGrantKey(stored.settings, latestSecret.clientSecret, latestSecret.refreshToken)
                  : null;
              if (
                !stored ||
                stored.kind !== "google" ||
                !latestSecret?.refreshToken ||
                !matchesOAuthCredentialGeneration({
                  expected: generation,
                  currentGrantId: stored.oauthGrant?.id,
                  currentRefreshToken: latestSecret.refreshToken,
                  currentGrantKey: latestGrantKey,
                })
              ) {
                throw Object.assign(accountError("conflict", `The sign-in state of "${account.label}" changed while checking; run Check again.`), { staleGeneration: true });
              }
              stored.identity = identity;
              stored.oauthGrant =
                stored.oauthGrant && stored.oauthGrant.identity === identity
                  ? rotateOAuthGrantBinding(stored.oauthGrant, stored.id, latestSecret.refreshToken)
                  : createOAuthGrantBinding(stored.id, identity, latestSecret.refreshToken);
              return { accounts, result: undefined };
            });
            this.statuses.set(accountId, { status: "ready", lastCheckedAt: this.now() });
          });
          return { ok: true, state: await this.getState(project), accountId, message };
        }
        case "carddav": {
          if (!secret) throw accountError("auth", "The CardDAV password is not saved. Update it in Settings → Connectors → Accounts.");
          const checked = await (await this.carddavClient(account, signal, secret)).check();
          identity = checked.identity;
          message = checked.message;
          break;
        }
        default:
          throw accountError("unavailable", "This kind of account is not available in this version of Orvlet.");
      }
    } catch (error) {
      if (account.kind !== "google" && error && typeof error === "object") {
        const stillMatches = await this.withTransition(async () => {
          const latestAccount = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
          const latestSecret = latestAccount ? await this.loadSecret(latestAccount) : null;
          return (
            Boolean(latestAccount) &&
            latestAccount!.kind === account.kind &&
            JSON.stringify(latestAccount!.settings) === snapshot.expectedSettingsJson &&
            canonicalSecretSnapshotJson(latestSecret) === snapshot.expectedSecretJson
          );
        }).catch(() => true);
        if (!stillMatches) {
          (error as { staleGeneration?: boolean }).staleGeneration = true;
        }
      }
      throw error;
    }
    await this.withTransition(async () => {
      const latestSecret = await this.loadSecret(account);
      const latestSecretJson = canonicalSecretSnapshotJson(latestSecret);
      await this.store.mutate((accounts) => {
        const stored = accounts.find((candidate) => candidate.id === accountId);
        if (
          !stored ||
          stored.kind !== account.kind ||
          JSON.stringify(stored.settings) !== snapshot.expectedSettingsJson ||
          latestSecretJson !== snapshot.expectedSecretJson
        ) {
          throw Object.assign(
            accountError("conflict", `The credentials or settings of "${account.label}" changed while checking; run Check again.`),
            { staleGeneration: true },
          );
        }
        stored.identity = identity;
        return { accounts, result: undefined };
      });
      this.statuses.set(accountId, { status: "ready", lastCheckedAt: this.now() });
    });
    return { ok: true, state: await this.getState(project), accountId, message };
  }

  // ── Google sign-in ──

  async previewSignIn(accountId: string): Promise<AccountSignInPreview> {
    const account = await this.requireAccount(accountId);
    if (account.kind !== "google") throw accountError("invalid", "Only a Google account signs in through the browser.");
    return {
      accountId: account.id,
      kind: "google",
      clientId: account.settings.clientId,
      authorizationEndpoint: this.bases.googleOAuth.authorization,
      tokenEndpoint: this.bases.googleOAuth.token,
      redirectUri: "http://127.0.0.1:<a port chosen when you continue>/callback (this Mac only, one answer, 10 minutes)",
      ...(account.settings.loginHint ? { loginHint: account.settings.loginHint } : {}),
      scopes: account.settings.scopes.map((scope) => ({ scope, description: OAUTH_SCOPE_DESCRIPTIONS[scope] })),
    };
  }

  async startSignIn(accountId: string): Promise<AccountSignInStatus> {
    return this.withTransition(async () => {
      const account = await this.requireAccount(accountId);
      if (account.kind !== "google") throw accountError("invalid", "Only a Google account signs in through the browser.");
      await this.refuseOffline();
      const secret = (await this.loadSecret(account)) as SecretOf<"google"> | null;
      const transitionConflict = await this.transitionConflictOf(account, secret);
      if (transitionConflict) throw accountError("conflict", transitionConflict);
      if (!secret?.clientSecret) throw accountError("invalid", "Enter the client secret of your Google OAuth client first.");
      this.supersedePendingSignIn(accountId);
      const pkce = createPkcePair();
      const state = randomBytes(24).toString("base64url");
      const listener = await startLoopbackListener({ state, timeoutMs: this.options.signInTimeoutMs ?? GOOGLE_SIGN_IN_TIMEOUT_MS });
      const url = buildGoogleAuthorizationUrl({
        endpoint: this.bases.googleOAuth.authorization,
        clientId: account.settings.clientId,
        redirectUri: listener.redirectUri,
        scopes: account.settings.scopes,
        state,
        codeChallenge: pkce.challenge,
        ...(account.settings.loginHint ? { loginHint: account.settings.loginHint } : {}),
      });
      this.updateStatus(accountId, { lastError: undefined });
      this.signInOutcomes.delete(accountId);
      const startedAt = this.now();
      const expiresAt = startedAt + (this.options.signInTimeoutMs ?? GOOGLE_SIGN_IN_TIMEOUT_MS);
      const snapshot: OAuthSignInAttemptSnapshot = {
        attemptId: createOAuthSignInAttemptId(),
        accountId,
        startedAt,
        initialGrantId: account.oauthGrant?.id ?? null,
        initialIdentity: account.identity ?? null,
        initialRefreshToken: secret.refreshToken ?? null,
        expectedSettingsJson: JSON.stringify(account.settings),
        expectedClientSecret: secret.clientSecret,
      };
      try {
        await writeOAuthSignInClaim(this.store.file, accountId, snapshot.attemptId, startedAt);
      } catch (err) {
        listener.close();
        throw err;
      }
      const entry: PendingSignIn = {
        snapshot,
        cancelled: false,
        superseded: false,
        listener,
        done: Promise.resolve(),
        authorizeUrl: url,
        redirectUri: listener.redirectUri,
        startedAt,
        expiresAt,
      };
      entry.done = (async () => {
        try {
          const code = await listener.code;
          if (entry.cancelled) throw accountError("network", "The sign-in was cancelled.");
          const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
          const http = { fetch: this.fetch, signal, origin: new URL(this.bases.googleOAuth.token).origin };
          const tokens = await exchangeGoogleCode({
            http,
            endpoint: this.bases.googleOAuth.token,
            clientId: account.settings.clientId,
            clientSecret: secret.clientSecret,
            code,
            codeVerifier: pkce.verifier,
            redirectUri: listener.redirectUri,
            now: this.now(),
          });
          if (entry.cancelled) throw accountError("network", "The sign-in was cancelled.");
          if (!tokens.refreshToken) throw accountError("auth", "Google answered without a refresh token, so the sign-in was not saved. Remove Orvlet from your Google account's third-party access and sign in again.");
          const missing = account.settings.scopes.filter((scope) => scope.startsWith("https://") && !tokens.scopes.includes(scope));
          if (missing.length > 0) throw accountError("scope", `Google granted fewer scopes than chosen (missing ${missing.join(", ")}); the sign-in was not saved.`);
          const identity = await fetchGoogleIdentity({ ...http, origin: new URL(this.bases.googleOAuth.userinfo).origin }, this.bases.googleOAuth.userinfo, tokens.accessToken);
          if (entry.cancelled) throw accountError("network", "The sign-in was cancelled.");
          const refreshToken = tokens.refreshToken;
          const oauthGrant = createOAuthGrantBinding(accountId, identity, refreshToken);
          await this.withTransition(async () => {
            if (entry.cancelled || entry.superseded || this.pendingSignIns.get(accountId)?.snapshot.attemptId !== snapshot.attemptId) {
              throw Object.assign(accountError("conflict", entry.cancelled ? "The sign-in was cancelled." : "Another sign-in superseded this attempt; nothing was overwritten."), { staleGeneration: true });
            }
            const latestSecret = (await this.loadSecret(account)) as SecretOf<"google"> | null;
            const currentAccount = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
            if (!currentAccount || currentAccount.kind !== "google") throw accountError("notFound", "This account no longer exists.");
            const conflict = await oauthSignInCommitConflictMessage({
              accountsFilePath: this.store.file,
              snapshot,
              currentSettingsJson: JSON.stringify(currentAccount.settings),
              currentClientSecret: latestSecret?.clientSecret ?? null,
              currentGrantId: currentAccount.oauthGrant?.id ?? null,
              currentIdentity: currentAccount.identity ?? null,
              currentRefreshToken: latestSecret?.refreshToken ?? null,
            });
            if (conflict) throw Object.assign(accountError("conflict", conflict), { staleGeneration: true });
            const previous = await this.store.mutate((accounts) => {
              const stored = accounts.find((candidate) => candidate.id === accountId);
              if (!stored || stored.kind !== "google") throw accountError("notFound", "This account no longer exists.");
              const snap = { identity: stored.identity, oauthGrant: stored.oauthGrant };
              stored.identity = identity;
              stored.oauthGrant = oauthGrant;
              return { accounts, result: snap };
            });
            try {
              await this.saveSecret(accountId, { clientSecret: latestSecret!.clientSecret, refreshToken });
            } catch (saveErr) {
              await this.store.mutate((accounts) => {
                const stored = accounts.find((candidate) => candidate.id === accountId);
                if (stored && stored.kind === "google" && stored.oauthGrant?.id === oauthGrant.id) {
                  if (previous.identity === undefined) delete stored.identity;
                  else stored.identity = previous.identity;
                  if (previous.oauthGrant === undefined) delete stored.oauthGrant;
                  else stored.oauthGrant = previous.oauthGrant;
                }
                return { accounts, result: undefined };
              }).catch(() => undefined);
              throw saveErr;
            }
            await clearOAuthSignInClaim(this.store.file, accountId, snapshot.attemptId);
            this.tokens.set(accountId, {
              accessToken: tokens.accessToken,
              expiresAt: tokens.expiresAt,
              grantKey: googleGrantKey(account.settings, latestSecret!.clientSecret, refreshToken),
            });
            this.statuses.set(accountId, { status: "ready", lastCheckedAt: this.now() });
            this.signInOutcomes.set(accountId, { state: "done", identity, at: this.now() });
          });
          this.logger.info(`[account-connectors] Google sign-in completed for ${accountId}`);
        } catch (error) {
          await this.withTransition(() =>
            clearOAuthSignInClaim(this.store.file, accountId, snapshot.attemptId),
          ).catch(() => undefined);
          if (!entry.superseded && this.pendingSignIns.get(accountId)?.snapshot.attemptId === snapshot.attemptId) {
            if (entry.cancelled) {
              this.signInOutcomes.set(accountId, { state: "failed", message: "The sign-in was cancelled.", at: this.now() });
            } else {
              const failure = toAccountFailure(error, accountSecretValues(secret as Record<string, unknown>));
              const stale = Boolean((error as { staleGeneration?: boolean } | null)?.staleGeneration);
              if (!stale && this.statuses.get(accountId)?.status !== "ready") {
                this.statuses.set(accountId, { status: "error", lastError: failure.message });
              }
              this.signInOutcomes.set(accountId, { state: "failed", message: failure.message, at: this.now() });
              this.logger.warn(`[account-connectors] Google sign-in failed for ${accountId}: ${failure.code}`);
            }
          }
        } finally {
          if (this.pendingSignIns.get(accountId)?.snapshot.attemptId === snapshot.attemptId) this.pendingSignIns.delete(accountId);
          listener.close();
        }
      })();
      this.pendingSignIns.set(accountId, entry);
      return { state: "pending", authorizeUrl: url, redirectUri: listener.redirectUri, startedAt, expiresAt };
    });
  }

  async signInStatus(accountId: string): Promise<AccountSignInStatus> {
    return this.signInStatusOf(accountId) ?? { state: "idle" };
  }

  async cancelSignIn(accountId: string): Promise<void> {
    const pending = this.pendingSignIns.get(accountId);
    if (pending) {
      pending.cancelled = true;
      pending.listener.close();
    }
    await this.withTransition(async () => {
      await clearOAuthSignInClaim(this.store.file, accountId, pending?.snapshot.attemptId);
    });
  }

  /** Tests: waits for a started sign-in to finish (success or failure). */
  async waitForSignIn(accountId: string): Promise<void> {
    await this.pendingSignIns.get(accountId)?.done;
  }

  // ── Agent ──

  /**
   * The accounts a task of `projectKey` may use, as names, resources and operations only (never a
   * secret). They reach the agent as runtime preferences at session start, so AccountRead and
   * AccountWrite offer exactly what this service answers. Nothing is contacted.
   */
  async summariesFor(projectKey: string): Promise<AccountConnectorSummary[]> {
    const key = projectKey.trim();
    if (!key || this.disposed) return [];
    return this.withTransition(async () => {
      if (this.disposed) return [];
      const read = await this.store.read();
      const matching = read.accounts
        .filter((account) => account.projects.includes(key) && isBuiltAccountConnectorKind(account.kind))
        .slice(0, 50);
      return Promise.all(
        matching.map(async (account) => {
          const secret = await this.loadSecret(account);
          const transitionFenced = (await this.transitionConflictOf(account, secret)) !== null;
          return this.summaryOf(account, secret, transitionFenced);
        }),
      );
    });
  }

  private summaryOf(account: AccountConnectorAccount, secret?: unknown, transitionFenced = false): AccountConnectorSummary {
    const reads: AccountReadOperation[] = [];
    const writes: AccountWriteOperation[] = [];
    const resources: string[] = [];
    switch (account.kind) {
      case "mail":
        reads.push("mail_search", "mail_read");
        if (account.settings.smtp) writes.push("mail_send");
        resources.push(...account.settings.mailboxes.map((mailbox) => `mailbox/${mailbox}`));
        break;
      case "slack":
        reads.push("slack_history");
        writes.push("slack_post");
        resources.push(...account.settings.channels.map((channel) => `channel/${channel.id} (#${channel.label})`));
        break;
      case "google": {
        const scopes = account.settings.scopes as readonly string[];
        if (scopes.includes(GOOGLE_SCOPE.gmailRead)) {
          reads.push("mail_search", "mail_read");
          resources.push("mailbox/INBOX", "mailbox/SENT", "mailbox/<a Gmail label name>");
        }
        if (scopes.includes(GOOGLE_SCOPE.gmailSend)) writes.push("mail_send");
        if (scopes.includes(GOOGLE_SCOPE.driveRead)) {
          reads.push("files_list", "files_read");
          resources.push("path/ (the Drive root; folders by name, for example Reports/2026)");
        }
        if (scopes.includes(GOOGLE_SCOPE.driveFile)) writes.push("files_write");
        break;
      }
      case "carddav":
        reads.push("contact_search");
        writes.push("contact_update");
        resources.push("contacts");
        break;
      default:
        break;
    }
    const senderIdentity = transitionFenced ? undefined : senderIdentityOf(account, secret);
    return {
      id: account.id,
      label: account.label,
      kind: account.kind,
      ...(account.identity && !transitionFenced ? { identity: account.identity } : {}),
      ...(senderIdentity ? { senderIdentity } : {}),
      revision: accountRevisionOf(account, secret, transitionFenced),
      resources: resources.map((resource) => resource.slice(0, 300)).slice(0, 60),
      reads: reads.filter((operation) => (ACCOUNT_READ_OPERATIONS as readonly string[]).includes(operation)),
      writes: writes.filter((operation) => (ACCOUNT_WRITE_OPERATIONS as readonly string[]).includes(operation)),
    };
  }

  async handleAgentRequest(rawParams: OrvletAccountConnectorRequestParams, binding: AccountConnectorAgentBinding): Promise<OrvletAccountConnectorResponse> {
    if (binding.remote) return { ok: false, code: "unavailable", message: "Account connectors are not available in a remote workspace; their credentials stay on this Mac." };
    if (this.disposed) return { ok: false, code: "unavailable", message: "The account connectors are shutting down." };
    const parsedParams = orvletAccountConnectorRequestParamsSchema.safeParse(rawParams);
    if (!parsedParams.success) {
      return { ok: false, code: "invalid", message: `Invalid account connector request: ${issuesText(parsedParams.error)}` };
    }
    const params = parsedParams.data;
    const workspaceKey = binding.workspaceKey.trim();
    if (!workspaceKey) return { ok: false, code: "unavailable", message: "The task's workspace is not known." };
    const accountId = params.account;
    const snapshot = await this.withTransition(async () => {
      const found = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
      if (!found || !found.projects.includes(workspaceKey)) return null;
      const loadedSecret = isBuiltAccountConnectorKind(found.kind) ? await this.loadSecret(found) : null;
      const transitionConflict = await this.transitionConflictOf(found, loadedSecret);
      return {
        account: structuredClone(found),
        secret: loadedSecret ? structuredClone(loadedSecret) : null,
        transitionConflict,
        expectedSettingsJson: JSON.stringify(found.settings),
        expectedSecretJson: canonicalSecretSnapshotJson(loadedSecret),
      };
    });
    if (!snapshot) {
      return { ok: false, code: "unavailable", message: "This account is not used in this project. The user can turn it on in Settings → Connectors → Accounts." };
    }
    const { account, secret, transitionConflict } = snapshot;
    const secretValues: string[] = [];
    try {
      if (!isBuiltAccountConnectorKind(account.kind)) throw accountError("unavailable", "This kind of account is not available in this version of Orvlet.");
      secretValues.push(...accountSecretValues(secret as Record<string, unknown> | null));
      const cached = this.tokens.get(account.id);
      if (cached) secretValues.push(cached.accessToken);
      if (transitionConflict) throw accountError("conflict", transitionConflict);
      if (!secret) throw accountError("auth", "The account's saved secret could not be read. Update it in Settings → Connectors → Accounts.");
      const operation = params.call.request.operation;
      if (!ACCOUNT_OPERATION_KINDS[operation].includes(account.kind)) throw accountError("scope", `A ${account.kind} account does not offer ${operation}.`);
      if (account.kind === "google") {
        const refreshToken = (secret as SecretOf<"google"> | null)?.refreshToken;
        const requireBoundGrant = params.call.tool === "write" || params.expectedSenderIdentity !== undefined || params.expectedRevision !== undefined;
        const grantProblem = oauthGrantConflictMessage({ account, refreshToken, requireBoundGrant });
        if (grantProblem) throw accountError("conflict", grantProblem);
      }
      if (params.expectedSenderIdentity !== undefined) {
        const currentSender = senderIdentityOf(account, secret)?.trim();
        if (!currentSender || currentSender !== params.expectedSenderIdentity) {
          throw accountError(
            "conflict",
            `The sender identity for "${account.label}" changed since this action was proposed (expected ${params.expectedSenderIdentity}, now ${currentSender ?? "not signed in"}); nothing was sent.`,
          );
        }
      }
      if (params.expectedRevision !== undefined) {
        const currentRevision = accountRevisionOf(account, secret);
        if (currentRevision !== params.expectedRevision) {
          throw accountError(
            "conflict",
            `The configuration or credentials of "${account.label}" changed since this action was proposed; nothing was sent.`,
          );
        }
      }
      await this.refuseOffline();
      const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
      if (params.call.tool === "read") {
        const response = await this.read(account, secret, params.call.request, signal, {
          expectedSettingsJson: snapshot.expectedSettingsJson,
          expectedSecretJson: snapshot.expectedSecretJson,
        });
        return { ok: true, provenance: response.provenance, result: response.result } satisfies AccountReadResponse;
      }
      const response = await this.write(account, secret, params.call.request, signal);
      return { ok: true, provenance: response.provenance, result: response.result } satisfies AccountWriteResponse;
    } catch (error) {
      if (
        account.kind !== "google" &&
        error &&
        typeof error === "object" &&
        !(error as { staleGeneration?: boolean }).staleGeneration
      ) {
        const stillMatches = await this.withTransition(async () => {
          const latestAccount = (await this.store.read()).accounts.find((candidate) => candidate.id === account.id);
          const latestSecret = latestAccount && isBuiltAccountConnectorKind(latestAccount.kind) ? await this.loadSecret(latestAccount) : null;
          return (
            Boolean(latestAccount) &&
            latestAccount!.kind === account.kind &&
            JSON.stringify(latestAccount!.settings) === snapshot.expectedSettingsJson &&
            canonicalSecretSnapshotJson(latestSecret) === snapshot.expectedSecretJson
          );
        }).catch(() => true);
        if (!stillMatches) {
          (error as { staleGeneration?: boolean }).staleGeneration = true;
        }
      }
      const failure = await this.failureOf(error, account.id, secretValues);
      if (params.call.tool === "read" && failure.outcomeUncertain !== undefined) {
        const { outcomeUncertain: _ignored, ...readFailure } = failure;
        return readFailure;
      }
      return failure;
    }
  }

  private provenance(account: AccountConnectorAccount, service: string, resource: string, secret?: unknown): AccountProvenance {
    return {
      accountId: account.id,
      accountLabel: account.label,
      kind: account.kind,
      ...(account.identity ? { identity: account.identity } : {}),
      ...(secret !== undefined ? { revision: accountRevisionOf(account, secret) } : {}),
      service: service.slice(0, 300),
      resource: resource.slice(0, 1_100),
      at: this.now(),
    };
  }

  private requireMailbox(account: AccountConnectorAccount, mailbox: string | undefined): string {
    const name = defaultMailbox(account, mailbox);
    if (account.kind === "mail" && !account.settings.mailboxes.includes(name)) {
      throw accountError("resource", `The mailbox "${name}" is not one of this account's readable mailboxes (${account.settings.mailboxes.join(", ")}).`);
    }
    if (account.kind === "google" && /^(?:DRAFT|DRAFTS|SPAM|TRASH)$/iu.test(name)) throw accountError("resource", `The mailbox "${name}" is not readable through this account.`);
    return name;
  }

  private requireChannel(account: AccountOfKind<"slack">, channel: string): { id: string; label: string } {
    const found = account.settings.channels.find((candidate) => candidate.id === channel);
    if (!found) throw accountError("resource", `The channel ${channel} is not one of this account's channels (${account.settings.channels.map((candidate) => candidate.id).join(", ")}).`);
    return found;
  }

  private requireGoogleScope(account: AccountOfKind<"google">, scope: GoogleScope, what: string): void {
    if (!account.settings.scopes.includes(scope)) throw accountError("scope", `${what} needs the scope ${scope}, which was not chosen for this account.`);
  }

  private async read(
    account: AccountConnectorAccount,
    secret: unknown,
    request: AccountReadRequest,
    signal: AbortSignal,
    expectedGeneration: { expectedSettingsJson: string; expectedSecretJson: string },
  ): Promise<{ provenance: AccountProvenance; result: AccountReadResult }> {
    switch (request.operation) {
      case "mail_search": {
        const mailbox = this.requireMailbox(account, request.mailbox);
        const limit = request.limit ?? ACCOUNT_LIMITS.mailSearchDefault;
        if (account.kind === "mail") {
          const messages = await searchMail(await this.mailAccess(account, signal, secret), mailbox, request.query, limit);
          return { provenance: this.provenance(account, account.settings.imap.host, `mailbox/${mailbox}`, secret), result: { operation: "mail_search", mailbox, messages } };
        }
        const google = account as AccountOfKind<"google">;
        this.requireGoogleScope(google, GOOGLE_SCOPE.gmailRead, "Reading mail");
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const messages = await client.searchMail(mailbox, request.query, limit);
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.gmail).host, `mailbox/${mailbox}`, coherentSecret), result: { operation: "mail_search", mailbox, messages } };
      }
      case "mail_read": {
        const mailbox = this.requireMailbox(account, request.mailbox);
        if (account.kind === "mail") {
          const message = await readMail(await this.mailAccess(account, signal, secret), mailbox, request.id);
          return { provenance: this.provenance(account, account.settings.imap.host, `mailbox/${mailbox}/${request.id}`, secret), result: { operation: "mail_read", mailbox, message } };
        }
        const google = account as AccountOfKind<"google">;
        this.requireGoogleScope(google, GOOGLE_SCOPE.gmailRead, "Reading mail");
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const message = await client.readMail(mailbox, request.id);
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.gmail).host, `mailbox/${mailbox}/${request.id}`, coherentSecret), result: { operation: "mail_read", mailbox, message } };
      }
      case "files_list": {
        const google = this.requireGoogle(account);
        this.requireGoogleScope(google, GOOGLE_SCOPE.driveRead, "Listing Drive files");
        const path = normalizeAccountPath(request.path);
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const listed = await client.listFiles(path);
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.drive).host, `path${listed.path}`, coherentSecret), result: { operation: "files_list", ...listed } };
      }
      case "files_read": {
        const google = this.requireGoogle(account);
        this.requireGoogleScope(google, GOOGLE_SCOPE.driveRead, "Reading a Drive file");
        const path = normalizeAccountPath(request.path);
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const file = await client.readFile(path);
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.drive).host, `path${file.path}`, coherentSecret), result: { operation: "files_read", ...file } };
      }
      case "slack_history": {
        if (account.kind !== "slack") throw accountError("scope", "Only a Slack account reads channel history.");
        const channel = this.requireChannel(account, request.channel);
        const client = await this.slackClient(account, signal, secret);
        let resolvedAccount: AccountOfKind<"slack"> = account;
        if (!account.identity) {
          const who = await client.authTest();
          const resolvedIdentity = `${who.team} / ${who.user}`;
          await this.withTransition(async () => {
            const latestSecret = await this.loadSecret(account);
            const latestSecretJson = canonicalSecretSnapshotJson(latestSecret);
            await this.store.mutate((accounts) => {
              const stored = accounts.find((candidate) => candidate.id === account.id);
              if (
                !stored ||
                stored.kind !== "slack" ||
                JSON.stringify(stored.settings) !== expectedGeneration.expectedSettingsJson ||
                latestSecretJson !== expectedGeneration.expectedSecretJson
              ) {
                throw Object.assign(
                  accountError(
                    "conflict",
                    `The credentials or settings of "${account.label}" changed while reading channel history; nothing was saved.`,
                  ),
                  { staleGeneration: true },
                );
              }
              if (stored.identity && stored.identity !== resolvedIdentity) {
                throw Object.assign(
                  accountError(
                    "conflict",
                    `The credentials or settings of "${account.label}" changed while reading channel history; nothing was saved.`,
                  ),
                  { staleGeneration: true },
                );
              }
              if (!stored.identity) stored.identity = resolvedIdentity;
              resolvedAccount = { ...stored, identity: stored.identity };
              return { accounts, result: undefined };
            });
          });
        }
        const messages = await client.history(channel.id, request.limit ?? ACCOUNT_LIMITS.slackHistoryDefault);
        return { provenance: this.provenance(resolvedAccount, new URL(this.bases.slack).host, `channel/${channel.id}`, secret), result: { operation: "slack_history", channel: channel.id, channelLabel: channel.label, messages } };
      }
      case "contact_search": {
        const carddav = this.requireCardDav(account);
        const client = await this.carddavClient(carddav, signal, secret);
        const limit = request.limit ?? CONTACT_LIMITS.searchDefault;
        const found = await client.search(request.query, limit);
        return {
          provenance: this.provenance(account, new URL(carddav.settings.url).host, "contacts", secret),
          result: {
            operation: "contact_search",
            addressBook: found.addressBook,
            contacts: found.contacts,
            truncated: found.truncated,
            skipped: found.skipped,
          },
        };
      }
    }
  }

  private async write(account: AccountConnectorAccount, secret: unknown, request: AccountWriteRequest, signal: AbortSignal): Promise<{ provenance: AccountProvenance; result: AccountWriteResult }> {
    switch (request.operation) {
      case "mail_send": {
        const mail = {
          to: request.to,
          cc: request.cc ?? [],
          subject: request.subject,
          body: request.body,
          ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        };
        const recipients = [...mail.to, ...mail.cc].join(", ");
        if (account.kind === "mail") {
          const sent = await sendMail(await this.mailAccess(account, signal, secret), mail);
          return { provenance: this.provenance(account, account.settings.smtp?.host ?? "", `mail_send/${recipients}`, secret), result: { operation: "mail_send", ...sent } };
        }
        const google = this.requireGoogle(account);
        this.requireGoogleScope(google, GOOGLE_SCOPE.gmailSend, "Sending mail");
        if (!google.identity) throw accountError("auth", "Sign in to this Google account before sending mail (the From address is the signed-in account).");
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const sent = await client.sendMail({ ...mail, from: google.identity });
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.gmail).host, `mail_send/${recipients}`, coherentSecret), result: { operation: "mail_send", ...sent } };
      }
      case "files_write": {
        const google = this.requireGoogle(account);
        this.requireGoogleScope(google, GOOGLE_SCOPE.driveFile, "Writing a Drive file");
        const path = normalizeAccountPath(request.path);
        const { client, account: coherentGoogle, secret: coherentSecret } = await this.googleClient(google, signal, secret);
        const written = await client.writeFile(path, request.content);
        return { provenance: this.provenance(coherentGoogle, new URL(this.bases.googleApi.driveUpload).host, `path${written.path}`, coherentSecret), result: { operation: "files_write", ...written } };
      }
      case "slack_post": {
        if (account.kind !== "slack") throw accountError("scope", "Only a Slack account posts to a channel.");
        const channel = this.requireChannel(account, request.channel);
        const posted = await (await this.slackClient(account, signal, secret)).post(channel.id, request.text);
        return { provenance: this.provenance(account, new URL(this.bases.slack).host, `channel/${channel.id}`, secret), result: { operation: "slack_post", channel: channel.id, ts: posted.ts } };
      }
      case "contact_update": {
        const carddav = this.requireCardDav(account);
        const client = await this.carddavClient(carddav, signal, secret);
        const current = await client.rawContact(request.id);
        if (current.etag && current.etag !== request.expectedEtag) {
          throw accountError("conflict", "The contact changed on the CardDAV server after it was read, so nothing was overwritten. Search again and re-check the contact.");
        }
        const uid = vcardUidOf(current.raw);
        if (!uid) throw accountError("conflict", "The contact has no UID on the server, so Orvlet will not overwrite it.");
        let existing;
        try {
          existing = parseVCard(current.raw);
        } catch (error) {
          throw accountError("malformed", error instanceof Error ? error.message : "The contact could not be read.");
        }
        const { organization: _oldOrganization, title: _oldTitle, ...unchangedFields } = existing.contact;
        const organization = request.organization !== undefined ? request.organization.trim() : existing.contact.organization;
        const title = request.title !== undefined ? request.title.trim() : existing.contact.title;
        const contact = {
          ...unchangedFields,
          id: request.id,
          uid,
          etag: current.etag ?? request.expectedEtag,
          name: request.name,
          ...(organization ? { organization } : {}),
          ...(title ? { title } : {}),
          emails: request.emails !== undefined ? request.emails.map((value) => ({ value })) : existing.contact.emails,
          phones: request.phones !== undefined ? request.phones.map((value) => ({ value })) : existing.contact.phones,
        };
        const note = request.note !== undefined ? request.note || undefined : existing.note;
        let body: string;
        try {
          body = updateVCardFields(current.raw, contact, new Date(this.now()).toISOString(), note);
        } catch (error) {
          throw accountError("malformed", error instanceof Error ? error.message : "The contact could not be prepared.");
        }
        validateVCardSize(body);
        const written = await client.updateContact(current.href, body, current.etag ?? request.expectedEtag);
        return {
          provenance: this.provenance(account, new URL(carddav.settings.url).host, `contact/${request.id}`, secret),
          result: {
            operation: "contact_update",
            id: written.href,
            uid,
            ...(written.etag ? { etag: written.etag } : {}),
          },
        };
      }
    }
  }

  private requireGoogle(account: AccountConnectorAccount): AccountOfKind<"google"> {
    if (account.kind !== "google") throw accountError("scope", `A ${account.kind} account has no files.`);
    return account;
  }

  // ── Clients and secrets ──

  private async mailAccess(account: AccountOfKind<"mail">, signal: AbortSignal, secret?: unknown): Promise<MailAccountAccess> {
    const loaded = (secret ?? (await this.loadSecret(account))) as SecretOf<"mail"> | null;
    if (!loaded?.password) throw accountError("auth", "The account's password is not saved. Update it in Settings → Connectors → Accounts.");
    return { account, password: loaded.password, signal, ...(this.options.tlsCa ? { tlsCa: this.options.tlsCa } : {}) };
  }

  private async slackClient(account: AccountOfKind<"slack">, signal: AbortSignal, secret?: unknown): Promise<SlackClient> {
    const loaded = (secret ?? (await this.loadSecret(account))) as SecretOf<"slack"> | null;
    if (!loaded?.token) throw accountError("auth", "The account's Slack token is not saved. Update it in Settings → Connectors → Accounts.");
    return new SlackClient({ fetch: this.fetch, signal, token: loaded.token, baseUrl: this.bases.slack });
  }

  private async googleClient(
    account: AccountOfKind<"google">,
    signal: AbortSignal,
    secret?: unknown,
  ): Promise<{ client: GoogleClient; account: AccountOfKind<"google">; secret: SecretOf<"google"> }> {
    const refreshed = await this.googleAccessTokenWithGeneration(account, secret);
    return {
      client: new GoogleClient({ fetch: this.fetch, signal, accessToken: refreshed.accessToken, bases: this.bases.googleApi }),
      account: refreshed.account,
      secret: refreshed.secret,
    };
  }

  /** The cached access token plus verified credential generation and coherent (account, secret) pair. */
  private async googleAccessTokenWithGeneration(
    account: AccountOfKind<"google">,
    preloadedSecret?: unknown,
  ): Promise<{ accessToken: string; generation: OAuthCredentialGeneration; account: AccountOfKind<"google">; secret: SecretOf<"google"> }> {
    const secret = (preloadedSecret ?? (await this.loadSecret(account))) as SecretOf<"google"> | null;
    const transitionConflict = await this.transitionConflictOf(account, secret);
    if (transitionConflict) throw accountError("conflict", transitionConflict);
    if (!secret?.clientSecret) throw accountError("auth", "The client secret of this Google account is not saved. Update it in Settings → Connectors → Accounts.");
    if (!secret.refreshToken) throw accountError("auth", "This Google account is not signed in. Sign in again in Settings → Connectors → Accounts.");
    const grantProblem = oauthGrantConflictMessage({ account, refreshToken: secret.refreshToken, requireBoundGrant: false });
    if (grantProblem) throw accountError("conflict", grantProblem);
    const expected: OAuthCredentialGeneration = {
      grantId: account.oauthGrant?.id ?? null,
      refreshToken: secret.refreshToken,
      grantKey: googleGrantKey(account.settings, secret.clientSecret, secret.refreshToken),
    };
    const cached = this.tokens.get(account.id);
    if (cached && cached.grantKey === expected.grantKey && cached.expiresAt - this.now() > 60_000) {
      return {
        accessToken: cached.accessToken,
        generation: expected,
        account: structuredClone(account),
        secret: structuredClone(secret),
      };
    }
    let tokens;
    try {
      tokens = await refreshGoogleToken({
        http: { fetch: this.fetch, signal: AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs), origin: new URL(this.bases.googleOAuth.token).origin },
        endpoint: this.bases.googleOAuth.token,
        clientId: account.settings.clientId,
        clientSecret: secret.clientSecret,
        refreshToken: secret.refreshToken,
        now: this.now(),
      });
    } catch (error) {
      if ((error as { revoked?: boolean } | null)?.revoked) {
        await this.withTransition(async () => {
          const latestAccount = (await this.store.read()).accounts.find((candidate) => candidate.id === account.id);
          const latestSecret = (await this.loadSecret(account)) as SecretOf<"google"> | null;
          const latestGrantKey =
            latestAccount?.kind === "google" && latestSecret?.clientSecret && latestSecret.refreshToken
              ? googleGrantKey(latestAccount.settings, latestSecret.clientSecret, latestSecret.refreshToken)
              : null;
          if (
            !latestAccount ||
            latestAccount.kind !== "google" ||
            !matchesOAuthCredentialGeneration({
              expected,
              currentGrantId: latestAccount.oauthGrant?.id,
              currentRefreshToken: latestSecret?.refreshToken,
              currentGrantKey: latestGrantKey,
            })
          ) {
            (error as AccountConnectorError & { staleGeneration?: boolean }).staleGeneration = true;
            return;
          }
          await this.saveSecret(account.id, { clientSecret: latestSecret!.clientSecret });
          await this.store.mutate((accounts) => {
            const stored = accounts.find((candidate) => candidate.id === account.id);
            if (stored && stored.kind === "google" && (stored.oauthGrant?.id ?? null) === expected.grantId) {
              delete stored.oauthGrant;
            }
            return { accounts, result: undefined };
          }).catch(() => undefined);
          delete account.oauthGrant;
          if (this.tokens.get(account.id)?.grantKey === expected.grantKey) this.tokens.delete(account.id);
          this.statuses.set(account.id, {
            status: "signInNeeded",
            lastError: redactSecrets(error instanceof Error ? error.message : String(error), accountSecretValues(secret as Record<string, unknown>)),
          });
        });
      }
      throw error;
    }
    return this.withTransition(async () => {
      const latestAccount = (await this.store.read()).accounts.find((candidate) => candidate.id === account.id);
      const latestSecret = (await this.loadSecret(account)) as SecretOf<"google"> | null;
      const latestGrantKey =
        latestAccount?.kind === "google" && latestSecret?.clientSecret && latestSecret.refreshToken
          ? googleGrantKey(latestAccount.settings, latestSecret.clientSecret, latestSecret.refreshToken)
          : null;
      if (
        latestAccount?.kind === "google" &&
        latestSecret?.clientSecret &&
        latestSecret.refreshToken &&
        matchesOAuthCredentialGeneration({
          expected,
          currentGrantId: latestAccount.oauthGrant?.id,
          currentRefreshToken: latestSecret.refreshToken,
          currentGrantKey: latestGrantKey,
        })
      ) {
        const effectiveRefreshToken = tokens.refreshToken ?? expected.refreshToken;
        let nextGrant = latestAccount.oauthGrant;
        if (tokens.refreshToken && tokens.refreshToken !== expected.refreshToken) {
          const rotatedToken = tokens.refreshToken;
          const prevGrant = latestAccount.oauthGrant;
          nextGrant = prevGrant ? rotateOAuthGrantBinding(prevGrant, account.id, rotatedToken) : undefined;
          if (nextGrant) {
            await this.store.mutate((accounts) => {
              const stored = accounts.find((candidate) => candidate.id === account.id);
              if (stored && stored.kind === "google" && stored.oauthGrant?.id === prevGrant?.id) {
                stored.oauthGrant = nextGrant;
              }
              return { accounts, result: undefined };
            });
          }
          try {
            await this.saveSecret(account.id, { clientSecret: latestSecret.clientSecret, refreshToken: rotatedToken });
          } catch (saveErr) {
            if (prevGrant) {
              await this.store.mutate((accounts) => {
                const stored = accounts.find((candidate) => candidate.id === account.id);
                if (stored && stored.kind === "google" && stored.oauthGrant?.id === nextGrant?.id) {
                  stored.oauthGrant = prevGrant;
                }
                return { accounts, result: undefined };
              }).catch(() => undefined);
            }
            throw saveErr;
          }
        }
        const coherentAccount: AccountOfKind<"google"> = {
          ...structuredClone(latestAccount),
          ...(nextGrant ? { oauthGrant: nextGrant } : {}),
        };
        const coherentSecret: SecretOf<"google"> = {
          clientSecret: latestSecret.clientSecret,
          refreshToken: effectiveRefreshToken,
        };
        const nextGrantKey = googleGrantKey(latestAccount.settings, latestSecret.clientSecret, effectiveRefreshToken);
        this.tokens.set(account.id, {
          accessToken: tokens.accessToken,
          expiresAt: tokens.expiresAt,
          grantKey: nextGrantKey,
        });
        return {
          accessToken: tokens.accessToken,
          generation: { grantId: coherentAccount.oauthGrant?.id ?? null, refreshToken: effectiveRefreshToken, grantKey: nextGrantKey },
          account: coherentAccount,
          secret: coherentSecret,
        };
      }
      if (
        latestAccount?.kind === "google" &&
        latestSecret?.clientSecret &&
        latestSecret.refreshToken &&
        (latestAccount.oauthGrant?.id ?? null) === expected.grantId &&
        latestSecret.refreshToken !== expected.refreshToken &&
        googleGrantKey(latestAccount.settings, latestSecret.clientSecret, expected.refreshToken) === expected.grantKey &&
        !oauthGrantConflictMessage({ account: latestAccount, refreshToken: latestSecret.refreshToken, requireBoundGrant: false })
      ) {
        const winnerCached = this.tokens.get(account.id);
        const chosenAccess = winnerCached && winnerCached.grantKey === latestGrantKey ? winnerCached.accessToken : tokens.accessToken;
        return {
          accessToken: chosenAccess,
          generation: { grantId: expected.grantId, refreshToken: latestSecret.refreshToken, grantKey: latestGrantKey! },
          account: structuredClone(latestAccount),
          secret: structuredClone(latestSecret),
        };
      }
      throw accountError("conflict", `The OAuth sign-in state for "${account.label}" changed while refreshing credentials; nothing was run.`);
    });
  }

  private requireCardDav(account: AccountConnectorAccount): AccountOfKind<"carddav"> {
    if (account.kind !== "carddav") throw accountError("resource", `A ${account.kind} account has no contacts.`);
    return account;
  }

  private async carddavClient(account: AccountOfKind<"carddav">, signal: AbortSignal, secret?: unknown): Promise<CardDavClient> {
    const loaded = (secret ?? (await this.loadSecret(account))) as SecretOf<"carddav"> | null;
    if (!loaded?.password) throw accountError("auth", "The CardDAV password is not saved. Update it in Settings → Connectors → Accounts.");
    return new CardDavClient({
      baseUrl: account.settings.url,
      ...(account.settings.addressBookUrl ? { addressBookUrl: account.settings.addressBookUrl } : {}),
      username: account.settings.username,
      password: loaded.password,
      fetch: this.fetch,
      signal,
    });
  }

  private invalidateContactImports(accountId: string): void {
    for (const [id, pending] of this.pendingContactImports)
      if (pending.accountId === accountId) this.pendingContactImports.delete(id);
  }

  private pruneContactImports(): void {
    const now = this.now();
    for (const [id, pending] of this.pendingContactImports) {
      if (now - pending.createdAt > CONTACT_LIMITS.previewLifetimeMs) this.pendingContactImports.delete(id);
    }
    while (this.pendingContactImports.size >= CONTACT_LIMITS.previewsMax) {
      const oldest = [...this.pendingContactImports.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
      if (!oldest) break;
      this.pendingContactImports.delete(oldest[0]);
    }
  }

  /** Parse and read only; writes nothing and returns the counts the user must approve. */
  private async requireHealthyCardDav(accountId: string): Promise<{ account: AccountOfKind<"carddav">; secret: unknown }> {
    return this.withTransition(async () => {
      const account = this.requireCardDav(await this.requireAccount(accountId));
      const secret = await this.loadSecret(account);
      const transitionConflict = await this.transitionConflictOf(account, secret);
      if (transitionConflict) throw accountError("conflict", transitionConflict);
      return { account: structuredClone(account), secret: secret ? structuredClone(secret) : null };
    });
  }

  private async previewContactImport(command: Extract<AccountConnectorsCommand, { type: "previewContactImport" }>): Promise<AccountConnectorsCommandResult> {
    const { account, secret } = await this.requireHealthyCardDav(command.accountId);
    await this.refuseOffline();
    const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
    const client = await this.carddavClient(account, signal, secret);
    const plan = await planContactImport({
      client,
      format: command.format,
      content: command.content,
      ...(command.fileName ? { fileName: command.fileName } : {}),
    });
    this.pruneContactImports();
    this.pendingContactImports.set(plan.preview.importId, {
      accountId: account.id,
      addressBook: plan.preview.addressBook,
      items: plan.items,
      createdAt: this.now(),
    });
    return { ok: true, state: await this.getState(null), accountId: account.id, contactImport: plan.preview };
  }

  /** Applies exactly one approved preview; the preview is deleted before the first write. */
  private async applyPendingContactImport(command: Extract<AccountConnectorsCommand, { type: "applyContactImport" }>): Promise<AccountConnectorsCommandResult> {
    const { account, secret } = await this.requireHealthyCardDav(command.accountId);
    await this.refuseOffline();
    const preview = this.pendingContactImports.get(command.importId);
    if (!preview || preview.accountId !== account.id || this.now() - preview.createdAt > CONTACT_LIMITS.previewLifetimeMs) {
      this.pendingContactImports.delete(command.importId);
      throw accountError("notFound", "That import preview expired or was already used. Choose the file and preview it again; nothing was written.");
    }
    // One preview writes at most once, even if two windows press Import at the same time.
    this.pendingContactImports.delete(command.importId);
    const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
    const client = await this.carddavClient(account, signal, secret);
    const result = await applyContactImport({ client, items: preview.items, addressBook: preview.addressBook, now: this.now });
    this.statuses.set(account.id, {
      status: result.conflicts > 0 || result.failed > 0 ? "error" : "ready",
      ...(result.conflicts > 0 || result.failed > 0 ? { lastError: result.messages[0] ?? "Some contacts were not imported." } : {}),
      lastCheckedAt: this.now(),
    });
    const summary = `Imported ${result.created} new and ${result.updated} changed contact(s); ${result.unchanged} unchanged, ${result.conflicts} conflict(s), ${result.failed} failed.`;
    return { ok: true, state: await this.getState(null), accountId: account.id, message: summary, contactImportResult: result };
  }

  /** One bounded read and a local file; no write and no automatic save. */
  private async exportContactAccount(command: Extract<AccountConnectorsCommand, { type: "exportContacts" }>): Promise<AccountConnectorsCommandResult> {
    const { account, secret } = await this.requireHealthyCardDav(command.accountId);
    await this.refuseOffline();
    const signal = AbortSignal.timeout(ACCOUNT_LIMITS.callTimeoutMs);
    const client = await this.carddavClient(account, signal, secret);
    const exported = await exportContacts({ client, format: command.format, now: this.now });
    return { ok: true, state: await this.getState(null), accountId: account.id, contactExport: exported, message: `Read ${exported.contacts} contact(s); choose where to save the file.` };
  }

  private async loadSecret(account: AccountConnectorAccount): Promise<unknown> {
    let raw: string | null;
    try {
      raw = await this.options.credentials.load(accountConnectorSecretKey(account.id));
    } catch (error) {
      this.logger.warn(`[account-connectors] secret of ${account.id} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (raw === null) return null;
    try {
      const parsed = accountConnectorSecretSchemas[account.kind].safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async saveSecret(accountId: string, secret: Record<string, string | undefined>): Promise<void> {
    const compact: Record<string, string> = Object.fromEntries(Object.entries(secret).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
    try {
      await this.options.credentials.save(accountConnectorSecretKey(accountId), JSON.stringify(compact));
    } catch (error) {
      throw accountError("unavailable", `The secret could not be saved, so nothing was stored: ${redactSecrets(error instanceof Error ? error.message : String(error), Object.values(compact))}`);
    }
  }

  private async requireAccount(accountId: string): Promise<AccountConnectorAccount> {
    const account = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
    if (!account) throw accountError("notFound", "This account no longer exists.");
    return account;
  }

  private async refuseOffline(): Promise<void> {
    if (await this.options.isOffline?.()) {
      throw accountError("offline", "Work offline is on, so Orvlet does not connect to this account. Turn off Work offline to use it.");
    }
  }

  private updateStatus(accountId: string, patch: Partial<AccountRuntimeStatus>): void {
    const current = this.statuses.get(accountId) ?? { status: "notChecked" as const };
    const next: AccountRuntimeStatus = { ...current, ...patch };
    if (patch.lastError === undefined && "lastError" in patch) delete next.lastError;
    this.statuses.set(accountId, next);
  }

  /** A failure answer with secrets redacted; an `auth` failure also marks the account in Settings. */
  private async failureOf(error: unknown, accountId: string | undefined, secretValues: string[] = []): Promise<AccountFailure> {
    const values = [...secretValues];
    if (accountId && values.length === 0) {
      const account = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
      if (account) values.push(...accountSecretValues((await this.loadSecret(account)) as Record<string, unknown> | null));
      const cached = this.tokens.get(accountId);
      if (cached) values.push(cached.accessToken);
    }
    const failure = toAccountFailure(error, values);
    const stale = Boolean((error as { staleGeneration?: boolean } | null)?.staleGeneration);
    if (!stale && accountId && error instanceof AccountConnectorError && (failure.code === "auth" || failure.code === "network" || failure.code === "malformed" || failure.code === "scope")) {
      const account = (await this.store.read()).accounts.find((candidate) => candidate.id === accountId);
      const current = this.statuses.get(accountId);
      if (failure.code === "auth") {
        if (!(current?.status === "signInNeeded")) this.statuses.set(accountId, { status: account?.kind === "google" ? "signInNeeded" : "rejected", lastError: failure.message });
      } else if (current?.status !== "ready") {
        this.statuses.set(accountId, { status: "error", lastError: failure.message });
      }
    }
    return failure;
  }
}

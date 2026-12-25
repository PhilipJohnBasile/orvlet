// Settings → Connectors → Accounts on the Local Host (specs/account-connectors.md, "Settings",
// "Microsoft 365 and Google sign-in"): the accounts file, the secrets (saved once, never returned),
// Check, and the PKCE sign-in whose preview is shown before anything is contacted. Row 787 builds
// the Microsoft 365 and Google kinds; the others (row 962) are refused until their clients exist.
import type { OrvletWorkspaceRef } from "@orvlet/shared";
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
  oauthSignInCommitConflictMessage,
  withOAuthTransitionLock,
  writeOAuthSignInClaim,
  type OAuthSignInAttemptSnapshot,
} from "@orvlet/shared/node";
import {
  accountSecretValues,
  type AccountConnectorAccount,
  type AccountConnectorsCommand,
  type AccountConnectorsCommandResult,
  type AccountConnectorsState,
  type AccountConnectorView,
  type AccountOfKind,
  type AccountSignInPreview,
  type AccountSignInStatus,
  type OAuthAccountKind,
} from "@orvlet/shared/account-connectors";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IAccountConnectorsService } from "./accountConnectors.js";
import { isOAuthAccount, type AccountConnectorsHost } from "./accountConnectorsHost.js";
import { AccountConnectorError, redactSecrets, toAccountFailure } from "./accountErrors.js";
import type { AccountSecretStore } from "./accountSecrets.js";
import { validateAccountDraft, type AccountStore } from "./accountStore.js";
import type { FetchLike } from "./httpJson.js";
import { signInPreview } from "./oauthEndpoints.js";
import { exchangeCode, OAUTH_CALLBACK_PATH, startSignIn, type PendingSignIn } from "./oauthFlow.js";

const logger = createServiceLogger("accountConnectors");

export interface AccountConnectorsServiceDeps {
  store: AccountStore;
  secrets: AccountSecretStore;
  host: AccountConnectorsHost;
  fetch?: FetchLike;
  testBase?: string;
  now?: () => number;
  /** Lets a mutation reach the agents' next runtime preferences read (nothing is pushed to a running task). */
  onChanged?: () => void;
}

interface ActiveOAuthSignIn {
  snapshot: OAuthSignInAttemptSnapshot;
  raw: PendingSignIn;
  cancelled: boolean;
  superseded: boolean;
}

export function projectKeyOf(target: Pick<OrvletWorkspaceRef, "workspacePath" | "workspaceIdentity">): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export function createAccountConnectorsService(deps: AccountConnectorsServiceDeps): IAccountConnectorsService & { dispose(): void } {
  const now = deps.now ?? Date.now;
  const pending = new Map<string, ActiveOAuthSignIn>();
  const signIns = new Map<string, AccountSignInStatus>();
  const withTransition = <T>(fn: () => Promise<T>): Promise<T> =>
    withOAuthTransitionLock({ storeKey: deps.store, lockFilePath: deps.store.filePath }, fn);

  const findAccount = async (accountId: string): Promise<AccountConnectorAccount | undefined> =>
    (await deps.store.read()).accounts.find((account) => account.id === accountId);
  const requireOAuth = async (accountId: string): Promise<AccountOfKind<OAuthAccountKind>> => {
    const account = await findAccount(accountId);
    if (!account) throw new Error("This account no longer exists.");
    if (!isOAuthAccount(account)) throw new Error("Only Microsoft 365 and Google accounts sign in with a browser.");
    return account;
  };
  const failureText = (error: unknown, secrets: readonly string[]) => toAccountFailure(error, secrets).message;

  const supersedeInMemory = (accountId: string) => {
    const active = pending.get(accountId);
    if (!active) return;
    active.superseded = true;
    active.cancelled = true;
    active.raw.cancel();
    pending.delete(accountId);
  };

  const state = async (): Promise<AccountConnectorsState> => {
    const { accounts, problem } = await deps.store.read();
    const views: AccountConnectorView[] = [];
    for (const account of accounts) {
      const secret = (await deps.secrets.load(account.kind, account.id)) as Record<string, unknown> | null;
      const transitionConflict = await accountSecretTransitionConflictMessage({
        storeFilePath: deps.store.filePath,
        account,
        secret,
      });
      const hasRefreshToken = typeof secret?.refreshToken === "string";
      const hasSecret = isOAuthAccount(account) ? hasRefreshToken : secret !== null;
      const status = transitionConflict
        ? { status: "error" as const, lastError: transitionConflict }
        : deps.host.statusOf(account, hasRefreshToken);
      const signIn = signIns.get(account.id);
      views.push({ account, hasSecret, ...status, ...(signIn ? { signIn } : {}) });
    }
    return { accounts: views, ...(problem ? { problem } : {}) };
  };

  const finishSignIn = async (account: AccountOfKind<OAuthAccountKind>, entry: ActiveOAuthSignIn): Promise<void> => {
    let secrets: string[] = [];
    try {
      const code = await entry.raw.code;
      if (entry.cancelled) throw new AccountConnectorError("auth", "The sign-in was cancelled.");
      const stored = await deps.secrets.load(account.kind, account.id);
      secrets = accountSecretValues(stored as Record<string, unknown> | null);
      const clientSecret = account.kind === "google" ? (stored as { clientSecret?: string } | null)?.clientSecret : undefined;
      if (account.kind === "google" && !clientSecret) throw new AccountConnectorError("invalid", "Save the Google client secret before signing in.");
      const tokens = await exchangeCode(deps.host.oauthClientFor(account, clientSecret), {
        code,
        codeVerifier: entry.raw.codeVerifier,
        redirectUri: entry.raw.redirectUri,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        now: now(),
      });
      secrets.push(tokens.accessToken, tokens.refreshToken);
      if (entry.cancelled) throw new AccountConnectorError("auth", "The sign-in was cancelled.");
      const identity = await deps.host.clientFor(account).identity({ accessToken: tokens.accessToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      if (entry.cancelled) throw new AccountConnectorError("auth", "The sign-in was cancelled.");
      const oauthGrant = createOAuthGrantBinding(account.id, identity, tokens.refreshToken);
      await withTransition(async () => {
        if (entry.cancelled || entry.superseded || pending.get(account.id)?.snapshot.attemptId !== entry.snapshot.attemptId) {
          throw new AccountConnectorError("conflict", entry.cancelled ? "The sign-in was cancelled." : "Another sign-in superseded this attempt; nothing was overwritten.");
        }
        const latestSecret = (await deps.secrets.load(account.kind, account.id)) as { clientSecret?: string; refreshToken?: string } | null;
        const current = await findAccount(account.id);
        if (!current || current.kind !== account.kind) throw new Error("This account no longer exists.");
        const conflict = await oauthSignInCommitConflictMessage({
          accountsFilePath: deps.store.filePath,
          snapshot: entry.snapshot,
          currentSettingsJson: JSON.stringify(current.settings),
          currentClientSecret: account.kind === "google" ? (latestSecret?.clientSecret ?? null) : null,
          currentGrantId: isOAuthAccount(current) ? (current.oauthGrant?.id ?? null) : null,
          currentIdentity: current.identity ?? null,
          currentRefreshToken: typeof latestSecret?.refreshToken === "string" ? latestSecret.refreshToken : null,
        });
        if (conflict) throw new AccountConnectorError("conflict", conflict);
        const previous = await deps.store.update(async (accounts) => {
          const existing = accounts.find((candidate) => candidate.id === account.id);
          if (!existing || existing.kind !== account.kind) throw new Error("This account no longer exists.");
          return {
            accounts: accounts.map((candidate) => (candidate.id === account.id && isOAuthAccount(candidate) ? { ...candidate, identity, oauthGrant } : candidate)),
            result: { identity: existing.identity, oauthGrant: existing.oauthGrant },
          };
        });
        try {
          await deps.secrets.save(account.kind, account.id, { refreshToken: tokens.refreshToken } as never);
        } catch (saveErr) {
          await deps.store.update(async (accounts) => ({
            accounts: accounts.map((candidate) => {
              if (candidate.id !== account.id || !isOAuthAccount(candidate) || candidate.oauthGrant?.id !== oauthGrant.id) return candidate;
              const stripped = omitIdentity(candidate) as AccountOfKind<OAuthAccountKind>;
              return {
                ...stripped,
                ...(previous.identity ? { identity: previous.identity } : {}),
                ...(previous.oauthGrant ? { oauthGrant: previous.oauthGrant } : {}),
              };
            }),
            result: undefined,
          })).catch(() => undefined);
          throw saveErr;
        }
        await clearOAuthSignInClaim(deps.store.filePath, account.id, entry.snapshot.attemptId);
        deps.host.forgetTokens(account.id);
        deps.host.setStatus(account.id, { status: "ready", lastCheckedAt: now() });
        signIns.set(account.id, { state: "done", identity, at: now() });
      });
      deps.onChanged?.();
    } catch (error) {
      await withTransition(() =>
        clearOAuthSignInClaim(deps.store.filePath, account.id, entry.snapshot.attemptId),
      ).catch(() => undefined);
      if (!entry.superseded && pending.get(account.id)?.snapshot.attemptId === entry.snapshot.attemptId) {
        const message = entry.cancelled ? "The sign-in was cancelled." : redactSecrets(failureText(error, secrets), secrets);
        signIns.set(account.id, { state: "failed", message, at: now() });
        logger.warn(undefined, "sign-in did not complete", { accountId: account.id });
      }
    } finally {
      if (pending.get(account.id)?.snapshot.attemptId === entry.snapshot.attemptId) pending.delete(account.id);
    }
  };

  const run = async (command: AccountConnectorsCommand): Promise<AccountConnectorsCommandResult> => {
    if (command.type === "save") {
      const outcome = await withTransition(async () => {
        const existing = command.accountId ? await findAccount(command.accountId) : undefined;
        if (command.accountId && !existing) return { ok: false as const, message: "This account no longer exists." };
        const validated = validateAccountDraft(command.draft, existing, now());
        if (!validated.ok) return { ok: false as const, message: validated.message };
        const account = validated.account;
        if (!isOAuthAccount(account)) return { ok: false as const, message: "Only Microsoft 365 and Google accounts can be added yet." };
        const hadIncompleteBefore = await hasIncompleteAccountSecretTransition(deps.store.filePath, account.id);
        const previousSecret = existing ? ((await deps.secrets.load(account.kind, account.id)) as Record<string, unknown> | null) : null;
        const clientSecretChanged = Boolean(
          existing &&
            account.kind === "google" &&
            typeof (command.secret as { clientSecret?: unknown } | undefined)?.clientSecret === "string" &&
            previousSecret?.clientSecret !== (command.secret as { clientSecret?: string }).clientSecret,
        );
        const settingsChanged = Boolean(
          existing && JSON.stringify((existing as { settings: unknown }).settings) !== JSON.stringify(account.settings),
        ) || clientSecretChanged;
        const mergedSecretRecord: Record<string, unknown> = { ...previousSecret, ...command.secret };
        if (settingsChanged) delete mergedSecretRecord.refreshToken;
        const nextSecretBinding = computeAccountSecretBinding(account, mergedSecretRecord);
        await beginAccountSecretTransition(deps.store.filePath, { accountId: account.id, op: "save", startedAt: now() });
        if (command.secret && Object.keys(command.secret).length > 0) {
          try {
            await deps.secrets.save(account.kind, account.id, command.secret as never);
          } catch (error) {
            if (!hadIncompleteBefore) {
              const afterSecret = await deps.secrets.load(account.kind, account.id).catch(() => "unknown");
              if (afterSecret !== "unknown" && canonicalSecretSnapshotJson(afterSecret) === canonicalSecretSnapshotJson(previousSecret)) {
                await clearAccountSecretTransition(deps.store.filePath, account.id).catch(() => undefined);
              }
            }
            return { ok: false as const, message: failureText(error, Object.values(command.secret)) };
          }
        }
        if (settingsChanged) {
          supersedeInMemory(account.id);
          await clearOAuthSignInClaim(deps.store.filePath, account.id);
          deps.host.forgetTokens(account.id);
          await deps.secrets.remove(account.id, ["refreshToken"]);
          signIns.delete(account.id);
        }
        await deps.store.update(async (accounts) => {
          const current = accounts.find((candidate) => candidate.id === account.id);
          const merged = { ...(current ? { ...account, projects: current.projects } : account), secretBinding: nextSecretBinding };
          const others = accounts.filter((candidate) => candidate.id !== account.id);
          return {
            accounts: [...others, settingsChanged ? { ...merged, identity: undefined } : merged].map((candidate) =>
              candidate.identity === undefined ? omitIdentity(candidate) : candidate,
            ),
            result: undefined,
          };
        });
        await clearAccountSecretTransition(deps.store.filePath, account.id);
        return { ok: true as const, accountId: account.id, message: settingsChanged ? "Saved. The settings changed, so sign in again." : "Saved." };
      });
      if (!outcome.ok) return { ok: false, state: await state(), message: outcome.message };
      deps.onChanged?.();
      return { ok: true, state: await state(), accountId: outcome.accountId, message: outcome.message };
    }
    if (command.type === "remove") {
      supersedeInMemory(command.accountId);
      await withTransition(async () => {
        await beginAccountSecretTransition(deps.store.filePath, { accountId: command.accountId, op: "remove", startedAt: now() });
        await clearOAuthSignInClaim(deps.store.filePath, command.accountId);
        signIns.delete(command.accountId);
        deps.host.forgetTokens(command.accountId);
        await deps.secrets.remove(command.accountId);
        await deps.store.update(async (accounts) => ({ accounts: accounts.filter((candidate) => candidate.id !== command.accountId), result: undefined }));
        await clearAccountSecretTransition(deps.store.filePath, command.accountId);
      });
      deps.onChanged?.();
      return { ok: true, state: await state(), message: "Removed." };
    }
    if (command.type === "setProject") {
      const updated = await withTransition(async () => {
        const found = await findAccount(command.accountId);
        if (!found) return false;
        await deps.store.update(async (accounts) => ({
          accounts: accounts.map((candidate) => {
            if (candidate.id !== command.accountId) return candidate;
            const projects = candidate.projects.filter((project) => project !== command.project);
            return { ...candidate, projects: command.enabled ? [...projects, command.project] : projects };
          }),
          result: undefined,
        }));
        return true;
      });
      if (!updated) return { ok: false, state: await state(), message: "This account no longer exists." };
      deps.onChanged?.();
      return { ok: true, state: await state() };
    }
    // check
    try {
      const account = await requireOAuth(command.accountId);
      const identity = await deps.host.check(account);
      return { ok: true, state: await state(), message: `Signed in as ${identity}.` };
    } catch (error) {
      return { ok: false, state: await state(), message: failureText(error, []) };
    }
  };

  return {
    getState: state,
    run,
    async previewSignIn(accountId) {
      const account = await requireOAuth(accountId);
      return signInPreview(account, `http://127.0.0.1:<port>${OAUTH_CALLBACK_PATH}`, deps.testBase) satisfies AccountSignInPreview;
    },
    async startSignIn(accountId) {
      return withTransition(async () => {
        const account = await requireOAuth(accountId);
        const stored = (await deps.secrets.load(account.kind, account.id)) as { clientSecret?: string; refreshToken?: string } | null;
        const transitionProblem = await accountSecretTransitionConflictMessage({
          storeFilePath: deps.store.filePath,
          account,
          secret: stored,
        });
        if (transitionProblem) throw new AccountConnectorError("conflict", transitionProblem);
        const clientSecret = account.kind === "google" ? stored?.clientSecret : undefined;
        if (account.kind === "google" && !clientSecret) throw new Error("Save the Google client secret before signing in.");
        supersedeInMemory(accountId);
        const raw = await startSignIn(deps.host.oauthClientFor(account, clientSecret), { now });
        const attemptId = createOAuthSignInAttemptId();
        const snapshot: OAuthSignInAttemptSnapshot = {
          attemptId,
          accountId,
          startedAt: raw.startedAt,
          initialGrantId: account.oauthGrant?.id ?? null,
          initialIdentity: account.identity ?? null,
          initialRefreshToken: typeof stored?.refreshToken === "string" ? stored.refreshToken : null,
          expectedSettingsJson: JSON.stringify(account.settings),
          expectedClientSecret: account.kind === "google" ? (clientSecret ?? null) : null,
        };
        try {
          await writeOAuthSignInClaim(deps.store.filePath, accountId, attemptId, raw.startedAt);
        } catch (err) {
          raw.cancel();
          throw err;
        }
        const entry: ActiveOAuthSignIn = { snapshot, raw, cancelled: false, superseded: false };
        pending.set(accountId, entry);
        const status: AccountSignInStatus = { state: "pending", authorizeUrl: raw.authorizeUrl, redirectUri: raw.redirectUri, startedAt: raw.startedAt, expiresAt: raw.expiresAt };
        signIns.set(accountId, status);
        void finishSignIn(account, entry);
        return status;
      });
    },
    async signInStatus(accountId) {
      return signIns.get(accountId) ?? { state: "idle" };
    },
    async cancelSignIn(accountId) {
      const active = pending.get(accountId);
      if (active) {
        active.cancelled = true;
        active.raw.cancel();
      }
      await withTransition(async () => {
        await clearOAuthSignInClaim(deps.store.filePath, accountId, active?.snapshot.attemptId);
      });
    },
    dispose() {
      for (const active of pending.values()) {
        active.superseded = true;
        active.cancelled = true;
        active.raw.cancel();
      }
      pending.clear();
    },
  };
}

function omitIdentity(account: AccountConnectorAccount): AccountConnectorAccount {
  const { identity: _identity, oauthGrant: _oauthGrant, ...rest } = account as AccountConnectorAccount & { oauthGrant?: unknown };
  return rest as AccountConnectorAccount;
}

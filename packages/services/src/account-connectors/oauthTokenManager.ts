// Generation-fenced OAuth access-token cache, refresh rotation, and check commit
// for the Local Host's Microsoft 365 and Google account connectors (specs/account-connectors.md).
import { createHash } from "node:crypto";
import {
  accountSecretTransitionConflictMessage,
  createOAuthGrantBinding,
  matchesOAuthCredentialGeneration,
  oauthGrantConflictMessage,
  rotateOAuthGrantBinding,
  withOAuthTransitionLock,
  type OAuthCredentialGeneration,
} from "@orvlet/shared/node";
import {
  accountSecretValues,
  type AccountConnectorAccount,
  type AccountConnectorStatus,
  type AccountOfKind,
  type OAuthAccountKind,
} from "@orvlet/shared/account-connectors";
import { accountError, AccountConnectorError, toAccountFailure } from "./accountErrors.js";
import type { AccountSecretStore } from "./accountSecrets.js";
import type { AccountStore } from "./accountStore.js";
import type { AccountServiceClient } from "./clientSupport.js";
import type { FetchLike } from "./httpJson.js";
import { OAUTH_REFRESH_MARGIN_MS, refreshTokens, type OAuthClient } from "./oauthFlow.js";
export interface AccountStatusRecord {
  status: AccountConnectorStatus;
  lastError?: string;
  lastCheckedAt?: number;
}

const isOAuth = (account: AccountConnectorAccount): account is AccountOfKind<OAuthAccountKind> =>
  account.kind === "microsoft365" || account.kind === "google";

export function createOAuthTokenManager(params: {
  store: AccountStore;
  secrets: AccountSecretStore;
  fetch?: FetchLike | undefined;
  now: () => number;
  oauthClientFor: (account: AccountOfKind<OAuthAccountKind>, clientSecret?: string) => OAuthClient;
  clientFor: (account: AccountOfKind<OAuthAccountKind>, pinnedIdentity?: string) => AccountServiceClient;
  statuses: Map<string, AccountStatusRecord>;
  identities: Map<string, string>;
}) {
  const { store, secrets, now, oauthClientFor, clientFor, statuses, identities } = params;
  const tokens = new Map<string, { accessToken: string; expiresAt: number; grantKey: string }>();

  const grantKeyOf = (account: AccountOfKind<OAuthAccountKind>, clientSecret: string | undefined, refreshToken: string): string =>
    createHash("sha256").update(JSON.stringify([account.kind, account.settings, clientSecret ?? null, refreshToken])).digest("hex");

  const withTransition = <T>(fn: () => Promise<T>): Promise<T> =>
    withOAuthTransitionLock({ storeKey: store, lockFilePath: store.filePath }, fn);

  type OAuthLoadedSecret = Awaited<ReturnType<typeof secrets.load<OAuthAccountKind>>>;

  const currentGenerationOf = (candidate: AccountConnectorAccount | undefined, secret: OAuthLoadedSecret | undefined) => {
    if (!candidate || !isOAuth(candidate) || !secret?.refreshToken) return null;
    const cs = candidate.kind === "google" ? (secret as { clientSecret?: string }).clientSecret : undefined;
    if (candidate.kind === "google" && !cs) return null;
    return {
      account: candidate,
      clientSecret: cs,
      grantId: candidate.oauthGrant?.id ?? null,
      refreshToken: secret.refreshToken,
      grantKey: grantKeyOf(candidate, cs, secret.refreshToken),
    };
  };

  const accessTokenFor = async (
    account: AccountOfKind<OAuthAccountKind>,
    preloadedSecret?: OAuthLoadedSecret,
  ): Promise<{
    token: string;
    secrets: string[];
    generation: OAuthCredentialGeneration;
    account: AccountOfKind<OAuthAccountKind>;
    secret: OAuthLoadedSecret;
  }> => {
    const secret = preloadedSecret === undefined ? await secrets.load(account.kind, account.id) : preloadedSecret;
    const secretValues = accountSecretValues(secret as Record<string, unknown> | null);
    const transitionProblem = await accountSecretTransitionConflictMessage({
      storeFilePath: store.filePath,
      account,
      secret,
    });
    if (transitionProblem) throw accountError("conflict", transitionProblem);
    if (!secret?.refreshToken) {
      statuses.set(account.id, { status: "signInNeeded", lastError: "Sign in again." });
      throw accountError("auth", `${account.label} is not signed in. Sign in again in Settings → Connectors → Accounts.`);
    }
    const grantProblem = oauthGrantConflictMessage({ account, refreshToken: secret.refreshToken, requireBoundGrant: false });
    if (grantProblem) throw accountError("conflict", grantProblem);
    const clientSecret = account.kind === "google" ? (secret as { clientSecret: string }).clientSecret : undefined;
    const expected: OAuthCredentialGeneration = {
      grantId: account.oauthGrant?.id ?? null,
      refreshToken: secret.refreshToken,
      grantKey: grantKeyOf(account, clientSecret, secret.refreshToken),
    };
    const cached = tokens.get(account.id);
    if (cached && cached.grantKey === expected.grantKey && cached.expiresAt - OAUTH_REFRESH_MARGIN_MS > now()) {
      return {
        token: cached.accessToken,
        secrets: [...secretValues, cached.accessToken],
        generation: expected,
        account: structuredClone(account),
        secret: structuredClone(secret),
      };
    }
    let refreshed;
    try {
      refreshed = await refreshTokens(oauthClientFor(account, clientSecret), {
        refreshToken: secret.refreshToken,
        ...(params.fetch ? { fetch: params.fetch } : {}),
        now: now(),
      });
    } catch (error) {
      if (error instanceof AccountConnectorError && error.code === "auth") {
        await withTransition(async () => {
          const { accounts } = await store.read();
          const latestSecret = await secrets.load(account.kind, account.id);
          const cur = currentGenerationOf(accounts.find((c) => c.id === account.id), latestSecret);
          if (!cur || !matchesOAuthCredentialGeneration({ expected, currentGrantId: cur.grantId, currentRefreshToken: cur.refreshToken, currentGrantKey: cur.grantKey })) {
            (error as AccountConnectorError & { staleGeneration?: boolean }).staleGeneration = true;
            return;
          }
          if (tokens.get(account.id)?.grantKey === expected.grantKey) tokens.delete(account.id);
          await secrets.remove(account.id, ["refreshToken"]);
          await store.update(async (list) => ({
            accounts: list.map((c) => {
              if (c.id !== account.id || !isOAuth(c) || (c.oauthGrant?.id ?? null) !== expected.grantId) return c;
              const { oauthGrant: _g, ...rest } = c;
              return rest;
            }),
            result: undefined,
          })).catch(() => undefined);
          statuses.set(account.id, { status: "signInNeeded", lastError: "Sign in again.", lastCheckedAt: now() });
        });
      }
      throw error;
    }
    return withTransition(async () => {
      const { accounts } = await store.read();
      const latestSecret = await secrets.load(account.kind, account.id);
      const cur = currentGenerationOf(accounts.find((c) => c.id === account.id), latestSecret);
      if (cur && matchesOAuthCredentialGeneration({ expected, currentGrantId: cur.grantId, currentRefreshToken: cur.refreshToken, currentGrantKey: cur.grantKey })) {
        const effectiveRefreshToken = refreshed.refreshToken ?? expected.refreshToken;
        const nextGrantKey = grantKeyOf(cur.account, cur.clientSecret, effectiveRefreshToken);
        let nextGrant = cur.account.oauthGrant;
        if (refreshed.refreshToken && refreshed.refreshToken !== expected.refreshToken) {
          const rotatedToken = refreshed.refreshToken;
          const prevGrant = cur.account.oauthGrant;
          nextGrant = prevGrant ? rotateOAuthGrantBinding(prevGrant, account.id, rotatedToken) : undefined;
          if (nextGrant) {
            await store.update(async (list) => ({
              accounts: list.map((c) => (c.id === account.id && isOAuth(c) && c.oauthGrant?.id === prevGrant?.id ? { ...c, oauthGrant: nextGrant } : c)),
              result: undefined,
            }));
          }
          try {
            await secrets.save(account.kind, account.id, { refreshToken: rotatedToken } as never);
          } catch (saveErr) {
            if (prevGrant) {
              await store.update(async (list) => ({
                accounts: list.map((c) => (c.id === account.id && isOAuth(c) && c.oauthGrant?.id === nextGrant?.id ? { ...c, oauthGrant: prevGrant } : c)),
                result: undefined,
              })).catch(() => undefined);
            }
            throw saveErr;
          }
        }
        const coherentAccount: AccountOfKind<OAuthAccountKind> = {
          ...structuredClone(cur.account),
          ...(nextGrant ? { oauthGrant: nextGrant } : {}),
        };
        const coherentSecret = (
          cur.account.kind === "google"
            ? { clientSecret: cur.clientSecret!, refreshToken: effectiveRefreshToken }
            : { refreshToken: effectiveRefreshToken }
        ) as OAuthLoadedSecret;
        tokens.set(account.id, { accessToken: refreshed.accessToken, expiresAt: refreshed.expiresAt, grantKey: nextGrantKey });
        return {
          token: refreshed.accessToken,
          secrets: [...secretValues, refreshed.accessToken, ...(refreshed.refreshToken ? [refreshed.refreshToken] : [])],
          generation: { grantId: cur.grantId, refreshToken: effectiveRefreshToken, grantKey: nextGrantKey },
          account: coherentAccount,
          secret: coherentSecret,
        };
      }
      if (
        cur &&
        cur.grantId === expected.grantId &&
        cur.refreshToken !== expected.refreshToken &&
        grantKeyOf(cur.account, cur.clientSecret, expected.refreshToken) === expected.grantKey &&
        !oauthGrantConflictMessage({ account: cur.account, refreshToken: cur.refreshToken, requireBoundGrant: false })
      ) {
        const winnerCached = tokens.get(account.id);
        const chosenAccess = winnerCached && winnerCached.grantKey === cur.grantKey ? winnerCached.accessToken : refreshed.accessToken;
        return {
          token: chosenAccess,
          secrets: [...secretValues, chosenAccess, ...(refreshed.refreshToken ? [refreshed.refreshToken] : [])],
          generation: { grantId: cur.grantId, refreshToken: cur.refreshToken, grantKey: cur.grantKey },
          account: structuredClone(cur.account),
          secret: structuredClone(latestSecret),
        };
      }
      throw accountError("conflict", `The OAuth sign-in state for "${account.label}" changed while refreshing credentials; nothing was run.`);
    });
  };

  const checkAccount = async (account: AccountOfKind<OAuthAccountKind>): Promise<string> => {
    const { token, secrets: secretValues, generation } = await accessTokenFor(account);
    let identity: string;
    try {
      identity = await clientFor(account).identity({ accessToken: token, ...(params.fetch ? { fetch: params.fetch } : {}) });
    } catch (error) {
      const failure = toAccountFailure(error, secretValues);
      const stale = Boolean((error as { staleGeneration?: boolean } | null)?.staleGeneration);
      if (!stale && tokens.get(account.id)?.grantKey === generation.grantKey) {
        statuses.set(account.id, { status: failure.code === "auth" ? "rejected" : "error", lastError: failure.message, lastCheckedAt: now() });
      }
      throw error;
    }
    await withTransition(async () => {
      const latestSecret = await secrets.load(account.kind, account.id);
      await store.update(async (accounts) => {
        const cur = currentGenerationOf(accounts.find((c) => c.id === account.id), latestSecret);
        if (!cur || !matchesOAuthCredentialGeneration({ expected: generation, currentGrantId: cur.grantId, currentRefreshToken: cur.refreshToken, currentGrantKey: cur.grantKey })) {
          throw accountError("conflict", `The sign-in state of "${account.label}" changed while checking; run Check again.`);
        }
        const nextGrant =
          cur.account.oauthGrant && cur.account.oauthGrant.identity === identity
            ? rotateOAuthGrantBinding(cur.account.oauthGrant, cur.account.id, cur.refreshToken)
            : createOAuthGrantBinding(cur.account.id, identity, cur.refreshToken);
        return {
          accounts: accounts.map((c) => (c.id === account.id && isOAuth(c) ? { ...c, identity, oauthGrant: nextGrant } : c)),
          result: undefined,
        };
      });
      identities.set(account.id, identity);
      statuses.set(account.id, { status: "ready", lastCheckedAt: now() });
    });
    return identity;
  };

  return {
    accessTokenFor,
    checkAccount,
    hasCachedGrantKey: (accountId: string, grantKey: string) => tokens.get(accountId)?.grantKey === grantKey,
    deleteToken: (accountId: string) => tokens.delete(accountId),
  };
}

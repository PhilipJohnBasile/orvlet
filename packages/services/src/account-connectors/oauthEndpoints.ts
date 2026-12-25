// The public endpoints of Microsoft identity / Graph and Google OAuth / Gmail / Drive
// (specs/account-connectors.md, "Endpoints"), and the test-only loopback base URL that stands in
// for them (`ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL`, "Test-only service base URL"). Orvlet
// ships nothing but these names: the client registration is the user's own.
import {
  OAUTH_SCOPE_DESCRIPTIONS,
  type AccountOfKind,
  type AccountSignInPreview,
  type GoogleScope,
  type MicrosoftScope,
  type OAuthAccountKind,
} from "@orvlet/shared/account-connectors";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("accountConnectors.endpoints");

export const ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV = "ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL";

export interface OAuthServiceEndpoints {
  authorization: string;
  token: string;
  /** Where the signed-in identity is read after the code exchange (Graph `/me`, Google `userinfo`). */
  identity: string;
  /** Microsoft Graph v1.0 root or the Gmail API root. */
  api: string;
  /** Google only: Drive API root and its upload root. */
  driveApi?: string;
  driveUpload?: string;
  /** Every host a request of this account may reach. */
  hosts: string[];
}

let warnedInvalidBase: string | undefined;

/** The loopback stand-in base, or undefined when the variable is unset or not a loopback `http:` URL. */
export function resolveTestApiBase(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env[ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV]?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" && /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(url.hostname) && !url.search && !url.hash) {
      return url.toString().replace(/\/+$/u, "");
    }
  } catch {
    // reported below
  }
  if (warnedInvalidBase !== raw) {
    warnedInvalidBase = raw;
    logger.warn(undefined, `${ACCOUNT_CONNECTORS_TEST_API_BASE_URL_ENV} is ignored: it must be an http:// URL on 127.0.0.1, localhost or [::1].`);
  }
  return undefined;
}

export function microsoftEndpoints(tenant: string, testBase?: string): OAuthServiceEndpoints {
  if (testBase) {
    const host = new URL(testBase).hostname;
    return {
      authorization: `${testBase}/microsoft/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
      token: `${testBase}/microsoft/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      identity: `${testBase}/microsoft/graph/v1.0/me`,
      api: `${testBase}/microsoft/graph/v1.0`,
      hosts: [host],
    };
  }
  return {
    authorization: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    identity: "https://graph.microsoft.com/v1.0/me",
    api: "https://graph.microsoft.com/v1.0",
    hosts: ["login.microsoftonline.com", "graph.microsoft.com"],
  };
}

export function googleEndpoints(testBase?: string): OAuthServiceEndpoints {
  if (testBase) {
    const host = new URL(testBase).hostname;
    return {
      authorization: `${testBase}/google/o/oauth2/v2/auth`,
      token: `${testBase}/google/token`,
      identity: `${testBase}/google/userinfo`,
      api: `${testBase}/google/gmail/v1`,
      driveApi: `${testBase}/google/drive/v3`,
      driveUpload: `${testBase}/google/upload/drive/v3`,
      hosts: [host],
    };
  }
  return {
    authorization: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    identity: "https://openidconnect.googleapis.com/v1/userinfo",
    api: "https://gmail.googleapis.com/gmail/v1",
    driveApi: "https://www.googleapis.com/drive/v3",
    driveUpload: "https://www.googleapis.com/upload/drive/v3",
    hosts: ["accounts.google.com", "oauth2.googleapis.com", "openidconnect.googleapis.com", "gmail.googleapis.com", "www.googleapis.com"],
  };
}

export function endpointsFor(account: AccountOfKind<OAuthAccountKind>, testBase?: string): OAuthServiceEndpoints {
  return account.kind === "microsoft365" ? microsoftEndpoints(account.settings.tenant, testBase) : googleEndpoints(testBase);
}

/** The service host named in provenance and errors. */
export function serviceLabel(kind: OAuthAccountKind): string {
  return kind === "microsoft365" ? "Microsoft Graph" : "Google";
}

/** What the sign-in will do, with every scope explained in plain English; nothing is contacted. */
export function signInPreview(account: AccountOfKind<OAuthAccountKind>, redirectUri: string, testBase?: string): AccountSignInPreview {
  const endpoints = endpointsFor(account, testBase);
  const scopes = (account.settings.scopes as readonly (MicrosoftScope | GoogleScope)[]).map((scope) => ({
    scope,
    description: OAUTH_SCOPE_DESCRIPTIONS[scope],
  }));
  return {
    accountId: account.id,
    kind: account.kind,
    clientId: account.settings.clientId,
    authorizationEndpoint: endpoints.authorization,
    tokenEndpoint: endpoints.token,
    ...(account.kind === "microsoft365" ? { tenant: account.settings.tenant } : {}),
    ...(account.settings.loginHint ? { loginHint: account.settings.loginHint } : {}),
    scopes,
    redirectUri,
  };
}

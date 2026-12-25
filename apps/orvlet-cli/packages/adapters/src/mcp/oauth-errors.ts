import {
  InsufficientScopeError,
  SdkErrorCode,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

/**
 * Stability of the interactive authorization requirement.
 *
 * `Symbol.for` registers in the global symbol registry: when a bundler double or multi-version load causes two copies of the same process's
 * adapter code, both parts resolve to the same symbol; `instanceof` cannot do this. The SDK uses the same approach at the transport
 * auth seam (`Symbol.for("mcp.authSeamEscape")`), and `markAuthSeamEscape()`
 * is identity-preserving. That is why our brand passes through the SDK drop to the layout.
 */
const INTERACTIVE_REQUIRED_BRAND = Symbol.for("orvlet.mcp.oauth.interactiveAuthorizationRequired");
const TEMPORARY_REFRESH_FAILURE_BRAND = Symbol.for("orvlet.mcp.oauth.temporaryRefreshFailure");

const MCP_OAUTH_INTERACTIVE_REQUIRED_ERROR_CODE = "MCP_OAUTH_INTERACTIVE_REQUIRED";
const MCP_OAUTH_TEMPORARY_REFRESH_FAILURE_ERROR_CODE = "MCP_OAUTH_TEMPORARY_REFRESH_FAILURE";

export type McpOAuthInteractiveRequiredReason =
  | "no_credentials"
  | "no_refresh_token"
  | "invalid_grant"
  | "invalid_client"
  | "issuer_changed"
  | "insufficient_scope"
  | "unauthorized"
  | "legacy_provider_seam";

interface McpOAuthInteractiveRequiredError extends Error {
  code: typeof MCP_OAUTH_INTERACTIVE_REQUIRED_ERROR_CODE;
  reason: McpOAuthInteractiveRequiredReason;
  requiredScope?: string;
  resourceMetadataUrl?: string;
}

interface McpOAuthTemporaryRefreshFailureError extends Error {
  code: typeof MCP_OAUTH_TEMPORARY_REFRESH_FAILURE_ERROR_CODE;
}

export function createInteractiveAuthorizationRequiredError(input: {
  cause?: unknown;
  reason: McpOAuthInteractiveRequiredReason;
  requiredScope?: string;
  resourceMetadataUrl?: string;
  serverName: string;
}): McpOAuthInteractiveRequiredError {
  const error = new Error(
    `MCP server ${input.serverName} requires interactive OAuth authorization (${input.reason})`,
    input.cause === undefined ? undefined : { cause: input.cause },
  ) as McpOAuthInteractiveRequiredError;
  Object.defineProperty(error, INTERACTIVE_REQUIRED_BRAND, {
    configurable: true,
    value: true,
  });
  error.code = MCP_OAUTH_INTERACTIVE_REQUIRED_ERROR_CODE;
  error.reason = input.reason;
  if (input.requiredScope) error.requiredScope = input.requiredScope;
  if (input.resourceMetadataUrl) error.resourceMetadataUrl = input.resourceMetadataUrl;
  return error;
}

/**
 * reactive refresh The network / 5xx and failure.
 *
 * and `interactiveRequired` It must be distinguished: temporary AS Failure does not represent grant Failed to translate it into interacting authorization
 * It does not mean to interrupt the user; but to return the old ones that were rejected by the resource server token It must occur for the second time 401.
 */
export function createTemporaryRefreshFailureError(input: {
  cause?: unknown;
  serverName: string;
}): McpOAuthTemporaryRefreshFailureError {
  const error = new Error(
    `MCP server ${input.serverName} OAuth token refresh failed temporarily`,
    input.cause === undefined ? undefined : { cause: input.cause },
  ) as McpOAuthTemporaryRefreshFailureError;
  Object.defineProperty(error, TEMPORARY_REFRESH_FAILURE_BRAND, {
    configurable: true,
    value: true,
  });
  error.code = MCP_OAUTH_TEMPORARY_REFRESH_FAILURE_ERROR_CODE;
  return error;
}

function isInteractiveAuthorizationRequiredError(
  error: unknown,
): error is McpOAuthInteractiveRequiredError {
  return hasBrand(error, INTERACTIVE_REQUIRED_BRAND);
}

function isTemporaryRefreshFailureError(
  error: unknown,
): error is McpOAuthTemporaryRefreshFailureError {
  return hasBrand(error, TEMPORARY_REFRESH_FAILURE_BRAND);
}

export interface InteractiveAuthorizationTrigger {
  reason: McpOAuthInteractiveRequiredReason;
  requiredScope?: string;
  resourceMetadataUrl?: string;
}

/**
 * The connection period / Operating time errors are classified as “Required Interaction Authorization”.
 *
 * pure AuthProvider down SDK Only these kinds of certainty verification errors may be given:
 * - We throw ourselves `interactiveRequired`(token The lack, invalid_grant, invalid_client);
 * - After the re-examination 401 of `SdkHttpError(ClientHttpAuthentication)`;
 * - no `onUnauthorized` The time `UnauthorizedError`(The Defence Route;
 * - Streamable HTTP 403 of `InsufficientScopeError`(with requiredScope).
 *
 * `temporaryRefreshFailure` The indication is not in this list: it must retain the evidence and fail as originally.
 */
export function classifyInteractiveAuthorizationTrigger(
  error: unknown,
): InteractiveAuthorizationTrigger | undefined {
  if (isTemporaryRefreshFailureError(error)) return undefined;
  if (isInteractiveAuthorizationRequiredError(error)) {
    return {
      reason: error.reason,
      ...(error.requiredScope ? { requiredScope: error.requiredScope } : {}),
      ...(error.resourceMetadataUrl ? { resourceMetadataUrl: error.resourceMetadataUrl } : {}),
    };
  }
  if (error instanceof InsufficientScopeError) {
    return {
      reason: "insufficient_scope",
      ...(error.requiredScope ? { requiredScope: error.requiredScope } : {}),
      ...(error.resourceMetadataUrl
        ? { resourceMetadataUrl: String(error.resourceMetadataUrl) }
        : {}),
    };
  }
  if (error instanceof UnauthorizedError) return { reason: "unauthorized" };
  if (isSdkAuthenticationHttpError(error)) return { reason: "unauthorized" };
  // cause The Chain: SDK in some seam The package errors, classification cannot only look at the most external layer.
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause !== undefined && cause !== error) {
    return classifyInteractiveAuthorizationTrigger(cause);
  }
  return undefined;
}

/** After the re-examination 401: `SdkHttpError(SdkErrorCode.ClientHttpAuthentication)`. by code Compared, not dependent instanceof. */
function isSdkAuthenticationHttpError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === SdkErrorCode.ClientHttpAuthentication;
}

function hasBrand(error: unknown, brand: symbol): boolean {
  return (typeof error === "object" && error !== null) || typeof error === "function"
    ? (error as Record<symbol, unknown>)[brand] === true
    : false;
}

const SIGN_IN_CONSENT_REQUIRED_BRAND = Symbol.for("orvlet.mcp.oauth.signInConsentRequired");

/**
 * The server asks for an OAuth sign-in that the user has not allowed yet (`signInConsent: "ask"`,
 * specs/mcp-oauth-storage.md, "Sign-in consent"). Nothing was discovered, registered or opened.
 * This adapter runs in the desktop's agent and in the standalone CLI, and does not know which, so
 * the message names the way to allow the sign-in in each (the desktop shows its own text for the
 * `oauth_consent_required` failure kind and this message only as technical details).
 */
export function createSignInConsentRequiredError(serverName: string): Error {
  const error = new Error(
    `MCP server ${serverName} asks for an OAuth sign-in that has not been allowed. Orvlet has not registered a client or started a sign-in. To allow it, run \`orvlet mcp login ${serverName}\`, or choose Allow sign-in in Settings → MCP in the Orvlet app.`,
  );
  Object.defineProperty(error, SIGN_IN_CONSENT_REQUIRED_BRAND, { configurable: true, value: true });
  return error;
}

export function isSignInConsentRequiredError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[SIGN_IN_CONSENT_REQUIRED_BRAND] === true
  );
}

/** The status failure kind of an interactive sign-in that did not complete. */
export function interactiveAuthorizationFailureKind(
  error: unknown,
): "oauth_consent_required" | "oauth_authorization_failed" {
  return isSignInConsentRequiredError(error) ? "oauth_consent_required" : "oauth_authorization_failed";
}

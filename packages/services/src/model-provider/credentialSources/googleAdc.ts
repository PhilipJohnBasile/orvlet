// Google Application Default Credentials for Vertex AI providers
// (specs/cloud-provider-credentials.md, "Google Application Default Credentials").

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { CredentialSourceError } from "./credentialCommand.js";

export const GOOGLE_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const GOOGLE_DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const ASSERTION_LIFETIME_SECONDS = 3_600;

export interface GoogleAccessToken {
  readonly accessToken: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
  /** `quota_project_id` of the credentials file, sent as `x-goog-user-project`. */
  readonly quotaProject?: string;
}

export interface GoogleAdcEnvironment {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => number;
}

const LOGIN_HINT = "Run `gcloud auth application-default login` again.";

/** The credentials file: the provider's setting, else GOOGLE_APPLICATION_CREDENTIALS, else gcloud's file. */
export function googleCredentialsPath(credentialsFile: string | undefined, environment: GoogleAdcEnvironment): string {
  return (
    credentialsFile ||
    environment.env.GOOGLE_APPLICATION_CREDENTIALS ||
    join(environment.homeDir, ".config", "gcloud", "application_default_credentials.json")
  );
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function tokenEndpoint(value: unknown): URL {
  let url: URL;
  try {
    url = new URL(typeof value === "string" && value ? value : GOOGLE_DEFAULT_TOKEN_URI);
  } catch {
    throw new CredentialSourceError("The Google credentials file has an invalid token_uri.");
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackProviderBaseUrl(url.href))) return url;
  throw new CredentialSourceError("The Google credentials file's token_uri must use https.");
}

async function requestToken(
  endpoint: URL,
  form: Record<string, string>,
  environment: GoogleAdcEnvironment,
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  let response: Response;
  try {
    response = await environment.fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CredentialSourceError(`Google's token endpoint (${endpoint.origin}) could not be reached.`);
  }
  const body = (await response.json().catch(() => undefined)) as
    | { access_token?: unknown; expires_in?: unknown; error?: unknown }
    | undefined;
  if (!response.ok) {
    // Only the OAuth error code is reported; descriptions may echo request details.
    const code = typeof body?.error === "string" && /^[a-z_]{1,64}$/u.test(body.error) ? body.error : `HTTP ${response.status}`;
    throw new CredentialSourceError(`Google refused the credentials (${code}). ${LOGIN_HINT}`);
  }
  if (typeof body?.access_token !== "string" || !body.access_token) {
    throw new CredentialSourceError("Google's token endpoint returned no access token.");
  }
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3_600;
  return { accessToken: body.access_token, expiresInSeconds: expiresIn };
}

/** Signs the RS256 JWT assertion of a service-account key file. */
export function createServiceAccountAssertion(input: {
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly privateKeyId?: string;
  readonly audience: string;
  readonly nowSeconds: number;
}): string {
  const header = { alg: "RS256", typ: "JWT", ...(input.privateKeyId ? { kid: input.privateKeyId } : {}) };
  const claims = {
    iss: input.clientEmail,
    scope: GOOGLE_CLOUD_PLATFORM_SCOPE,
    aud: input.audience,
    iat: input.nowSeconds,
    exp: input.nowSeconds + ASSERTION_LIFETIME_SECONDS,
  };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  let signature: Buffer;
  try {
    signature = createSign("RSA-SHA256").update(unsigned).sign(input.privateKey);
  } catch {
    throw new CredentialSourceError("The service account key in the Google credentials file could not be used.");
  }
  return `${unsigned}.${base64Url(signature)}`;
}

/** Reads the credentials file and exchanges it for an access token. */
export async function resolveGoogleAccessToken(
  credentialsFile: string | undefined,
  environment: GoogleAdcEnvironment,
): Promise<GoogleAccessToken> {
  const path = googleCredentialsPath(credentialsFile, environment);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new CredentialSourceError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `No Google credentials were found at ${path}. Run \`gcloud auth application-default login\` or choose a service account key file.`
        : `The Google credentials file ${path} could not be read.`,
    );
  }
  let file: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    file = parsed as Record<string, unknown>;
  } catch {
    throw new CredentialSourceError(`The Google credentials file ${path} is not valid JSON.`);
  }
  const now = environment.now?.() ?? Date.now();
  const quotaProject = typeof file.quota_project_id === "string" && file.quota_project_id ? file.quota_project_id : undefined;
  let token: { accessToken: string; expiresInSeconds: number };
  switch (file.type) {
    case "authorized_user": {
      const clientId = file.client_id;
      const clientSecret = file.client_secret;
      const refreshToken = file.refresh_token;
      if (typeof clientId !== "string" || typeof clientSecret !== "string" || typeof refreshToken !== "string") {
        throw new CredentialSourceError(`The Google credentials file ${path} is missing client_id, client_secret or refresh_token.`);
      }
      token = await requestToken(
        tokenEndpoint(file.token_uri),
        { grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken },
        environment,
      );
      break;
    }
    case "service_account": {
      const clientEmail = file.client_email;
      const privateKey = file.private_key;
      if (typeof clientEmail !== "string" || typeof privateKey !== "string") {
        throw new CredentialSourceError(`The Google service account file ${path} is missing client_email or private_key.`);
      }
      const endpoint = tokenEndpoint(file.token_uri);
      const assertion = createServiceAccountAssertion({
        clientEmail,
        privateKey,
        ...(typeof file.private_key_id === "string" ? { privateKeyId: file.private_key_id } : {}),
        audience: endpoint.href,
        nowSeconds: Math.floor(now / 1_000),
      });
      token = await requestToken(
        endpoint,
        { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion },
        environment,
      );
      break;
    }
    default:
      throw new CredentialSourceError(
        `Google credentials of type '${typeof file.type === "string" ? file.type.slice(0, 64) : "unknown"}' are not supported. Use \`gcloud auth application-default login\` or a service account key file.`,
      );
  }
  return {
    accessToken: token.accessToken,
    expiresAt: now + token.expiresInSeconds * 1_000,
    ...(quotaProject ? { quotaProject } : {}),
  };
}

export const CHATGPT_PLAN_AUTHORIZATION_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
export const CHATGPT_PLAN_TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
export const CHATGPT_PLAN_REVOCATION_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/revoke";
export const CHATGPT_PLAN_JWKS_ENDPOINT = "https://auth.openai.com/.well-known/jwks.json";
export const CHATGPT_PLAN_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_PLAN_ISSUER = "https://auth.openai.com";
export const CHATGPT_PLAN_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const CHATGPT_PLAN_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
] as const;
export const CHATGPT_PLAN_CALLBACK_PATH = "/auth/callback";
export const CHATGPT_PLAN_CALLBACK_TIMEOUT_MS = 10 * 60 * 1_000;

export class ChatGptPlanAuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ChatGptPlanAuthError";
  }
}

export interface ChatGptPlanRegistration {
  readonly profileId: string;
  readonly clientId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
  /** Retained for OpenAI's optional account hint; never exposed to the renderer. */
  readonly idToken?: string;
}

export interface ChatGptPlanAuthAttempt {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly profileId?: string;
  readonly expectedSubject?: string;
  readonly isNewRegistration: boolean;
  readonly startedAt: number;
  readonly expiresAt: number;
}

export interface ChatGptPlanCredential {
  readonly schemaVersion: 1;
  readonly profileId: string;
  readonly hostId: string;
  readonly clientId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
  readonly idToken: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly tokenType: "Bearer";
  readonly expiresAt: number;
  readonly scopes: readonly string[];
}

export interface ChatGptPlanIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
  readonly name?: string;
  readonly picture?: string;
}

export interface ChatGptPlanSignInResult {
  readonly credential: ChatGptPlanCredential;
  readonly identity: ChatGptPlanIdentity;
  readonly planUsageEnabled: boolean;
}

export interface ChatGptPlanCallbackListener {
  readonly redirectUri: string;
  readonly callback: Promise<string>;
  close(): void;
}

export interface BeginChatGptPlanSignIn {
  readonly authorizeUrl: string;
  readonly attempt: ChatGptPlanAuthAttempt;
  readonly callback: Promise<string>;
  close(): void;
}

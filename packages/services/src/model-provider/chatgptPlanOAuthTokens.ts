import {
  CHATGPT_PLAN_RESOURCE,
  CHATGPT_PLAN_REVOCATION_ENDPOINT,
  CHATGPT_PLAN_TOKEN_ENDPOINT,
  ChatGptPlanAuthError,
  type ChatGptPlanCredential,
} from "./chatgptPlanOAuthTypes.js";
import { finitePositiveNumber, readOAuthJson, requireString, scopeList } from "./chatgptPlanOAuthUtils.js";

const ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS = 60;

export interface ChatGptPlanTokenStore {
  load(profileId: string): Promise<ChatGptPlanCredential | null>;
  /** Must replace one protected credential record as one write. */
  save(profileId: string, credential: ChatGptPlanCredential): Promise<void>;
}

/** Serializes token resolution per account so rotating refresh tokens cannot race. */
export class ChatGptPlanTokenManager {
  readonly #active = new Map<string, Promise<string>>();

  constructor(private readonly options: {
    store: ChatGptPlanTokenStore;
    fetchImpl?: typeof fetch;
    now?: () => number;
  }) {}

  accessToken(profileId: string): Promise<string> {
    const current = this.#active.get(profileId);
    if (current) return current;
    const work = this.#readOrRefresh(profileId);
    this.#active.set(profileId, work);
    void work.finally(() => {
      if (this.#active.get(profileId) === work) this.#active.delete(profileId);
    }).catch(() => undefined);
    return work;
  }

  async #readOrRefresh(profileId: string): Promise<string> {
    const credential = await this.options.store.load(profileId);
    if (!credential) throw new ChatGptPlanAuthError("profile-not-connected", "Connect a ChatGPT account in provider settings.");
    if (!credential.scopes.includes("chatgpt.tokens.use.direct") || !credential.scopes.includes("resource.invoke")) {
      throw new ChatGptPlanAuthError("plan-usage-not-enabled", "This ChatGPT account has not enabled plan usage for Orvlet.");
    }
    const nowSeconds = Math.floor((this.options.now?.() ?? Date.now()) / 1_000);
    if (credential.expiresAt > nowSeconds + ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS) return credential.accessToken;
    const response = await (this.options.fetchImpl ?? fetch)(CHATGPT_PLAN_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: credential.clientId,
        refresh_token: credential.refreshToken,
        resource: CHATGPT_PLAN_RESOURCE,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await readOAuthJson(response, "The ChatGPT session could not be renewed. Sign in again to continue.");
    const accessToken = requireString(data.access_token, "The ChatGPT refresh response did not include an access token.");
    const tokenType = requireString(data.token_type, "The ChatGPT refresh response did not include a token type.");
    if (tokenType.toLowerCase() !== "bearer") {
      throw new ChatGptPlanAuthError("unsupported-token-type", "ChatGPT returned an unsupported token type.");
    }
    const refreshToken = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : credential.refreshToken;
    const scopes = typeof data.scope === "string" ? scopeList(data.scope) : [...credential.scopes];
    if (!scopes.includes("chatgpt.tokens.use.direct") || !scopes.includes("resource.invoke")) {
      throw new ChatGptPlanAuthError("plan-usage-revoked", "ChatGPT no longer authorizes plan usage for Orvlet. Sign in again to review access.");
    }
    const expiresIn = finitePositiveNumber(data.expires_in);
    const nextCredential: ChatGptPlanCredential = {
      ...credential,
      accessToken,
      refreshToken,
      expiresAt: Math.floor((this.options.now?.() ?? Date.now()) / 1_000) + expiresIn,
      scopes,
    };
    await this.options.store.save(profileId, nextCredential);
    return accessToken;
  }
}

export async function revokeChatGptPlanSession(options: {
  credential: ChatGptPlanCredential;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  try {
    const response = await (options.fetchImpl ?? fetch)(CHATGPT_PLAN_REVOCATION_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: options.credential.refreshToken,
        token_type_hint: "refresh_token",
        client_id: options.credential.clientId,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

import { createPublicKey, verify as verifySignature } from "node:crypto";
import {
  CHATGPT_PLAN_ISSUER,
  ChatGptPlanAuthError,
  type ChatGptPlanIdentity,
} from "./chatgptPlanOAuthTypes.js";
import { constantTimeTextEqual, loadChatGptPlanJwks, parseJwtPart } from "./chatgptPlanOAuthUtils.js";

export async function verifyChatGptPlanIdToken(options: {
  idToken: string;
  clientId: string;
  nonce: string;
  now?: number;
  fetchImpl?: typeof fetch;
  loadJwks?: (fetchImpl: typeof fetch) => Promise<readonly Record<string, unknown>[]>;
}): Promise<ChatGptPlanIdentity> {
  const parts = options.idToken.split(".");
  if (parts.length !== 3) throw new ChatGptPlanAuthError("invalid-id-token", "ChatGPT returned an invalid ID token.");
  const header = parseJwtPart(parts[0]!);
  const claims = parseJwtPart(parts[1]!);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.crit !== undefined) {
    throw new ChatGptPlanAuthError("unsupported-id-token", "ChatGPT returned an unsupported ID token signature.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const keys = await (options.loadJwks ?? loadChatGptPlanJwks)(fetchImpl);
  const jwk = keys.find((key) => key.kid === header.kid && key.kty === "RSA" &&
    (key.use === undefined || key.use === "sig") && (key.alg === undefined || key.alg === "RS256"));
  if (!jwk) throw new ChatGptPlanAuthError("unknown-id-token-key", "OpenAI's signing key for this ID token was not found.");
  const validSignature = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2]!, "base64url"),
  );
  if (!validSignature) throw new ChatGptPlanAuthError("invalid-id-token-signature", "ChatGPT returned an invalid ID token signature.");
  const now = options.now ?? Math.floor(Date.now() / 1_000);
  const audience = claims.aud;
  const audiences = typeof audience === "string" ? [audience] : Array.isArray(audience) ? audience : [];
  if (
    claims.iss !== CHATGPT_PLAN_ISSUER ||
    !audiences.includes(options.clientId) ||
    (audiences.length > 1 && claims.azp !== options.clientId) ||
    typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now ||
    (typeof claims.nbf === "number" && claims.nbf > now + 60) ||
    typeof claims.sub !== "string" || !claims.sub ||
    typeof claims.nonce !== "string" || !constantTimeTextEqual(claims.nonce, options.nonce)
  ) {
    throw new ChatGptPlanAuthError("invalid-id-token-claims", "ChatGPT returned an ID token for a different or expired sign-in.");
  }
  return {
    issuer: CHATGPT_PLAN_ISSUER,
    subject: claims.sub,
    ...(typeof claims.email === "string" && claims.email ? { email: claims.email } : {}),
    ...(typeof claims.name === "string" && claims.name ? { name: claims.name } : {}),
    ...(typeof claims.picture === "string" && claims.picture ? { picture: claims.picture } : {}),
  };
}

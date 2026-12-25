import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import test from "node:test";
import {
  ChatGptPlanAuthError,
  completeChatGptPlanSignIn,
  createChatGptPlanHostId,
  verifyChatGptPlanIdToken,
  type ChatGptPlanAuthAttempt,
} from "../src/model-provider/chatgptPlanOAuth.js";

const testNow = 1_790_000_000_000;
const testNowSeconds = Math.floor(testNow / 1_000);
const attempt: ChatGptPlanAuthAttempt = {
  state: "state_value_12345678901234567890123456789012",
  nonce: "nonce_value_12345678901234567890123456789012",
  codeVerifier: "verifier_value_12345678901234567890123456789012",
  redirectUri: "http://127.0.0.1:45678/auth/callback",
  clientId: "dynamic_agent_client",
  isNewRegistration: true,
  startedAt: testNow,
  expiresAt: testNow + 60_000,
};

test("callback state is checked before denial and duplicate authorization fields never exchange a code", async () => {
  let tokenRequests = 0;
  const fetchImpl: typeof fetch = async () => {
    tokenRequests += 1;
    throw new Error("unexpected token request");
  };
  const hostId = createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000");
  const complete = (callbackUrl: string) => completeChatGptPlanSignIn({
    callbackUrl,
    attempt,
    hostId,
    now: testNow,
    fetchImpl,
  });

  const wrongState = new URL(attempt.redirectUri);
  wrongState.searchParams.set("state", "different-state-value-12345678901234567890");
  wrongState.searchParams.set("error", "access_denied");
  await assert.rejects(
    () => complete(wrongState.href),
    (error: unknown) => error instanceof ChatGptPlanAuthError && error.code === "state-mismatch",
  );

  const denial = new URL(attempt.redirectUri);
  denial.searchParams.set("state", attempt.state);
  denial.searchParams.set("error", "access_denied");
  await assert.rejects(
    () => complete(denial.href),
    (error: unknown) => error instanceof ChatGptPlanAuthError && error.code === "authorization-denied",
  );

  const duplicateCode = new URL(attempt.redirectUri);
  duplicateCode.searchParams.set("state", attempt.state);
  duplicateCode.searchParams.append("code", "first-code");
  duplicateCode.searchParams.append("code", "second-code");
  duplicateCode.searchParams.set("client_id", "oaiapp_issued_client");
  await assert.rejects(
    () => complete(duplicateCode.href),
    (error: unknown) => error instanceof ChatGptPlanAuthError && error.code === "invalid-callback",
  );
  assert.equal(tokenRequests, 0);
});

test("ID-token verification rejects wrong issuer, audience, nonce, expiry, and signature", async () => {
  const signingPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const unrelatedPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const clientId = "oaiapp_issued_client";
  const baseClaims = {
    iss: "https://auth.openai.com",
    aud: clientId,
    sub: "verified-subject",
    nonce: "expected_nonce_value_12345678901234567890",
    exp: testNowSeconds + 600,
    iat: testNowSeconds,
  };
  const jwk = {
    ...signingPair.publicKey.export({ format: "jwk" }),
    kid: "expected-key",
    kty: "RSA",
    use: "sig",
    alg: "RS256",
  };
  const createToken = (claims: Record<string, unknown>, privateKey = signingPair.privateKey) => {
    const encodedHeader = Buffer.from(JSON.stringify({ alg: "RS256", kid: "expected-key" })).toString("base64url");
    const encodedClaims = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signingInput = `${encodedHeader}.${encodedClaims}`;
    return `${signingInput}.${signBytes("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
  };
  const verify = (idToken: string, nonce = baseClaims.nonce, keys = [jwk]) => verifyChatGptPlanIdToken({
    idToken,
    clientId,
    nonce,
    now: testNowSeconds,
    loadJwks: async () => keys,
  });

  for (const [label, claims, expectedNonce] of [
    ["issuer", { ...baseClaims, iss: "https://issuer.invalid" }, baseClaims.nonce],
    ["audience", { ...baseClaims, aud: "another-client" }, baseClaims.nonce],
    ["nonce", baseClaims, "different_nonce_value_12345678901234567890"],
    ["expiry", { ...baseClaims, exp: testNowSeconds }, baseClaims.nonce],
  ] as const) {
    await assert.rejects(
      () => verify(createToken(claims), expectedNonce),
      (error: unknown) => error instanceof ChatGptPlanAuthError && error.code === "invalid-id-token-claims",
      `${label} must be rejected`,
    );
  }

  await assert.rejects(
    () => verify(createToken(baseClaims, unrelatedPair.privateKey)),
    (error: unknown) => error instanceof ChatGptPlanAuthError && error.code === "invalid-id-token-signature",
  );
});

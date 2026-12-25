import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as signBytes } from "node:crypto";
import test from "node:test";
import {
  beginChatGptPlanSignIn,
  buildChatGptPlanAuthorizationUrl,
  CHATGPT_PLAN_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_RESOURCE,
  ChatGptPlanTokenManager,
  completeChatGptPlanSignIn,
  createChatGptPlanHostId,
  revokeChatGptPlanSession,
  type ChatGptPlanAuthAttempt,
  type ChatGptPlanCredential,
  type ChatGptPlanTokenStore,
} from "../src/model-provider/chatgptPlanOAuth.js";
import {
  applyChatGptPlanRequestPolicy,
  ChatGptPlanRequestPolicyError,
  createChatGptPlanFetch,
} from "../src/model-provider/chatgptPlanRequestPolicy-v153-row-477.js";

const testNow = 1_790_000_000_000;

test("first registration uses OpenAI's dynamic client and a host-stable authorization request", async () => {
  const begun = await beginChatGptPlanSignIn({
    hostId: createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000"),
    appName: "Orvlet",
    now: testNow,
    timeoutMs: 60_000,
  });
  void begun.callback.catch(() => undefined);
  try {
    const authorize = new URL(begun.authorizeUrl);
    const redirectUri = new URL(begun.attempt.redirectUri);
    assert.equal(authorize.origin, "https://auth.openai.com");
    assert.equal(authorize.searchParams.get("client_id"), CHATGPT_PLAN_DYNAMIC_CLIENT_ID);
    assert.equal(authorize.searchParams.get("agent_name_hint"), "Orvlet");
    assert.equal(authorize.searchParams.get("ext_agent_host_id"), "urn:uuid:123e4567-e89b-42d3-a456-426614174000");
    assert.equal(authorize.searchParams.get("resource"), CHATGPT_PLAN_RESOURCE);
    assert.equal(authorize.searchParams.get("redirect_uri"), redirectUri.href);
    assert.equal(redirectUri.hostname, "127.0.0.1");
    assert.equal(redirectUri.pathname, "/auth/callback");
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("code_challenge"),
      createHash("sha256").update(begun.attempt.codeVerifier).digest("base64url"));
    assert.ok(authorize.searchParams.get("state"));
    assert.ok(authorize.searchParams.get("nonce"));
  } finally {
    begun.close();
  }
});

test("returning registration reuses its issued client ID and omits registration metadata", () => {
  const attempt: ChatGptPlanAuthAttempt = {
    state: "state_value_12345678901234567890123456789012",
    nonce: "nonce_value_12345678901234567890123456789012",
    codeVerifier: "verifier_value_12345678901234567890123456789012",
    redirectUri: "http://127.0.0.1:45678/auth/callback",
    clientId: "oaiapp_issued_client",
    profileId: "profile-1",
    expectedSubject: "account-subject",
    isNewRegistration: false,
    startedAt: testNow,
    expiresAt: testNow + 60_000,
  };
  const authorize = new URL(buildChatGptPlanAuthorizationUrl({
    attempt,
    hostId: createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000"),
    appName: "Orvlet",
  }));
  assert.equal(authorize.searchParams.get("client_id"), "oaiapp_issued_client");
  assert.equal(authorize.searchParams.has("agent_name_hint"), false);
});

test("loopback callback ignores a wrong state without consuming the pending sign-in", async () => {
  const begun = await beginChatGptPlanSignIn({
    hostId: createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000"),
    appName: "Orvlet",
    timeoutMs: 60_000,
  });
  try {
    const redirect = new URL(begun.attempt.redirectUri);
    const wrong = new URL(redirect.href);
    wrong.searchParams.set("state", "attacker-state");
    wrong.searchParams.set("code", "ignored-code");
    assert.equal((await fetch(wrong)).status, 400);

    const valid = new URL(redirect.href);
    valid.searchParams.set("state", begun.attempt.state);
    valid.searchParams.set("code", "single-use-code");
    valid.searchParams.set("client_id", "oaiapp_issued_client");
    assert.equal((await fetch(valid)).status, 200);
    assert.equal(await begun.callback, valid.href);
  } finally {
    begun.close();
  }
});

test("code exchange validates the signed ID token and gates plan use on granted scopes", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const begun = await beginChatGptPlanSignIn({
    hostId: createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000"),
    appName: "Orvlet",
    now: testNow,
    timeoutMs: 60_000,
  });
  void begun.callback.catch(() => undefined);
  try {
    const issuedClientId = "oaiapp_issued_client";
    const callback = new URL(begun.attempt.redirectUri);
    callback.searchParams.set("state", begun.attempt.state);
    callback.searchParams.set("code", "authorization-code");
    callback.searchParams.set("client_id", issuedClientId);
    const header = { alg: "RS256", kid: "test-key" };
    const claims = {
      iss: "https://auth.openai.com",
      aud: issuedClientId,
      sub: "verified-subject",
      nonce: begun.attempt.nonce,
      exp: Math.floor(testNow / 1_000) + 600,
      email: "account@example.test",
      email_verified: false,
    };
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
    const encodedClaims = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signingInput = `${encodedHeader}.${encodedClaims}`;
    const idToken = `${signingInput}.${signBytes("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
    let exchangeForm: URLSearchParams | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      assert.equal(new URL(input instanceof Request ? input.url : input.toString()).href,
        "https://auth.openai.com/api/accounts/oauth/token");
      exchangeForm = init?.body as URLSearchParams;
      return Response.json({
        access_token: "access-token",
        refresh_token: "refresh-token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        id_token: idToken,
      });
    };
    const result = await completeChatGptPlanSignIn({
      callbackUrl: callback.href,
      attempt: begun.attempt,
      hostId: createChatGptPlanHostId("123e4567-e89b-42d3-a456-426614174000"),
      now: testNow,
      fetchImpl,
      loadJwks: async () => [{ ...publicKey.export({ format: "jwk" }), kid: "test-key", kty: "RSA", use: "sig", alg: "RS256" }],
    });

    assert.equal(result.identity.subject, "verified-subject");
    assert.equal(result.identity.email, "account@example.test");
    assert.equal(result.credential.clientId, issuedClientId);
    assert.equal(result.credential.accessToken, "access-token");
    assert.equal(result.credential.refreshToken, "refresh-token");
    assert.equal(result.planUsageEnabled, true);
    assert.equal(exchangeForm?.get("client_id"), issuedClientId);
    assert.equal(exchangeForm?.get("code"), "authorization-code");
    assert.equal(exchangeForm?.get("code_verifier"), begun.attempt.codeVerifier);
    assert.equal(exchangeForm?.get("redirect_uri"), begun.attempt.redirectUri);
    assert.equal(exchangeForm?.get("resource"), CHATGPT_PLAN_RESOURCE);
    assert.equal(exchangeForm?.has("client_secret"), false);
  } finally {
    begun.close();
  }
});

test("concurrent access-token requests share one refresh and atomically store rotation", async () => {
  const nowSeconds = Math.floor(testNow / 1_000);
  const credential: ChatGptPlanCredential = {
    schemaVersion: 1,
    profileId: "profile-1",
    hostId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    clientId: "oaiapp_issued_client",
    issuer: "https://auth.openai.com",
    subject: "verified-subject",
    idToken: "private-id-token",
    accessToken: "expired-access-token",
    refreshToken: "old-refresh-token",
    tokenType: "Bearer",
    expiresAt: nowSeconds,
    scopes: ["resource.invoke", "chatgpt.tokens.use.direct"],
  };
  let loads = 0;
  const writes: ChatGptPlanCredential[] = [];
  const store: ChatGptPlanTokenStore = {
    load: async () => { loads += 1; return credential; },
    save: async (_profileId, next) => { writes.push(next); },
  };
  let refreshes = 0;
  let refreshForm: URLSearchParams | undefined;
  const fetchImpl: typeof fetch = async (_input, init) => {
    refreshes += 1;
    refreshForm = init?.body as URLSearchParams;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return Response.json({
      access_token: "fresh-access-token",
      refresh_token: "rotated-refresh-token",
      token_type: "Bearer",
      expires_in: 3_600,
    });
  };
  const manager = new ChatGptPlanTokenManager({ store, fetchImpl, now: () => testNow });

  const [first, second] = await Promise.all([manager.accessToken("profile-1"), manager.accessToken("profile-1")]);

  assert.equal(first, "fresh-access-token");
  assert.equal(second, first);
  assert.equal(loads, 1);
  assert.equal(refreshes, 1);
  assert.equal(refreshForm?.get("refresh_token"), "old-refresh-token");
  assert.equal(refreshForm?.get("client_id"), "oaiapp_issued_client");
  assert.equal(refreshForm?.get("resource"), CHATGPT_PLAN_RESOURCE);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.accessToken, "fresh-access-token");
  assert.equal(writes[0]?.refreshToken, "rotated-refresh-token");
  assert.equal(writes[0]?.expiresAt, nowSeconds + 3_600);
});

test("revocation reports only the provider result and sends the selected registration", async () => {
  const credential: ChatGptPlanCredential = {
    schemaVersion: 1,
    profileId: "profile-1",
    hostId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    clientId: "oaiapp_issued_client",
    issuer: "https://auth.openai.com",
    subject: "verified-subject",
    idToken: "private-id-token",
    accessToken: "private-access-token",
    refreshToken: "private-refresh-token",
    tokenType: "Bearer",
    expiresAt: 0,
    scopes: ["resource.invoke", "chatgpt.tokens.use.direct"],
  };
  let form: URLSearchParams | undefined;
  const result = await revokeChatGptPlanSession({
    credential,
    fetchImpl: async (_input, init) => {
      form = init?.body as URLSearchParams;
      return new Response(null, { status: 200 });
    },
  });

  assert.equal(result, true);
  assert.equal(form?.get("token"), "private-refresh-token");
  assert.equal(form?.get("token_type_hint"), "refresh_token");
  assert.equal(form?.get("client_id"), "oaiapp_issued_client");
});

test("Responses policy strips unsupported fields and forces stateless streaming with full input", async () => {
  const request = new Request("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer user-authorized-token", "content-type": "application/json" },
    body: JSON.stringify({
      model: "account-model",
      input: [
        { type: "message", role: "developer", content: "Follow local policy." },
        { type: "message", role: "user", content: "Keep the full earlier context." },
      ],
      tools: [{ type: "function", name: "local_tool", parameters: { type: "object" } }],
      store: true,
      stream: false,
      max_output_tokens: 100,
      temperature: 0.2,
      top_p: 0.9,
      conversation: "server-state",
      previous_response_id: "prior-response",
      metadata: { task: "private" },
    }),
  });

  const safe = await applyChatGptPlanRequestPolicy(request);
  const body = await safe.json() as Record<string, unknown>;
  assert.equal(safe.headers.get("authorization"), "Bearer user-authorized-token");
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.deepEqual(body.input, [
    { type: "message", role: "developer", content: "Follow local policy." },
    { type: "message", role: "user", content: "Keep the full earlier context." },
  ]);
  assert.deepEqual(body.tools, [{ type: "function", name: "local_tool", parameters: { type: "object" } }]);
  for (const field of [
    "max_output_tokens", "temperature", "top_p", "conversation", "previous_response_id", "metadata",
  ]) {
    assert.equal(field in body, false, `${field} should be omitted`);
  }
});

test("ChatGPT plan fetch blocks bearer-token destinations and unsupported hosted tools", async () => {
  const calls: Request[] = [];
  const fetcher = createChatGptPlanFetch(async (input) => {
    calls.push(input instanceof Request ? input : new Request(input));
    return new Response("ok");
  });
  const response = await fetcher("https://api.openai.com/v1/models", { method: "GET" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);

  await assert.rejects(
    fetcher("https://example.com/v1/responses", { method: "POST", body: "{}" }),
    ChatGptPlanRequestPolicyError,
  );
  await assert.rejects(
    fetcher("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: [{ type: "message", role: "user", content: "hi" }], tools: [{ type: "mcp" }] }),
    }),
    ChatGptPlanRequestPolicyError,
  );
});

test("ChatGPT plan policy rejects system-role input instead of dropping instructions", async () => {
  await assert.rejects(
    applyChatGptPlanRequestPolicy(new Request("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: [{ type: "message", role: "system", content: "Keep this instruction." }] }),
    })),
    ChatGptPlanRequestPolicyError,
  );
});

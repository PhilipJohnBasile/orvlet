// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/externalAgentOAuth.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExternalAgentOAuthAuthorizationUrl,
  externalAgentOAuthFailureText,
  isExactExternalAgentOAuthCallback,
  validateExternalAgentOAuthEndpoint,
  validateExternalAgentOAuthRedirectUri,
} from "../src/external-agent-oauth.js";

const challenge = "a".repeat(43);
const state = "s".repeat(32);
const redirectUri = "http://127.0.0.1:43111/oauth/callback";

test("OAuth endpoints accept https and explicit loopback http only", () => {
  assert.equal(validateExternalAgentOAuthEndpoint("https://auth.example.test/oauth/authorize").ok, true);
  assert.equal(validateExternalAgentOAuthEndpoint("http://127.0.0.1:9000/authorize").ok, true);
  assert.equal(validateExternalAgentOAuthEndpoint("http://localhost:9000/authorize").ok, true);
  assert.equal(validateExternalAgentOAuthEndpoint("http://[::1]:9000/authorize").ok, true);

  for (const unsafe of [
    "http://auth.example.test/oauth/authorize",
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "https://user:pass@auth.example.test/authorize",
    "https://auth.example.test/authorize#fragment",
    "https://auth.example.test/authorize\ninjected",
    `https://auth.example.test/${"a".repeat(4096)}`,
  ]) {
    assert.equal(validateExternalAgentOAuthEndpoint(unsafe).ok, false, unsafe);
  }
});

test("OAuth redirect URIs must be explicit loopback http with a bounded absolute path", () => {
  assert.equal(validateExternalAgentOAuthRedirectUri(redirectUri).ok, true);
  assert.equal(validateExternalAgentOAuthRedirectUri("http://localhost:8080/callback").ok, true);
  assert.equal(validateExternalAgentOAuthRedirectUri("http://[::1]:8080/callback").ok, true);

  for (const unsafe of [
    "https://127.0.0.1:8443/oauth/callback",
    "http://10.0.0.5:8080/callback",
    "http://127.0.0.1/callback",
    `${redirectUri}?code=leak`,
    `${redirectUri}#fragment`,
    "http://127.0.0.1:8080/../admin",
    "http://user:pass@127.0.0.1:8080/callback",
  ]) {
    assert.equal(validateExternalAgentOAuthRedirectUri(unsafe).ok, false, unsafe);
  }
});

test("Authorization URL carries strict PKCE S256, exact redirect and reserved-parameter protection", () => {
  const built = buildExternalAgentOAuthAuthorizationUrl({
    authorizationEndpoint: "https://auth.example.test/oauth/authorize?tenant=acme",
    clientId: "orvlet-desktop",
    redirectUri,
    state,
    codeChallenge: challenge,
    scopes: ["mcp.read", "mcp.write"],
    resource: "https://mcp.example.test/mcp",
    prompt: "consent",
    extraParams: { login_hint: "dev@example.test" },
  });
  assert.equal(built.ok, true, built.reason);
  const url = new URL(built.url!);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "orvlet-desktop");
  assert.equal(url.searchParams.get("redirect_uri"), redirectUri);
  assert.equal(url.searchParams.get("state"), state);
  assert.equal(url.searchParams.get("code_challenge"), challenge);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "mcp.read mcp.write");
  assert.equal(url.searchParams.get("resource"), "https://mcp.example.test/mcp");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("tenant"), "acme");
  assert.equal(url.searchParams.get("login_hint"), "dev@example.test");

  for (const key of ["redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type", "client_id", "scope", "resource", "prompt"]) {
    const rejected = buildExternalAgentOAuthAuthorizationUrl({
      authorizationEndpoint: "https://auth.example.test/oauth/authorize",
      clientId: "orvlet-desktop",
      redirectUri,
      state,
      codeChallenge: challenge,
      prompt: "consent",
      extraParams: { [key]: "override" },
    });
    assert.equal(rejected.ok, false, key);
  }

  assert.equal(
    buildExternalAgentOAuthAuthorizationUrl({
      authorizationEndpoint: "https://auth.example.test/oauth/authorize",
      clientId: "orvlet-desktop",
      redirectUri,
      state: "short",
      codeChallenge: challenge,
    }).ok,
    false,
  );
  assert.equal(
    buildExternalAgentOAuthAuthorizationUrl({
      authorizationEndpoint: "https://auth.example.test/oauth/authorize",
      clientId: "orvlet-desktop",
      redirectUri,
      state,
      codeChallenge: "not-base64url",
    }).ok,
    false,
  );
  assert.equal(
    buildExternalAgentOAuthAuthorizationUrl({
      authorizationEndpoint: "https://auth.example.test/oauth/authorize",
      clientId: "orvlet-desktop",
      redirectUri,
      state,
      codeChallenge: challenge,
      scopes: ["bad scope"],
    }).ok,
    false,
  );
});

test("Exact callback matching ignores query values but never another port or path", () => {
  assert.equal(isExactExternalAgentOAuthCallback(`${redirectUri}?code=abc&state=${state}`, redirectUri), true);
  assert.equal(isExactExternalAgentOAuthCallback("http://127.0.0.1:43112/oauth/callback?code=abc", redirectUri), false);
  assert.equal(isExactExternalAgentOAuthCallback("http://127.0.0.1:43111/oauth/callback/extra", redirectUri), false);
  assert.equal(isExactExternalAgentOAuthCallback("http://127.0.0.1:43111/oauth/callback?code=abc", `${redirectUri}/`), false);
});

test("Failure text is fixed and never reflects server descriptions", () => {
  assert.equal(externalAgentOAuthFailureText("access_denied"), "Sign-in was denied in the browser.");
  assert.equal(externalAgentOAuthFailureText("invalid_scope"), "The authorization server rejected the requested permissions.");
  assert.equal(
    externalAgentOAuthFailureText("https://evil.test/?token=secret"),
    "The authorization server refused the sign-in.",
  );
  assert.equal(externalAgentOAuthFailureText(undefined), "The authorization server refused the sign-in.");
});

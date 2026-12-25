// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/externalMcpSignIn.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import {
  detectExternalMcpSignInPrompt,
  formatExternalMcpSafeDestination,
  validateExternalMcpSignInUrl,
} from "../src/external-mcp-signin.js";

test("validateExternalMcpSignInUrl accepts https and explicit loopback http only", () => {
  const httpsRes = validateExternalMcpSignInUrl("https://auth.linear.app/oauth/authorize?client_id=abc&state=xyz).");
  assert.equal(httpsRes.valid, true);
  assert.equal(httpsRes.host, "auth.linear.app");
  assert.equal(httpsRes.isLoopback, false);
  assert.equal(httpsRes.url, "https://auth.linear.app/oauth/authorize?client_id=abc&state=xyz");

  for (const loopback of [
    "http://127.0.0.1:43111/oauth/start?state=1",
    "http://localhost:8787/authorize",
    "http://[::1]:9000/callback",
  ]) {
    const res = validateExternalMcpSignInUrl(loopback);
    assert.equal(res.valid, true, loopback);
    assert.equal(res.isLoopback, true, loopback);
  }
});

test("validateExternalMcpSignInUrl rejects remote http, unsafe schemes, embedded credentials, and malformed URLs", () => {
  for (const unsafe of [
    "",
    "   ",
    "http://auth.example.com/oauth",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "ftp://example.com/oauth",
    "https://user:secret@auth.example.com/oauth",
    "https://auth.example.com/oauth\ninjected",
    `https://auth.example.com/${"a".repeat(2100)}`,
  ]) {
    const res = validateExternalMcpSignInUrl(unsafe);
    assert.equal(res.valid, false, unsafe);
    assert.ok(res.reason && res.reason.length > 0);
  }
});

test("formatExternalMcpSafeDestination strips path and query secrets", () => {
  assert.equal(
    formatExternalMcpSafeDestination("https://oauth.github.com/login/oauth/authorize?code=secret&state=tok"),
    "https://oauth.github.com",
  );
  assert.equal(formatExternalMcpSafeDestination("http://evil.example.com/login"), null);
});

test("detectExternalMcpSignInPrompt detects Claude Code, Codex, and ACP MCP auth warnings", () => {
  const claude = detectExternalMcpSignInPrompt({
    toolName: "mcp__linear__list_issues",
    errorCode: "401",
    errorMessage: "Authentication required. Open https://linear.app/oauth/authorize?state=abc to sign in.",
  });
  assert.ok(claude);
  assert.equal(claude.agentKind, "claude-code");
  assert.equal(claude.serverName, "linear");
  assert.equal(claude.authUrl, "https://linear.app/oauth/authorize?state=abc");
  assert.equal(claude.authHost, "linear.app");

  const codex = detectExternalMcpSignInPrompt({
    text: "Codex: MCP server \"github\" needs OAuth sign-in. Run `codex mcp login github` or visit http://127.0.0.1:54321/auth",
  });
  assert.ok(codex);
  assert.equal(codex.agentKind, "codex");
  assert.equal(codex.serverName, "github");
  assert.equal(codex.authUrl, "http://127.0.0.1:54321/auth");
  assert.equal(codex.isLoopback, true);

  const acpManaged = detectExternalMcpSignInPrompt({
    structured: {
      agentKind: "acp",
      serverName: "notion",
      errorCode: "oauth_consent_required",
      reason: "MCP server notion requires OAuth consent.",
    },
  });
  assert.ok(acpManaged);
  assert.equal(acpManaged.agentKind, "acp");
  assert.equal(acpManaged.serverName, "notion");
  assert.equal(acpManaged.authUrl, undefined);
});

test("detectExternalMcpSignInPrompt blocks unsafe URLs and ignores non-MCP errors", () => {
  const blocked = detectExternalMcpSignInPrompt({
    text: 'MCP server "jira" requires authentication at http://insecure.example.com/oauth',
  });
  assert.ok(blocked);
  assert.equal(blocked.serverName, "jira");
  assert.equal(blocked.authUrl, undefined);
  assert.match(blocked.rejectedUrlReason ?? "", /Insecure http:\/\//u);

  const nonMcp = detectExternalMcpSignInPrompt({
    toolName: "Bash",
    errorMessage: "HTTP 401 Unauthorized when calling https://api.example.com/v1/items",
  });
  assert.equal(nonMcp, null);
});

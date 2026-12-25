// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-oauth-preregistered.test.ts
// (needs the built CLI: pnpm --filter @orvlet/cli build)
// specs/mcp-oauth-storage.md, "Pre-registered client" (row 1799): an OAuth MCP server without
// dynamic client registration. `orvlet mcp login <name> --client-id <id> --client-secret-stdin`
// keeps the id in the configuration and the secret only in the OS-backed credential store, signs in
// through the browser flow with HTTP Basic client authentication, and the secret never reaches a
// configuration file. The Keychain is a stand-in folder under ORVLET_ENV=test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli } from "./headless-harness.ts";
import { startOAuthMcpFixture } from "./oauth-mcp-fixture.ts";

const CLIENT_ID = "preregistered-client";
const CLIENT_SECRET = "s3cret-value-for-test-0123456789";

async function approveInBrowser(authorizationUrl: string): Promise<void> {
  const approval = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(approval.status, 302, `authorize answered ${approval.status}`);
  const landed = await fetch(approval.headers.get("location")!);
  assert.ok(landed.ok);
}

async function login(args: string[], env: NodeJS.ProcessEnv, cwd: string, stdin?: string) {
  const child = spawn(process.execPath, [CLI_BUNDLE, "mcp", "login", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const urls: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    for (const match of stderr.matchAll(/^(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/gmu)) {
      if (!urls.includes(match[1]!)) {
        urls.push(match[1]!);
        void approveInBrowser(match[1]!);
      }
    }
  });
  child.stdin.end(stdin ?? "");
  const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
  const [code] = (await once(child, "exit")) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr, urls };
}

test("login with a pre-registered client id and a stored secret signs in without dynamic registration", async () => {
  const oauth = await startOAuthMcpFixture({ preRegistered: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
  const home = await createIsolatedHome();
  try {
    assert.equal((await runCli(["mcp", "add", "demo", "--url", oauth.mcpUrl], { env: home.env, cwd: home.workspace })).code, 0);
    const result = await login(["demo", "--no-browser", "--client-id", CLIENT_ID, "--client-secret-stdin"], home.env, home.workspace, `${CLIENT_SECRET}\n`);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Signed in to “demo”/u);
    assert.equal(result.urls.length, 1);
    assert.match(result.urls[0]!, new RegExp(`client_id=${CLIENT_ID}`, "u"));
    assert.ok(!oauth.requests.includes("POST /register"), "no dynamic registration");
    assert.deepEqual(oauth.tokenClientAuth, ["basic-ok"]);
    assert.deepEqual(oauth.grants, ["authorization_code"]);

    // The id is in the user's configuration; the secret is nowhere in it, nor in the credential file in clear.
    const config = await readFile(join(home.home, ".orvlet", "cli", "config.json"), "utf8");
    assert.match(config, new RegExp(CLIENT_ID, "u"));
    assert.doesNotMatch(config, new RegExp(CLIENT_SECRET, "u"));
    const credentials = await readFile(join(home.home, ".orvlet", "v2", "credentials.json"), "utf8");
    assert.doesNotMatch(credentials, new RegExp(CLIENT_SECRET, "u"));
    const secretRecords = Object.entries(JSON.parse(credentials) as Record<string, string>).filter(([key]) => key.endsWith(":client_secret"));
    assert.equal(secretRecords.length, 1);
    assert.match(secretRecords[0]![1], /^enc:kc:v1:/u);

    // A later login reuses the stored sign-in and the stored secret (no flags, no browser).
    const again = await login(["demo", "--no-browser"], home.env, home.workspace);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(again.urls.length, 0);

    // After logout the next login signs in again, still with the stored secret (no stdin).
    assert.equal((await runCli(["mcp", "logout", "demo"], { env: home.env, cwd: home.workspace })).code, 0);
    const third = await login(["demo", "--no-browser"], home.env, home.workspace);
    assert.equal(third.code, 0, third.stderr);
    assert.equal(third.urls.length, 1);
    assert.deepEqual(oauth.tokenClientAuth, ["basic-ok", "basic-ok"]);
  } finally {
    await oauth.close();
    await home.cleanup();
  }
});

test("a wrong stored secret is rejected by the server and login fails", async () => {
  const oauth = await startOAuthMcpFixture({ preRegistered: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
  const home = await createIsolatedHome();
  try {
    assert.equal((await runCli(["mcp", "add", "demo", "--url", oauth.mcpUrl], { env: home.env, cwd: home.workspace })).code, 0);
    const result = await login(["demo", "--no-browser", "--client-id", CLIENT_ID, "--client-secret-stdin"], home.env, home.workspace, "wrong-secret\n");
    assert.notEqual(result.code, 0);
    assert.ok(oauth.tokenClientAuth.length >= 1 && oauth.tokenClientAuth.every((entry) => entry === "rejected"), String(oauth.tokenClientAuth));
  } finally {
    await oauth.close();
    await home.cleanup();
  }
});

test("--client-secret-stdin needs --client-id and a secret on stdin", async () => {
  const home = await createIsolatedHome();
  try {
    const noId = await runCli(["mcp", "login", "demo", "--client-secret-stdin"], { env: home.env, cwd: home.workspace });
    assert.equal(noId.code, 1);
    assert.match(noId.stderr, /--client-secret-stdin needs --client-id/u);
  } finally {
    await home.cleanup();
  }
});

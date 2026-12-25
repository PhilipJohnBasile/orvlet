// Run with: pnpm exec tsx --test packages/services/test/googleWorkspace.row1577.test.ts
// Host service for Google Docs/Slides export (specs/google-docs-slides-export.md): consent before
// contact, PKCE sign-in against a loopback stand-in, token refresh and revocation, the agent export
// with its journal, remote/offline refusals and secret isolation. The stand-in is Orvlet's own.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { GOOGLE_WORKSPACE_CLIENT_SECRET_KEY, GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY, GOOGLE_WORKSPACE_TEST_BASE_URL_ENV } from "@orvlet/shared";
import { createRendererCredentialService } from "../src/credential/credentialService.js";
import type { ICredentialService } from "../src/credential/credential.js";
import { createGoogleWorkspaceService } from "../src/google-workspace/googleWorkspaceService.js";
import { resolveGoogleWorkspaceEndpoints, startGoogleCallbackListener } from "../src/google-workspace/googleWorkspaceOAuth.js";
import { FakeGoogleWorkspace } from "../../../tests/support/fakeGoogleWorkspace.js";

const workspace = { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" };
const doc = { title: "Plan", blocks: [{ type: "heading", level: 1, runs: [{ text: "Hello" }] }, { type: "paragraph", runs: [{ text: "World" }] }] };

let fake: FakeGoogleWorkspace;
let dir: string;
let stored: Map<string, string>;
let clock = 1_000_000;

const credentials = (): ICredentialService => ({
  load: async (key) => stored.get(key) ?? null,
  save: async (key, value) => void stored.set(key, value),
  delete: async (key) => void stored.delete(key),
});
const makeService = (over: { offline?: boolean } = {}) =>
  createGoogleWorkspaceService({
    credentials: credentials(),
    directory: join(dir, "google-workspace"),
    fetch,
    env: { [GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]: fake.base },
    isOffline: async () => over.offline === true,
    now: () => clock,
  });
const exportParams = (over: Record<string, unknown> = {}) => ({ requestId: "r1", sessionId: "session-1", workspace, kind: "document" as const, content: doc, ...over });

async function signIn(service: ReturnType<typeof makeService>) {
  await service.saveClient({ clientId: fake.clientId, clientSecret: fake.clientSecret });
  const consent = await service.describeSignIn();
  const start = await service.beginSignIn({ confirmClientId: consent.clientId });
  assert.equal(start.followed, true);
  for (let i = 0; i < 100; i += 1) {
    const state = await service.getState();
    if (!state.signInPending) return state;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("sign-in did not finish");
}

beforeEach(async () => {
  fake = new FakeGoogleWorkspace();
  await fake.start();
  dir = await mkdtemp(join(tmpdir(), "orv-gw-"));
  stored = new Map();
  clock = 1_000_000;
});
afterEach(async () => {
  fake.stop();
  await rm(dir, { recursive: true, force: true });
});

test("saving the client validates the id, keeps the secret out of state and files, and contacts nothing", async () => {
  const service = makeService();
  await assert.rejects(service.saveClient({ clientId: "not-a-client", clientSecret: "12345678" }));
  const state = await service.saveClient({ clientId: fake.clientId, clientSecret: fake.clientSecret });
  assert.equal(state.clientId, fake.clientId);
  assert.equal(state.hasClientSecret, true);
  assert.equal(state.signedIn, false);
  assert.equal(JSON.stringify(state).includes(fake.clientSecret), false);
  const files = await readdir(join(dir, "google-workspace"));
  for (const name of files) assert.equal((await readFile(join(dir, "google-workspace", name), "utf8")).includes(fake.clientSecret), false);
  assert.equal(stored.get(GOOGLE_WORKSPACE_CLIENT_SECRET_KEY), fake.clientSecret);
  assert.equal(fake.log.length, 0, "saving makes no request");
});

test("the consent is described and refused without contacting Google; a wrong client id cannot start the sign-in", async () => {
  const service = makeService();
  await assert.rejects(service.describeSignIn(), /Save your Google OAuth client/u);
  await service.saveClient({ clientId: fake.clientId, clientSecret: fake.clientSecret });
  const consent = await service.describeSignIn();
  assert.equal(consent.clientId, fake.clientId);
  assert.deepEqual(consent.scopes.map((s) => s.scope), ["https://www.googleapis.com/auth/drive.file"]);
  assert.equal(consent.authorizationEndpoint, `${fake.base}/auth`);
  await assert.rejects(service.beginSignIn({ confirmClientId: "other.apps.googleusercontent.com" }), /not the saved one/u);
  assert.equal(fake.log.length, 0, "describing and refusing the consent contacted nothing");
  assert.equal((await service.getState()).signInPending, false);
});

test("sign-in uses PKCE and one scope, stores the refresh token and the Drive identity, and exports once", async () => {
  const service = makeService();
  const state = await signIn(service);
  assert.equal(state.signedIn, true, JSON.stringify(state));
  assert.equal(state.identity, "owner@example.com");
  const auth = fake.authRequests[0]!;
  assert.equal(auth.get("scope"), "https://www.googleapis.com/auth/drive.file");
  assert.equal(auth.get("code_challenge_method"), "S256");
  assert.equal(auth.get("response_type"), "code");
  assert.equal(auth.get("access_type"), "offline");
  assert.match(auth.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
  assert.ok((auth.get("state") ?? "").length >= 24);
  assert.equal(stored.get(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY), fake.refreshToken);
  assert.equal(JSON.stringify(state).includes(fake.refreshToken), false);

  const result = await service.exportForAgent(exportParams());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok && result.status === "verified");
  assert.equal(fake.creates, 1);
  const journal = await readFile(join(dir, "google-workspace", "export-journal.json"), "utf8");
  assert.equal(journal.includes("fake-access-token"), false);
  assert.equal(journal.includes(fake.refreshToken), false);
});

test("the callback listener rejects a wrong state and an error answer, and accepts only the matching state once", async () => {
  const listener = await startGoogleCallbackListener({ expectedState: "expected-state-value-0123456789" });
  const bad = await fetch(`${listener.redirectUri}?code=x&state=wrong-state-value-0123456789`);
  assert.equal(bad.status, 400);
  const wrongPath = await fetch(listener.redirectUri.replace("/callback", "/other") + "?code=x&state=expected-state-value-0123456789");
  assert.equal(wrongPath.status, 404);
  const good = await fetch(`${listener.redirectUri}?code=the-code&state=expected-state-value-0123456789`);
  assert.equal(good.status, 200);
  assert.equal(await listener.code, "the-code");
  const denied = await startGoogleCallbackListener({ expectedState: "expected-state-value-0123456789" });
  const answer = await fetch(`${denied.redirectUri}?error=access_denied&state=expected-state-value-0123456789`);
  assert.equal(answer.status, 200);
  await assert.rejects(denied.code, /declined/u);
});

test("a token answer without a refresh token or without the Drive scope saves nothing", async () => {
  const service = makeService();
  fake.omitRefreshToken = true;
  const first = await signIn(service);
  assert.equal(first.signedIn, false);
  assert.match(first.lastError ?? "", /refresh token/u);
  assert.equal(stored.has(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY), false);
  fake.omitRefreshToken = false;
  fake.grantedScope = "openid";
  const second = await signIn(service);
  assert.equal(second.signedIn, false);
  assert.match(second.lastError ?? "", /Drive file permission/u);
  assert.equal(stored.has(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY), false);
});

test("export refuses when not connected, offline, or in a remote workspace, and contacts nothing", async () => {
  const service = makeService();
  const notConnected = await service.exportForAgent(exportParams());
  assert.deepEqual(notConnected.ok === false && notConnected.code, "notConnected");
  await signIn(service);
  const before = fake.log.length;
  const remote = await service.exportForAgent(exportParams({ workspace: { ...workspace, remoteSessionId: "remote-1" } }));
  assert.ok(!remote.ok && remote.code === "workspace");
  const offline = await makeService({ offline: true }).exportForAgent(exportParams());
  assert.ok(!offline.ok && offline.code === "offline");
  assert.equal(fake.log.length, before);
  assert.equal(fake.creates, 0);
});

test("the journal survives a restart (new service over the same directory) and identical content reuses the file", async () => {
  const first = makeService();
  await signIn(first);
  const created = await first.exportForAgent(exportParams());
  assert.ok(created.ok && created.status === "verified");
  const restarted = makeService();
  const again = await restarted.exportForAgent(exportParams());
  assert.ok(again.ok && again.status === "verified" && again.remoteId === created.remoteId);
  // Without a caller id the Host derives one from the session and content: an identical repeat reuses the file.
  const derivedA = await restarted.exportForAgent(exportParams({ requestId: "r2", exportRequestId: undefined }));
  const derivedB = await restarted.exportForAgent(exportParams({ requestId: "r3" }));
  assert.ok(derivedA.ok && derivedB.ok && derivedA.remoteId === derivedB.remoteId && derivedA.remoteId === created.remoteId);
  assert.equal(fake.creates, 1);
  const another = await restarted.exportForAgent(exportParams({ exportRequestId: "another-copy-1" }));
  assert.ok(another.ok && another.status === "verified" && another.remoteId !== created.remoteId);
});

test("concurrent identical exports create exactly one native file", async () => {
  const service = makeService();
  await signIn(service);
  fake.createDelayMs = 150;
  const results = await Promise.all([service.exportForAgent(exportParams()), service.exportForAgent(exportParams()), service.exportForAgent(exportParams())]);
  assert.equal(fake.creates, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.ok && r.status === "verified").length, 1);
});

test("an expired access token is refreshed; a revoked grant deletes the refresh token and asks to sign in again", async () => {
  const service = makeService();
  await signIn(service);
  const tokensBefore = fake.tokenRequests.length;
  clock += 2 * 3_600_000;
  const refreshed = await service.exportForAgent(exportParams());
  assert.ok(refreshed.ok && refreshed.status === "verified", JSON.stringify(refreshed));
  assert.equal(fake.tokenRequests.length, tokensBefore + 1);
  assert.equal(fake.tokenRequests.at(-1)!.get("grant_type"), "refresh_token");

  clock += 2 * 3_600_000;
  fake.refreshError = "invalid_grant";
  const revoked = await service.exportForAgent(exportParams({ exportRequestId: "after-revoke-1" }));
  assert.ok(!revoked.ok && revoked.code === "signInNeeded", JSON.stringify(revoked));
  assert.equal(stored.has(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY), false);
  const state = await service.getState();
  assert.equal(state.signedIn, false);
  assert.equal(state.signInNeeded, true);
  assert.equal(fake.creates, 1, "nothing was created after the revocation");
});

test("a Drive identity that differs from the signed-in account creates nothing", async () => {
  const service = makeService();
  await signIn(service);
  fake.identity = "someone-else@example.com";
  const result = await service.exportForAgent(exportParams({ exportRequestId: "other-account-1" }));
  assert.ok(result.ok && result.status === "accountMismatch");
  assert.equal(fake.creates, 0);
});

test("sign out deletes the refresh token and the identity but keeps the client", async () => {
  const service = makeService();
  await signIn(service);
  const state = await service.signOut();
  assert.equal(state.signedIn, false);
  assert.equal(state.clientId, fake.clientId);
  assert.equal(stored.has(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY), false);
  const result = await service.exportForAgent(exportParams());
  assert.ok(!result.ok && result.code === "notConnected");
});

test("the test base URL is honoured only on http loopback", () => {
  const warnings: string[] = [];
  const bad = resolveGoogleWorkspaceEndpoints({ [GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]: "https://evil.example.com" }, (m) => warnings.push(m));
  assert.equal(bad.drive, "https://www.googleapis.com/drive/v3");
  assert.equal(bad.testOrigin, undefined);
  assert.equal(warnings.length, 1);
  const remoteHttp = resolveGoogleWorkspaceEndpoints({ [GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]: "http://192.168.1.5:9" });
  assert.equal(remoteHttp.testOrigin, undefined);
  const good = resolveGoogleWorkspaceEndpoints({ [GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]: "http://127.0.0.1:4567" });
  assert.equal(good.token, "http://127.0.0.1:4567/token");
  assert.equal(resolveGoogleWorkspaceEndpoints({}).authorize, "https://accounts.google.com/o/oauth2/v2/auth");
});

test("the renderer credential service cannot read, write or delete the Google secrets", async () => {
  const renderer = createRendererCredentialService(credentials());
  for (const key of [GOOGLE_WORKSPACE_CLIENT_SECRET_KEY, GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY]) {
    await assert.rejects(renderer.load(key), /private to the Host/u);
    await assert.rejects(renderer.save(key, "x1234567"), /private to the Host/u);
    await assert.rejects(renderer.delete(key), /private to the Host/u);
  }
});

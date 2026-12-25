// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/headless-server-network-posture.row2397.test.ts (needs the built CLI bundle).
// Row 2397 (specs/headless-server.md, "Network posture"): the server binds loopback only, refuses any other --host,
// rejects unknown Host and Origin headers with 403 on every method, and gives POST calls no cookie-style ambient
// authority: without a bearer token a POST is 401 even from the server's own origin.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { cliBundleAvailable, createTestHome, ownerToken, rawRequest, runCli, startFakeModel, startServe, type FakeModel, type RunningServe, type TestHome } from "./support/headlessServer.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;
let serve: RunningServe;
let owner: string;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-posture-");
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
});
after(async () => {
  if (skip) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

test("a non-loopback --host is refused before anything listens", { skip, timeout: 60_000 }, async () => {
  for (const host of ["0.0.0.0", "192.168.1.5", "::"]) {
    const result = await runCli(["serve", "--port", "0", "--host", host], { env: home.env, cwd: home.workspace });
    assert.notEqual(result.code, 0, host);
    assert.match(result.stderr + result.stdout, /must be a loopback address/u, host);
  }
  assert.match(serve.url, /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/u, "the default bind is loopback");
});

test("unknown Host and Origin are 403 on POST and DELETE too; a POST without a token is 401 from the server's own origin", { skip, timeout: 60_000 }, async () => {
  const post = (headers: Record<string, string>) => rawRequest(`${serve.url}/v1/runs/none/cancel`, { method: "POST", headers, body: {} });
  assert.equal((await post({ host: `attacker.example:${serve.port}`, authorization: `Bearer ${owner}` })).status, 403);
  assert.equal((await post({ origin: "https://attacker.example", authorization: `Bearer ${owner}` })).status, 403);
  assert.equal((await post({ origin: "null", authorization: `Bearer ${owner}` })).status, 403);
  const del = await rawRequest(`${serve.url}/v1/runs/none`, { method: "DELETE", headers: { origin: "https://attacker.example", authorization: `Bearer ${owner}` } });
  assert.equal(del.status, 403);
  assert.equal((await post({ origin: serve.url })).status, 401, "no token, no ambient authority");
  assert.notEqual((await post({ origin: serve.url, authorization: `Bearer ${owner}` })).status, 403);
});

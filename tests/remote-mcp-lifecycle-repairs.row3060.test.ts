import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { RemoteMcpOAuth, REMOTE_MCP_GRANT_TTL_MS, REMOTE_MCP_MAX_GRANTS } from "../packages/desktop/src/main/remoteMcp/remoteMcpOAuth.ts";
const A = "https://127.0.0.1:47831/mcp";
const B = "https://127.0.0.1:47832/mcp";
const redirect = "http://127.0.0.1:33418/callback";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
function fixture() {
  const clock = { now: 1_800_000_000_000 };
  const owner = new RemoteMcpOAuth({ now: () => clock.now, persist: async () => {} }, null);
  const registered = owner.register({ redirect_uris: [redirect], client_name: "Disposable client" });
  assert.ok(registered.ok); if (!registered.ok) throw new Error("registration failed");
  const clientId = registered.client.clientId;
  const approve = async (resource = A) => {
    const auth = owner.authorize({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "fixture", scope: "mcp", resource }, resource);
    assert.equal(auth.kind, "approval"); if (auth.kind !== "approval") throw new Error("authorization failed");
    const result = await owner.answer(auth.pending.requestId, "approve", async () => ({ ok: true, approver: { kind: "pairingCode" } }));
    assert.ok(result.ok, JSON.stringify(result)); if (!result.ok) throw new Error("approval failed");
    return { grantId: result.grantId, code: new URL(result.redirectTo).searchParams.get("code")! };
  };
  const exchange = (code: string, current = A, resource: unknown = undefined) => owner.exchangeCode({ code, clientId, redirectUri: redirect, codeVerifier: verifier, resource }, current);
  return { owner, clock, clientId, approve, exchange };
}
test("expired capacity permits fresh 30-day approval without restarting and aborts expired calls", async () => {
  const f = fixture();
  const first = await f.approve(); const tokens = await f.exchange(first.code);
  assert.ok(tokens.ok); if (!tokens.ok) return;
  const access = f.owner.authorizeAccess(`Bearer ${tokens.answer.access_token}`, A); assert.ok(access);
  for (let i = 1; i < REMOTE_MCP_MAX_GRANTS; i++) await f.approve();
  assert.equal(f.owner.listGrants().length, REMOTE_MCP_MAX_GRANTS);
  f.clock.now += REMOTE_MCP_GRANT_TTL_MS + 1;
  await f.approve();
  assert.equal(f.owner.listGrants().length, 1);
  assert.equal(f.owner.snapshot().grants.length, 1);
  assert.equal(f.owner.listGrants()[0]!.expiresAt, f.clock.now + REMOTE_MCP_GRANT_TTL_MS);
  assert.equal(access.signal.aborted, true);
  assert.equal(f.owner.authorizeAccess(`Bearer ${tokens.answer.access_token}`, A), null);
});
for (const resource of [undefined, A, B]) {
  test(`code issued on A cannot exchange on B with resource ${String(resource)}`, async () => {
    const f = fixture(); const first = await f.approve();
    assert.equal((await f.exchange(first.code, B, resource)).ok, false);
    const fresh = await f.approve(B); assert.equal((await f.exchange(fresh.code, B, B)).ok, true);
  });
  test(`refresh issued on A cannot rotate on B with resource ${String(resource)}`, async () => {
    const f = fixture(); const first = await f.approve(); const tokens = await f.exchange(first.code);
    assert.ok(tokens.ok); if (!tokens.ok) return;
    assert.equal((await f.owner.refresh({ refreshToken: tokens.answer.refresh_token, clientId: f.clientId, resource }, B)).ok, false);
    assert.equal((await f.owner.refresh({ refreshToken: tokens.answer.refresh_token, clientId: f.clientId, resource: A }, A)).ok, true);
  });
}

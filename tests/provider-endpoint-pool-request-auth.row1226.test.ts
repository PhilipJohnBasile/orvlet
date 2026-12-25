// Run with: pnpm exec tsx --test tests/provider-endpoint-pool-request-auth.row1226.test.ts
// specs/ollama-endpoint-pools.md "Pool routing": the real Host request-auth resolver with a local
// endpoint pool. Only the selected member's credential and base URL leave with a request; a bound
// request keeps its endpoint or fails; revoking a member or a model keeps requests off it.
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { ProviderEndpointPoolState } from "../packages/services/src/model-provider/providerEndpointPool.v153Row1226.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletProviderRuntimeHeadersResponseSchema,
  orvletProviderEndpointLeaseReleasedSchema,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";

const refA = "provider:11111111-1111-4111-8111-111111111111";
const refB = "provider:22222222-2222-4222-8222-222222222222";
const keyA = "synthetic-key-A-0001";
const keyB = "synthetic-key-B-0002";

function fixture(options: { keylessA?: boolean; keylessB?: boolean; members?: string[]; modelsB?: string[]; apiTypeC?: string } = {}) {
  const providers: Record<string, { config: { access: Record<string, unknown>; api: { type: string; baseUrl: string } } }> = {
    a: { config: { access: { ...(options.keylessA ? {} : { credentialRef: refA }), endpointPool: { providerIds: options.members ?? ["b", "c"] } }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11001/v1" } } },
    b: { config: { access: options.keylessB ? {} : { credentialRef: refB }, api: { type: "openai-chat-completions", baseUrl: "http://192.168.1.21:11434/v1" } } },
    // c serves another model only, so it never joins a request for "qwen".
    c: { config: { access: {}, api: { type: options.apiTypeC ?? "openai-chat-completions", baseUrl: "http://192.168.1.22:11434/v1" } } },
  };
  const models: Record<string, string[]> = { a: ["qwen"], b: options.modelsB ?? ["qwen"], c: ["llama"] };
  // The real registry returns stable model objects; the resolver compares them by identity.
  const modelObjects = new Map<string, { config: { enabled: boolean } }>();
  const modelFor = (providerId: string, modelId: string) => {
    if (!models[providerId]?.includes(modelId)) return undefined;
    const key = `${providerId}/${modelId}`;
    if (!modelObjects.has(key)) modelObjects.set(key, { config: { enabled: true } });
    return modelObjects.get(key);
  };
  const loads: string[] = [];
  const pools = new ProviderEndpointPoolState(() => 1_000, (() => { let id = 0; return () => `lease-${++id}`; })());
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => providers[id],
      getModel: modelFor,
    } as never,
    credentialStore: {
      load: async (ref: string) => {
        loads.push(ref);
        if (ref === refA) return JSON.stringify({ schemaVersion: 1, providerId: "a", apiKey: keyA });
        if (ref === refB) return JSON.stringify({ schemaVersion: 1, providerId: "b", apiKey: keyB, headers: { "X-B": "b-header" } });
        return null;
      },
    },
    endpointPools: pools,
  });
  const request = (requestId: string, extra: Partial<OrvletProviderRuntimeHeadersRequestParams> = {}): OrvletProviderRuntimeHeadersRequestParams =>
    orvletProviderRuntimeHeadersRequestParamsSchema.parse({
      requestId, sessionId: "s", reason: "model-request",
      workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
      providerId: "a", modelSelection: { providerId: "a", modelId: "qwen" },
      credentialBinding: { credentialRef: refA, apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:11001/v1" },
      ...extra,
    });
  const resolveChecked = async (params: OrvletProviderRuntimeHeadersRequestParams) =>
    orvletProviderRuntimeHeadersResponseSchema.parse(await resolve(params));
  return { providers, pools, loads, request, resolve: resolveChecked };
}

test("concurrent requests spread over the primary and the eligible member, each with its own credential", async () => {
  const f = fixture();
  const first = await f.resolve(f.request("r1"));
  const second = await f.resolve(f.request("r2"));
  const third = await f.resolve(f.request("r3"));
  assert.ok(first.headersApplied && second.headersApplied && third.headersApplied);
  // r1: primary (configured order wins the 0/0 tie); r2: member b (primary has one in flight); r3: tie again → primary.
  assert.deepEqual(first.requestAuth, { apiKey: keyA, credentialRef: refA });
  assert.deepEqual(first.endpointLease, { leaseId: "lease-1", endpointId: "a", poolSize: 2 });
  assert.deepEqual(second.requestAuth, { apiKey: keyB, headers: { "X-B": "b-header" }, endpoint: { endpointId: "b", baseUrl: "http://192.168.1.21:11434/v1" } });
  assert.deepEqual(second.endpointLease, { leaseId: "lease-2", endpointId: "b", poolSize: 2 });
  assert.equal(third.requestAuth?.endpoint, undefined);
  assert.equal(third.endpointLease?.endpointId, "a");
  // Member c (other model) never appears, and only the selected endpoint's secret was loaded per request.
  assert.deepEqual(f.loads, [refA, refA, refB, refA]);
  assert.equal(JSON.stringify(second).includes(keyA), false, "the primary key never travels with a member request");
});

test("a keyless member yields no fabricated credential, and a later attempt keeps its endpoint until released", async () => {
  const f = fixture({ keylessB: true });
  await f.resolve(f.request("r1"));
  const bound = await f.resolve(f.request("r2"));
  assert.ok(bound.headersApplied);
  assert.deepEqual(bound.requestAuth, { endpoint: { endpointId: "b", baseUrl: "http://192.168.1.21:11434/v1" } });
  const lease = bound.endpointLease!;
  // Retry of the same logical request: the same lease, no new reservation.
  const retry = await f.resolve(f.request("r2-attempt-2", { endpointLease: { leaseId: lease.leaseId } }));
  assert.ok(retry.headersApplied);
  assert.deepEqual(retry.endpointLease, lease);
  assert.equal(f.pools.inFlightCount("a", "b"), 1);
  // Released (the agent reported the outcome): the bound attempt fails rather than moving elsewhere.
  const released = orvletProviderEndpointLeaseReleasedSchema.parse({
    sessionId: "s", workspace: { workspaceKey: "/qa", workspacePath: "/qa" }, providerId: "a", leaseId: lease.leaseId, outcome: "transient-failure",
  });
  assert.equal(f.pools.release({ poolId: released.providerId, leaseId: released.leaseId, outcome: released.outcome }), true);
  const stale = await f.resolve(f.request("r2-attempt-3", { endpointLease: { leaseId: lease.leaseId } }));
  assert.equal(stale.headersApplied, false);
  assert.match(stale.errorMessage ?? "", /no longer available/u);
  // b is cooling down: the next distinct request goes to the primary even though it is busier.
  const next = await f.resolve(f.request("r4"));
  assert.ok(next.headersApplied);
  assert.equal(next.endpointLease?.endpointId, "a");
  assert.equal(f.pools.isHealthy("a", "b"), false);
});

test("model matching and revocation are re-checked at request time; a bound request is never moved to the primary", async () => {
  const f = fixture();
  await f.resolve(f.request("r1"));
  const onB = await f.resolve(f.request("r2"));
  assert.ok(onB.headersApplied && onB.endpointLease?.endpointId === "b");
  // The user removes b from the pool: its bound attempt fails, new requests only use the primary.
  f.providers.a!.config.access.endpointPool = { providerIds: ["c"] };
  const revoked = await f.resolve(f.request("r2-attempt-2", { endpointLease: { leaseId: onB.endpointLease.leaseId } }));
  assert.equal(revoked.headersApplied, false);
  const afterRevoke = await f.resolve(f.request("r3"));
  assert.ok(afterRevoke.headersApplied);
  assert.equal(afterRevoke.endpointLease?.endpointId, "a");
  assert.equal(afterRevoke.endpointLease?.poolSize, 1);
  // No pool at all: a bound attempt still cannot fall back to the primary silently.
  f.providers.a!.config.access.endpointPool = null;
  const noPool = await f.resolve(f.request("r2-attempt-3", { endpointLease: { leaseId: onB.endpointLease.leaseId } }));
  assert.equal(noPool.headersApplied, false);
  assert.match(noPool.errorMessage ?? "", /no longer exists/u);
  const plain = await f.resolve(f.request("r5"));
  assert.ok(plain.headersApplied);
  assert.equal(plain.endpointLease, undefined);
});

test("a member that stops serving the model, changes API format or is not local is not eligible", async () => {
  for (const variant of [
    fixture({ modelsB: ["llama"] }),
    fixture({ members: ["c"], apiTypeC: "anthropic-messages" }),
  ]) {
    const r1 = await variant.resolve(variant.request("r1"));
    const r2 = await variant.resolve(variant.request("r2"));
    assert.ok(r1.headersApplied && r2.headersApplied);
    assert.equal(r1.endpointLease?.endpointId, "a");
    assert.equal(r2.endpointLease?.endpointId, "a", "only the primary serves the model");
    assert.equal(r2.requestAuth?.endpoint, undefined);
  }
  const remote = fixture();
  remote.providers.b!.config.api.baseUrl = "https://provider.example/v1";
  await remote.resolve(remote.request("r1"));
  const r2 = await remote.resolve(remote.request("r2"));
  assert.ok(r2.headersApplied);
  assert.equal(r2.endpointLease?.endpointId, "a", "a public endpoint never joins a local pool");
});

test("the protocol accepts only local-network pooled endpoints with the fixed /v1 path", () => {
  const ok = (baseUrl: string) =>
    orvletProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true, requestAuth: { endpoint: { endpointId: "b", baseUrl } },
    }).success;
  assert.equal(ok("http://192.168.1.21:11434/v1"), true);
  assert.equal(ok("http://studio.local:11434/v1"), true);
  assert.equal(ok("http://127.0.0.1:11434/v1"), true);
  assert.equal(ok("https://api.example.com/v1"), false);
  assert.equal(ok("http://192.168.1.21:11434/admin"), false);
  assert.equal(ok("http://user:pw@192.168.1.21:11434/v1"), false);
  assert.equal(ok("http://192.168.1.21:11434/v1?key=x"), false);
});

test("a keyless primary with a pool (local Ollama) still spreads requests, with no fabricated credential", async () => {
  const f = fixture({ keylessA: true, keylessB: true });
  const keyless = (id: string) => f.request(id, { credentialBinding: undefined });
  const first = await f.resolve(keyless("k1"));
  const second = await f.resolve(keyless("k2"));
  assert.ok(first.headersApplied && second.headersApplied);
  assert.deepEqual(first.requestAuth, {}, "the primary itself: nothing but the lease");
  assert.equal(first.endpointLease?.endpointId, "a");
  assert.deepEqual(second.requestAuth, { endpoint: { endpointId: "b", baseUrl: "http://192.168.1.21:11434/v1" } });
  assert.equal(second.endpointLease?.endpointId, "b");
  assert.deepEqual(f.loads, [], "no credential was loaded for keyless endpoints");
  // Without a pool, a keyless provider on this Mac needs only its memory lease (row 1628): the Host
  // applies nothing and fabricates no credential.
  f.providers.a!.config.access.endpointPool = undefined;
  const plain = await f.resolve(keyless("k3"));
  assert.deepEqual(plain, { headersApplied: true, requestAuth: {} });
  assert.deepEqual(f.loads, [], "still no credential loaded");
});

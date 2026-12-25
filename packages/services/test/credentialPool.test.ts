// Run with: pnpm exec tsx --test packages/services/test/credentialPool.test.ts
// specs/credential-pools.md: key selection, cooldowns and the invalid state of a provider's pool.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCredentialPoolStatusView,
  createCredentialPoolState,
  POOL_COOLDOWN_DEFAULT_MS,
  POOL_COOLDOWN_MAX_MS,
  POOL_COOLDOWN_MIN_MS,
  poolKeyIds,
  resolvePoolCooldownMs,
} from "../src/model-provider/credentialPool.js";
import { createProviderSettingsService } from "../src/model-provider/providerFacadeServices.js";

const KEYS = ["primary", "k-aaaaaaaaaaaa", "k-bbbbbbbbbbbb"];

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("round robin walks the pool in order and skips cooling keys", () => {
  const time = clock();
  const pools = createCredentialPoolState(time.now);
  assert.deepEqual(
    [1, 2, 3, 4].map(() => pools.select("p", KEYS, "round-robin").keyId),
    ["primary", "k-aaaaaaaaaaaa", "k-bbbbbbbbbbbb", "primary"],
  );
  // Key 1 is rate limited: the next selections skip it until the cooldown ends.
  pools.report("p", KEYS, { keyId: "primary", outcome: "rate_limited", retryAfterMs: 5_000 });
  assert.deepEqual(
    [1, 2, 3].map(() => pools.select("p", KEYS, "round-robin").keyId),
    ["k-aaaaaaaaaaaa", "k-bbbbbbbbbbbb", "k-aaaaaaaaaaaa"],
  );
  time.advance(5_000);
  assert.equal(pools.select("p", KEYS, "round-robin").keyId, "k-bbbbbbbbbbbb");
  assert.equal(pools.select("p", KEYS, "round-robin").keyId, "primary");
});

test("fill first always takes the first available key", () => {
  const time = clock();
  const pools = createCredentialPoolState(time.now);
  assert.equal(pools.select("p", KEYS, "fill-first").keyId, "primary");
  assert.equal(pools.select("p", KEYS, "fill-first").keyId, "primary");
  pools.report("p", KEYS, { keyId: "primary", outcome: "rate_limited" });
  assert.equal(pools.select("p", KEYS, "fill-first").keyId, "k-aaaaaaaaaaaa");
  pools.report("p", KEYS, { keyId: "k-aaaaaaaaaaaa", outcome: "rate_limited", retryAfterMs: 120_000 });
  assert.equal(pools.select("p", KEYS, "fill-first").keyId, "k-bbbbbbbbbbbb");
  time.advance(POOL_COOLDOWN_DEFAULT_MS);
  // Key 1's default cooldown ended first; fill first goes back to it.
  assert.equal(pools.select("p", KEYS, "fill-first").keyId, "primary");
});

test("an invalid key stays out of rotation and is reported as invalid", () => {
  const time = clock();
  const pools = createCredentialPoolState(time.now);
  pools.report("p", KEYS, { keyId: "k-aaaaaaaaaaaa", outcome: "invalid" });
  time.advance(POOL_COOLDOWN_MAX_MS * 2);
  const chosen = [1, 2, 3, 4].map(() => pools.select("p", KEYS, "round-robin").keyId);
  assert.equal(chosen.includes("k-aaaaaaaaaaaa"), false);
  const status = pools.status("p", KEYS);
  assert.equal(status.find((key) => key.keyId === "k-aaaaaaaaaaaa")?.state, "invalid");
  assert.equal(status.find((key) => key.keyId === "primary")?.state, "ready");
});

test("with no available key the soonest-ending cooldown is chosen and reported unavailable", () => {
  const time = clock();
  const pools = createCredentialPoolState(time.now);
  pools.report("p", KEYS, { keyId: "primary", outcome: "rate_limited", retryAfterMs: 30_000 });
  pools.report("p", KEYS, { keyId: "k-aaaaaaaaaaaa", outcome: "rate_limited", retryAfterMs: 10_000 });
  pools.report("p", KEYS, { keyId: "k-bbbbbbbbbbbb", outcome: "invalid" });
  const before = pools.status("p", KEYS).find((key) => key.keyId === "k-aaaaaaaaaaaa")?.lastUsedAt;
  // A rotation request discards an unavailable key, so it is not recorded as used.
  assert.deepEqual(pools.select("p", KEYS, "round-robin", { recordUnavailable: false }), {
    keyId: "k-aaaaaaaaaaaa",
    available: false,
  });
  assert.equal(pools.status("p", KEYS).find((key) => key.keyId === "k-aaaaaaaaaaaa")?.lastUsedAt, before);
  assert.deepEqual(pools.select("p", KEYS, "round-robin"), { keyId: "k-aaaaaaaaaaaa", available: false });
  const status = pools.status("p", KEYS).find((key) => key.keyId === "k-aaaaaaaaaaaa");
  assert.equal(status?.state, "cooling");
  assert.equal(status?.cooldownUntil, 1_000_000 + 10_000);
  assert.equal(status?.lastUsedAt, 1_000_000);
});

test("cooldowns follow Retry-After within 1 s and 1 h, 60 s without it", () => {
  assert.equal(resolvePoolCooldownMs(undefined), POOL_COOLDOWN_DEFAULT_MS);
  assert.equal(resolvePoolCooldownMs(10), POOL_COOLDOWN_MIN_MS);
  assert.equal(resolvePoolCooldownMs(7_200_000), POOL_COOLDOWN_MAX_MS);
  assert.equal(resolvePoolCooldownMs(2_500), 2_500);
  assert.equal(resolvePoolCooldownMs(Number.NaN), POOL_COOLDOWN_DEFAULT_MS);
});

test("outcomes for unknown key ids and removed keys are ignored", () => {
  const pools = createCredentialPoolState(clock().now);
  pools.report("p", KEYS, { keyId: "k-cccccccccccc", outcome: "invalid" });
  assert.deepEqual(
    pools.status("p", KEYS).map((key) => key.state),
    ["ready", "ready", "ready"],
  );
  pools.report("p", KEYS, { keyId: "k-bbbbbbbbbbbb", outcome: "invalid" });
  // The key was removed and added again with a new id: nothing carries over.
  const nextKeys = ["primary", "k-aaaaaaaaaaaa", "k-dddddddddddd"];
  assert.deepEqual(
    pools.status("p", nextKeys).map((key) => key.state),
    ["ready", "ready", "ready"],
  );
  // Pools of different providers are independent.
  pools.report("q", KEYS, { keyId: "primary", outcome: "invalid" });
  assert.equal(pools.status("p", nextKeys)[0]?.state, "ready");
});

test("the status view carries ids, hints, states and times only", () => {
  const pools = createCredentialPoolState(clock().now);
  const keyPool = {
    strategy: "round-robin" as const,
    primaryHint: "…1a2b",
    keys: [{ id: "k-aaaaaaaaaaaa", hint: "…3c4d" }, { id: "k-bbbbbbbbbbbb" }],
  };
  assert.deepEqual(poolKeyIds(keyPool), KEYS);
  assert.equal(poolKeyIds({ keys: [] }), undefined);
  assert.equal(buildCredentialPoolStatusView("p", null, pools), null);
  pools.select("p", KEYS, "round-robin");
  const view = buildCredentialPoolStatusView("p", keyPool, pools);
  assert.deepEqual(view, {
    providerId: "p",
    strategy: "round-robin",
    keys: [
      { keyId: "primary", state: "ready", lastUsedAt: 1_000_000, hint: "…1a2b" },
      { keyId: "k-aaaaaaaaaaaa", state: "ready", hint: "…3c4d" },
      { keyId: "k-bbbbbbbbbbbb", state: "ready" },
    ],
  });
});

test("replacing Key 1 forgets its invalid mark and cooldown; other keys keep theirs", () => {
  const pools = createCredentialPoolState(() => 1_000);
  const ids = ["primary", "k-aaaaaaaaaaaa"];
  pools.report("p", ids, { keyId: "primary", outcome: "invalid" });
  pools.report("p", ids, { keyId: "k-aaaaaaaaaaaa", outcome: "rate_limited", retryAfterMs: 30_000 });
  assert.equal(pools.status("p", ids)[0]?.state, "invalid");
  pools.forget("p", "primary");
  const status = pools.status("p", ids);
  assert.equal(status[0]?.state, "ready");
  assert.equal(status[1]?.state, "cooling");
  // Forgetting a provider or key that has no state is harmless.
  pools.forget("other", "primary");
});

test("a provider save that changes the API key resets Key 1's pool state", async () => {
  const changed: string[] = [];
  const facade = { savePersonalProviderOverlay: async () => ({}) } as unknown as Parameters<typeof createProviderSettingsService>[0];
  const service = createProviderSettingsService(facade, async () => {}, undefined, undefined, undefined, undefined, undefined, (id) => changed.push(id));
  await service.savePersonalProviderOverlay("p" as never, { access: { type: "api-key", keyPool: null } } as never);
  assert.deepEqual(changed, [], "a pool-only save keeps Key 1's state");
  await service.savePersonalProviderOverlay("p" as never, { access: { type: "api-key", apiKey: "new-value" } } as never);
  await service.savePersonalProviderOverlay("p" as never, { access: { type: "api-key", apiKey: null } } as never);
  assert.deepEqual(changed, ["p", "p"], "replacing or removing Key 1 resets it");
});

import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import {
  createLinkPreviewFetcher,
  LINK_PREVIEW_CACHE_TTL_MS,
  LINK_PREVIEW_FAILURE_TTL_MS,
} from "../packages/desktop/src/main/linkPreview/linkPreviewFetcher.ts";
import type { LinkPreviewPolicy } from "../packages/shared/src/index.ts";
import { policyFrom } from "../packages/desktop/src/main/linkPreview/linkPreviewPolicy.ts";
const all: LinkPreviewPolicy = { mode: "all", allowedDomains: [] };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const address = { address: "127.0.0.1", family: 4 as const };
async function site(t: TestContext) {
  let requests = 0;
  const held = deferred<void>(),
    arrived = deferred<void>();
  const server = createServer(async (req, res) => {
    requests++;
    if (req.url === "/held") {
      arrived.resolve();
      await held.promise;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<head><title>Current page ${requests}</title></head>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    held.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: (path = "/page") => `http://public.example:${port}${path}`,
    held,
    arrived,
    get requests() {
      return requests;
    },
  };
}
function setup(extra: Partial<Parameters<typeof createLinkPreviewFetcher>[0]> = {}) {
  let policy = all;
  const owner = createLinkPreviewFetcher({
    getPolicy: () => policy,
    resolve: async () => address,
    isAddressAllowed: (value) => value === address.address,
    ...extra,
  });
  return {
    owner,
    change(next: LinkPreviewPolicy) {
      policy = next;
      owner.clearCache();
    },
  };
}
test("revocation during DNS and same-policy return refuse the old request without a connection", async (t) => {
  const target = await site(t),
    dns = deferred<typeof address>(),
    resolving = deferred<void>();
  let lookups = 0;
  const { owner, change } = setup({
    resolve: async () => {
      if (++lookups === 1) {
        resolving.resolve();
        return dns.promise;
      }
      return address;
    },
  });
  const old = owner.fetch(target.url());
  await resolving.promise;
  change({ mode: "off", allowedDomains: [] });
  change(all);
  const current = owner.fetch(target.url());
  assert.deepEqual(await old, { ok: false, reason: "notAllowed" });
  dns.resolve(address);
  assert.equal((await current).ok, true);
  assert.equal(target.requests, 1);
  assert.equal((await owner.fetch(target.url())).ok, true);
  assert.equal(target.requests, 1, "late old finally cannot delete or replace new cache");
});
test("active response cannot survive domain policy revocation", async (t) => {
  const target = await site(t);
  const { owner, change } = setup();
  const pending = owner.fetch(target.url("/held"));
  await target.arrived.promise;
  change({ mode: "allowedDomains", allowedDomains: ["other.example"] });
  assert.deepEqual(await pending, { ok: false, reason: "notAllowed" });
  target.held.resolve();
  change(all);
  assert.equal((await owner.fetch(target.url("/held"))).ok, true);
});
test("four blocked resolvers plus queued requests are invalidated before any network I/O", async (t) => {
  const target = await site(t),
    gate = deferred<typeof address>(),
    entered = deferred<void>();
  let resolving = 0;
  const { owner, change } = setup({
    resolve: async () => {
      if (++resolving === 4) entered.resolve();
      return gate.promise;
    },
  });
  const pending = Array.from({ length: 7 }, (_, i) => owner.fetch(target.url(`/page?${i}`)));
  await entered.promise;
  change({ mode: "off", allowedDomains: [] });
  const results = await Promise.all(pending);
  gate.resolve(address);
  assert.ok(results.every((value) => !value.ok && value.reason === "off"));
  assert.equal(resolving, 4);
  assert.equal(target.requests, 0);
});
test("DNS itself has a finite deadline, and late resolution starts no request", async (t) => {
  const target = await site(t),
    dns = deferred<typeof address>();
  const { owner } = setup({ resolve: async () => dns.promise, timeoutMs: 20 });
  assert.deepEqual(await owner.fetch(target.url()), { ok: false, reason: "timeout" });
  dns.resolve(address);
  await Promise.resolve();
  assert.equal(target.requests, 0);
});
test("Main success and failure TTLs remain bounded and policy clear refetches", async (t) => {
  const target = await site(t);
  let now = 0,
    dnsCalls = 0,
    fail = false;
  const { owner, change } = setup({
    now: () => now,
    resolve: async () => {
      dnsCalls++;
      if (fail) throw Error("fixture");
      return address;
    },
  });
  assert.equal((await owner.fetch(target.url())).ok, true);
  now = LINK_PREVIEW_CACHE_TTL_MS - 1;
  await owner.fetch(target.url());
  assert.equal(target.requests, 1);
  now++;
  await owner.fetch(target.url());
  assert.equal(target.requests, 2);
  change(all);
  fail = true;
  assert.equal((await owner.fetch(target.url())).ok, false);
  const failedLookups = dnsCalls;
  now += LINK_PREVIEW_FAILURE_TTL_MS - 1;
  await owner.fetch(target.url());
  assert.equal(dnsCalls, failedLookups);
  now++;
  fail = false;
  assert.equal((await owner.fetch(target.url())).ok, true);
  assert.equal(target.requests, 3);
});

test("duplicate normalized settings preserve Main policy identity; effective changes advance it", () => {
  const previous: LinkPreviewPolicy = {
    mode: "allowedDomains",
    allowedDomains: ["python.org", "example.com"],
  };
  assert.equal(policyFrom({ linkPreviewMode: "allowedDomains" }, previous), previous);
  assert.equal(
    policyFrom(
      { linkPreviewAllowedDomains: ["EXAMPLE.com", "*.python.org", "python.org"] },
      previous,
    ),
    previous,
  );
  assert.notEqual(policyFrom({ linkPreviewAllowedDomains: ["python.org"] }, previous), previous);
  assert.equal(policyFrom({ linkPreviewMode: "invalid" }, previous).mode, "off");
});

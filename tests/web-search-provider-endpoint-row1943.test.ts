// Custom provider standalone web search (specs/web-search.md): loopback fixture endpoint only.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { searchWithBackend } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-backends.ts";
import { NodeHttpClientAdapter } from "../apps/orvlet-cli/packages/adapters/src/http/index.ts";
import { resolveWebSearchBackendForRequest } from "../packages/shared/src/web-search.ts";
import { providerStandaloneWebSearchDataSchema } from "../packages/provider/src/config/provider-data-schema.ts";

async function withFixture(run: (url: string, hits: string[]) => Promise<void>): Promise<void> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.headers.authorization ?? "no-auth"} ${Buffer.concat(chunks).toString()}`);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ results: [{ title: "Fixture", url: "https://example.com/a", snippet: "hello" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/search`, hits);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a provider without the declaration is refused and nothing is contacted", async () => {
  const response = await resolveWebSearchBackendForRequest({
    settings: { backend: "provider", providerId: "p1" },
    loadCredential: async () => null,
    loadProviderSearchUrl: async () => undefined,
  });
  assert.equal(response.ok, false);
  if (!response.ok) assert.match(response.errorMessage, /p1 does not declare/);
});

test("search off by default: no backend means no resolution", async () => {
  const response = await resolveWebSearchBackendForRequest({
    settings: undefined,
    loadCredential: async () => null,
    loadProviderSearchUrl: async () => "http://127.0.0.1:1/search",
  });
  assert.equal(response.ok, false);
});

test("a declaring provider is queried keylessly and results are returned", async () => {
  await withFixture(async (url, hits) => {
    const response = await resolveWebSearchBackendForRequest({
      settings: { backend: "provider", providerId: "p1" },
      loadCredential: async () => {
        throw new Error("no credential must be read");
      },
      loadProviderSearchUrl: async (id) => (id === "p1" ? url : undefined),
    });
    assert.ok(response.ok);
    const result = await searchWithBackend({
      query: "node",
      config: { backend: "provider", baseUrl: response.ok ? response.baseUrl : undefined },
      http: new NodeHttpClientAdapter(),
    } as never);
    assert.equal(result.results[0]?.url, "https://example.com/a");
    assert.equal(hits.length, 1);
    assert.match(hits[0]!, /^POST no-auth .*"query":"node"/);
  });
});

test("the provider declaration schema rejects user info and non-http URLs", () => {
  assert.ok(providerStandaloneWebSearchDataSchema.safeParse({ url: "http://127.0.0.1:9/s" }).success);
  assert.ok(!providerStandaloneWebSearchDataSchema.safeParse({ url: "http://u:p@host/s" }).success);
  assert.ok(!providerStandaloneWebSearchDataSchema.safeParse({ url: "file:///etc/passwd" }).success);
});

// Run with: pnpm exec tsx --tsconfig apps/orvlet-cli/packages/core/tsconfig.json --test apps/orvlet-cli/packages/core/test/imagesearch.row2382.test.ts
// ImageSearch backends (specs/image-search.md; ledger row 2382): the request each supported backend
// gets, the parsing of its image results, deduplication and the refusal of an unsupported backend.
import assert from "node:assert/strict";
import test from "node:test";
import type { HttpClientPort, HttpClientRequest } from "@orvlet/contracts";
import { searchImagesWithBackend } from "../src/tool/handlers/imagesearch-backends.js";

function fakeHttp(body: unknown): { http: HttpClientPort; requests: HttpClientRequest[] } {
  const requests: HttpClientRequest[] = [];
  return {
    requests,
    http: {
      async request(request) {
        requests.push(request);
        const bytes = new TextEncoder().encode(JSON.stringify(body));
        return { url: request.url, status: 200, statusText: "OK", headers: {}, body: bytes, bytes: bytes.length, durationMs: 1 };
      },
    },
  };
}

test("SearXNG gets the JSON image category and its image results keep the page, image and thumbnail", async () => {
  const { http, requests } = fakeHttp({
    results: [
      { title: "A chart", url: "https://example.com/page", img_src: "https://cdn.example.com/a.png", thumbnail_src: "https://cdn.example.com/a-thumb.png" },
      { title: "Same image", url: "https://other.example.com/page", img_src: "https://cdn.example.com/a.png" },
      { title: "No image", url: "https://example.com/none" },
      { title: "Not http", url: "https://example.com/x", img_src: "javascript:alert(1)" },
    ],
  });
  const result = await searchImagesWithBackend({
    query: "sales chart",
    count: 6,
    config: { backend: "searxng", baseUrl: "http://127.0.0.1:8888/" },
    http,
  });
  const url = new URL(requests[0]!.url);
  assert.equal(url.pathname, "/search");
  assert.equal(url.searchParams.get("q"), "sales chart");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(url.searchParams.get("categories"), "images");
  assert.equal(requests[0]!.egressPolicy, undefined, "a local SearXNG instance is not forced through public egress");
  assert.equal(result.backendLabel, "SearXNG");
  assert.deepEqual(result.results, [
    {
      title: "A chart",
      pageUrl: "https://example.com/page",
      imageUrl: "https://cdn.example.com/a.png",
      thumbnailUrl: "https://cdn.example.com/a-thumb.png",
    },
  ]);
});

test("Brave uses its image endpoint with the key in a header and reads thumbnail/properties", async () => {
  const { http, requests } = fakeHttp({
    results: [
      { title: "Mountains", url: "https://example.com/mountains", source: "example.com", thumbnail: { src: "https://imgs.example.com/m.jpg" }, properties: { url: "https://imgs.example.com/m-full.jpg" } },
      { title: "No image", url: "https://example.com/none" },
    ],
  });
  const result = await searchImagesWithBackend({
    query: "mountains",
    count: 3,
    config: { backend: "brave", apiKey: "secret-key" },
    http,
  });
  const url = new URL(requests[0]!.url);
  assert.equal(url.host, "api.search.brave.com");
  assert.equal(url.pathname, "/res/v1/images/search");
  assert.equal(url.searchParams.get("q"), "mountains");
  assert.equal(url.searchParams.get("count"), "3");
  assert.equal(requests[0]!.egressPolicy, "public");
  assert.equal(requests[0]!.headers?.["X-Subscription-Token"], "secret-key");
  assert.equal(requests[0]!.url.includes("secret-key"), false, "the key is never in the URL");
  assert.deepEqual(result.results, [
    {
      title: "Mountains",
      pageUrl: "https://example.com/mountains",
      imageUrl: "https://imgs.example.com/m-full.jpg",
      thumbnailUrl: "https://imgs.example.com/m.jpg",
      source: "example.com",
    },
  ]);
});

test("an unsupported backend refuses before any request", async () => {
  const { http, requests } = fakeHttp({ results: [] });
  await assert.rejects(
    () => searchImagesWithBackend({ query: "x", count: 2, config: { backend: "tavily", apiKey: "k" }, http }),
    /SearXNG or Brave/u,
  );
  assert.equal(requests.length, 0);
});

test("an HTTP error and a missing key are reported, never hidden", async () => {
  const http: HttpClientPort = {
    async request(request) {
      return { url: request.url, status: 429, statusText: "Too Many Requests", headers: {}, body: new Uint8Array(), bytes: 0, durationMs: 1 };
    },
  };
  await assert.rejects(
    () => searchImagesWithBackend({ query: "x", count: 2, config: { backend: "searxng", baseUrl: "http://127.0.0.1:8888/" }, http }),
    /HTTP 429/u,
  );
  await assert.rejects(
    () => searchImagesWithBackend({ query: "x", count: 2, config: { backend: "brave" }, http }),
    /No API key/u,
  );
});

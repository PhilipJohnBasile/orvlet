// Run with: pnpm exec tsx --test tests/cloud-provider-short-token-cache-v153-row-846.test.ts
// A short-lived Google ADC token must never outlive its OAuth expiration in the Host cache.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderCredentialSourceResolver } from "../packages/services/src/model-provider/credentialSources/credentialSourceResolver.ts";

test("Google ADC does not reuse a token after a sub-five-minute OAuth lifetime expires", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row-846-short-google-token-"));
  try {
    const configDir = join(home, ".config", "gcloud");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "application_default_credentials.json"),
      JSON.stringify({
        type: "authorized_user",
        client_id: "fixture-client-id",
        client_secret: "fixture-client-secret",
        refresh_token: "fixture-refresh-token",
      }),
    );

    let now = 1_800_000_000_000;
    let requests = 0;
    const resolver = createProviderCredentialSourceResolver({
      env: { PATH: process.env.PATH ?? "" },
      homeDir: home,
      now: () => now,
      fetch: async (_input, init) => {
        requests += 1;
        assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "fixture-refresh-token");
        return new Response(
          JSON.stringify({ access_token: `fixture-access-token-${requests}`, expires_in: 30 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const source = { type: "google-adc" as const };
    const loadStoredApiKey = async () => undefined;

    const first = await resolver.resolve({ providerId: "vertex", source, loadStoredApiKey });
    assert.equal(first.apiKey, "fixture-access-token-1");

    now += 31_000;
    const second = await resolver.resolve({ providerId: "vertex", source, loadStoredApiKey });
    assert.equal(second.apiKey, "fixture-access-token-2");
    assert.equal(requests, 2, "expired bearer token must be exchanged before the next provider request");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

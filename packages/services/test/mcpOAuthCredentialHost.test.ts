// Run with: pnpm exec tsx --test packages/services/test/mcpOAuthCredentialHost.test.ts
// The Host's store for its agents' MCP OAuth records (specs/mcp-oauth-storage.md): OS-encrypted
// through the injected cipher, `mcp:oauth:` keys only, guards and compare-and-delete applied in one
// locked write, unreadable records read as absent. No real Keychain is used.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  orvletMcpOAuthCredentialsRequestParamsSchema,
  type OrvletMcpOAuthCredentialsRequestParams,
} from "@orvlet/shared/mcp-oauth-credentials";
import { createMcpOAuthCredentialHost } from "../src/credential/mcpOAuthCredentialHost.ts";
import { createCredentialCipherProvider } from "../src/credential/providers/credentialCipherProvider.ts";

/** Stands in for Main's safeStorage (reversible, never plaintext). */
const osEncryption = {
  encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
  decrypt: async (value: string) => {
    const text = Buffer.from(value, "base64").toString("utf8");
    if (!text.startsWith("os:")) throw new Error("OS credential storage is unavailable.");
    return text.slice(3);
  },
};

async function setup(t: test.TestContext, encryption: typeof osEncryption | null = osEncryption) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-oauth-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "credentials.json");
  const host = createMcpOAuthCredentialHost({
    filePath,
    cipherProvider: createCredentialCipherProvider(encryption ? { encryption } : {}),
  });
  let id = 0;
  const call = (request: Record<string, unknown>) =>
    host(orvletMcpOAuthCredentialsRequestParamsSchema.parse({ requestId: `r${++id}`, ...request }) as OrvletMcpOAuthCredentialsRequestParams);
  return { filePath, call };
}

test("values are OS-encrypted on disk and read back", async (t) => {
  const { filePath, call } = await setup(t);
  assert.deepEqual(await call({ op: "mutate", set: { "mcp:oauth:a:tokens": "tok-1" } }), { ok: true });
  const onDisk = await readFile(filePath, "utf8");
  assert.doesNotMatch(onDisk, /tok-1/u);
  assert.match(onDisk, /enc:os:v1:/u);
  assert.deepEqual(await call({ op: "loadMany", keys: ["mcp:oauth:a:tokens", "mcp:oauth:a:missing"] }), {
    ok: true,
    values: { "mcp:oauth:a:tokens": "tok-1", "mcp:oauth:a:missing": null },
  });
});

test("only MCP OAuth keys are accepted; provider and other secrets are out of reach", () => {
  for (const key of ["provider:1234", "github:token", "storage:key", " mcp:oauth:x", "mcp:oauth:"]) {
    assert.equal(
      orvletMcpOAuthCredentialsRequestParamsSchema.safeParse({ requestId: "r", op: "loadMany", keys: [key] }).success,
      false,
      key,
    );
    assert.equal(
      orvletMcpOAuthCredentialsRequestParamsSchema.safeParse({ requestId: "r", op: "mutate", set: { [key]: "v" } }).success,
      false,
      key,
    );
  }
});

test("a guard that does not match changes nothing; a matching one applies set and delete together", async (t) => {
  const { call } = await setup(t);
  await call({ op: "mutate", set: { "mcp:oauth:a:canonical": "gen-1", "mcp:oauth:a:tokens": "tok-1" } });
  assert.deepEqual(
    await call({ op: "mutate", guard: { key: "mcp:oauth:a:canonical", value: "gen-0" }, delete: ["mcp:oauth:a:tokens"] }),
    { ok: true, guardMatched: false },
  );
  assert.equal((await call({ op: "loadMany", keys: ["mcp:oauth:a:tokens"] })).ok && true, true);
  assert.deepEqual(
    await call({ op: "mutate", guard: { key: "mcp:oauth:a:canonical", value: "gen-1" }, delete: ["mcp:oauth:a:tokens", "mcp:oauth:a:canonical"] }),
    { ok: true, guardMatched: true },
  );
  assert.deepEqual(await call({ op: "loadMany", keys: ["mcp:oauth:a:tokens", "mcp:oauth:a:canonical"] }), {
    ok: true,
    values: { "mcp:oauth:a:tokens": null, "mcp:oauth:a:canonical": null },
  });
});

test("compare-and-delete removes only exact matches", async (t) => {
  const { call } = await setup(t);
  await call({ op: "mutate", set: { "mcp:oauth:a:lease": "mine", "mcp:oauth:b:lease": "theirs" } });
  assert.deepEqual(
    await call({ op: "mutate", deleteIfEqual: { "mcp:oauth:a:lease": "mine", "mcp:oauth:b:lease": "mine" } }),
    { ok: true, deleted: { "mcp:oauth:a:lease": true, "mcp:oauth:b:lease": false } },
  );
});

test("unreadable records read as absent; other records and non-MCP keys are untouched", async (t) => {
  const { filePath, call } = await setup(t);
  await writeFile(
    filePath,
    JSON.stringify({ "mcp:oauth:c:tokens": "enc:kc:v1:a.b.c", "provider:keep": "enc:os:v1:x", "other": "plain" }),
  );
  assert.deepEqual(await call({ op: "loadMany", keys: ["mcp:oauth:c:tokens"] }), {
    ok: true,
    values: { "mcp:oauth:c:tokens": null },
  });
  await call({ op: "mutate", set: { "mcp:oauth:c:tokens": "new" } });
  const records = JSON.parse(await readFile(filePath, "utf8")) as Record<string, string>;
  assert.equal(records["provider:keep"], "enc:os:v1:x");
  assert.equal(records.other, "plain");
});

test("without OS encryption nothing is written and the answer says why", async (t) => {
  const { filePath, call } = await setup(t, null);
  const response = await call({ op: "mutate", set: { "mcp:oauth:a:tokens": "tok" } });
  assert.equal(response.ok, false);
  assert.match(response.ok ? "" : response.errorMessage, /OS credential storage is unavailable/u);
  await assert.rejects(readFile(filePath, "utf8"), /ENOENT/u);
});

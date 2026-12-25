import assert from "node:assert/strict";
import test from "node:test";
import { createForgeAuth, createMemoryForgeSettingsStore } from "../src/git/forge/forgeAuth.ts";

test("unreadable saved credentials never select an environment or CLI account", async () => {
  let probes = 0;
  let writes = 0;
  const auth = createForgeAuth({
    settings: createMemoryForgeSettingsStore({ hosts: { "gitea:forge.example": { allowEnvToken: true } } }),
    env: () => ({ GITEA_TOKEN: "fixture-environment-account" }),
    credentialStore: { load: async () => { throw new Error("private-storage-detail"); },
      save: async () => { writes++; }, delete: async () => { writes++; } },
    run: async () => { probes++; throw new Error("No CLI admission expected"); },
  });
  await assert.rejects(auth.resolve("gitea", "forge.example"), (error: unknown) =>
    error instanceof Error && error.message.includes("could not be read") && !error.message.includes("private-storage-detail"));
  assert.equal(probes, 0);
  assert.equal(writes, 0);
});

test("host off outranks unreadable secure storage without probing any account", async () => {
  let reads = 0;
  let probes = 0;
  const auth = createForgeAuth({
    settings: createMemoryForgeSettingsStore({ hosts: { "gitea:forge.example": { enabled: false, allowEnvToken: true } } }),
    env: () => ({ GITEA_TOKEN: "fixture-environment-account" }),
    credentialStore: { load: async () => { reads++; throw new Error("locked"); }, save: async () => {}, delete: async () => {} },
    run: async () => { probes++; throw new Error("No CLI admission expected"); },
  });
  assert.equal((await auth.resolve("gitea", "forge.example")).status.method, "off");
  assert.equal(reads, 0);
  assert.equal(probes, 0);
});

test("actual absence preserves explicitly enabled environment fallback", async () => {
  const auth = createForgeAuth({
    settings: createMemoryForgeSettingsStore({ hosts: { "gitea:forge.example": { allowEnvToken: true } } }),
    env: () => ({ GITEA_TOKEN: "fixture-environment-account" }),
    credentialStore: { load: async () => null, save: async () => {}, delete: async () => {} },
    run: async () => ({ exitCode: 1, stdout: "", stderr: "", notFound: true }),
  });
  const result = await auth.resolve("gitea", "forge.example");
  assert.equal(result.status.method, "env-token");
  assert.equal(result.token, "fixture-environment-account");
});

test("unreadable saved account identity cannot pair a token with environment identity", async () => {
  const auth = createForgeAuth({
    settings: createMemoryForgeSettingsStore({ hosts: { "bitbucket:forge.example": { allowEnvToken: true } } }),
    env: () => ({ BITBUCKET_TOKEN: "fixture-other-token", BITBUCKET_EMAIL: "other@example.test" }),
    credentialStore: { load: async key => { if (key.includes(":email:")) throw new Error("private-email-read"); return "fixture-saved-token"; },
      save: async () => {}, delete: async () => {} },
  });
  await assert.rejects(auth.resolve("bitbucket", "forge.example"), /could not be read/u);
});

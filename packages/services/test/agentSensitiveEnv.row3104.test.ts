// Run with: pnpm exec tsx --test packages/services/test/agentSensitiveEnv.row3104.test.ts
// Row 3104: a custom agent's sensitive environment values live in the credential store, never in external-agents.json; the file and the
// Settings list carry only names; rename moves them, disabling keeps them, removing deletes them.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";
import { sensitiveEnvKey } from "../src/external-agents/agentSensitiveEnv.js";

const FAKE_SIGN_IN = fileURLToPath(new URL("./fixtures/fake-signin-agent.mjs", import.meta.url));

async function setup(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-sensitive-env-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const store = new Map<string, string>();
  const service = createExternalAgentService({
    env: { HOME: home, PATH: process.env.PATH ?? "" },
    credentials: { load: async (key) => store.get(key) ?? null, loadStored: async (key) => store.get(key) ?? null, save: async (key, value) => { store.set(key, value); }, delete: async (key) => { store.delete(key); } },
  });
  return { home, store, service, file: join(home, ".orvlet", "cli", "external-agents.json") };
}
const entry = (over: Record<string, unknown> = {}) => ({ id: "mine", title: "Mine", command: process.execPath, args: [], envValues: { MODE: "fast" }, sensitiveEnv: ["API_TOKEN"], sensitiveEnvValues: { API_TOKEN: "s3cret-value" }, ...over });

test("the value goes to the credential store; the file and the list carry only names", async (t) => {
  const { store, service, file } = await setup(t);
  const listed = await service.saveCustomAgent({ entry: entry() });
  assert.equal(store.get(sensitiveEnvKey("mine", "API_TOKEN")), "s3cret-value");
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes("s3cret-value"), "the secret is not in external-agents.json");
  assert.match(text, /"sensitiveEnv":\s*\[\s*"API_TOKEN"/u);
  assert.match(text, /"MODE":\s*"fast"/u, "plain values stay in the file");
  const agent = listed.agents.find((candidate) => candidate.id === "mine");
  assert.deepEqual(agent?.sensitiveEnv, ["API_TOKEN"]);
  assert.ok(!JSON.stringify(listed).includes("s3cret-value"), "the list never carries the value");
});

test("editing without a new value keeps the stored value; clearing Sensitive deletes it; rename moves it; disable keeps it; remove deletes it", async (t) => {
  const { store, service } = await setup(t);
  await service.saveCustomAgent({ entry: entry() });
  await service.saveCustomAgent({ entry: entry({ sensitiveEnvValues: undefined, title: "Mine 2" }), previousId: "mine" });
  assert.equal(store.get(sensitiveEnvKey("mine", "API_TOKEN")), "s3cret-value", "a kept name without a value keeps its stored value");
  await service.saveCustomAgent({ entry: entry({ sensitiveEnvValues: undefined, id: "renamed" }), previousId: "mine" });
  assert.equal(store.get(sensitiveEnvKey("renamed", "API_TOKEN")), "s3cret-value", "a rename moves the value");
  assert.equal(store.has(sensitiveEnvKey("mine", "API_TOKEN")), false);
  await service.saveCustomAgent({ entry: entry({ id: "renamed", sensitiveEnvValues: undefined, disabled: true }), previousId: "renamed" });
  assert.equal(store.get(sensitiveEnvKey("renamed", "API_TOKEN")), "s3cret-value", "disabling keeps the value");
  await service.saveCustomAgent({ entry: entry({ id: "renamed", sensitiveEnv: [], sensitiveEnvValues: undefined }), previousId: "renamed" });
  assert.equal(store.has(sensitiveEnvKey("renamed", "API_TOKEN")), false, "turning Sensitive off deletes the stored value");
  await service.saveCustomAgent({ entry: entry({ id: "renamed", sensitiveEnvValues: { API_TOKEN: "again" } }), previousId: "renamed" });
  await service.removeCustomAgent({ id: "renamed" });
  assert.equal(store.size, 0, "removing the agent deletes its stored values");
});

test("without a credential store a sensitive value is refused, not written to the file", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-sensitive-env-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const service = createExternalAgentService({ env: { HOME: home, PATH: process.env.PATH ?? "" } });
  await assert.rejects(service.saveCustomAgent({ entry: entry() }), /no credential store/u);
});

test("an accent colour is saved with the entry and shown in the list; an invalid one is refused", async (t) => {
  const { service, file } = await setup(t);
  const listed = await service.saveCustomAgent({ entry: entry({ accent: "#7C3AED" }) });
  assert.equal(listed.agents.find((candidate) => candidate.id === "mine")?.accent, "#7C3AED");
  assert.match(await readFile(file, "utf8"), /"accent":\s*"#7C3AED"/u);
  await assert.rejects(service.saveCustomAgent({ entry: entry({ accent: "purple" }) }), /#rrggbb/u);
});

test("sign-in starts the agent with its own plain environment values", async (t) => {
  const { service } = await setup(t);
  await service.saveCustomAgent({
    entry: { id: "device", title: "Device agent", command: process.execPath, args: [FAKE_SIGN_IN], env: [], envValues: { FAKE_MODE: "device" } },
  });
  const started = await service.startAgentSignIn({ id: "device" });
  t.after(() => void service.closeAgentSignIn({ sessionId: started.sessionId }));
  service.authenticateAgent({ sessionId: started.sessionId, methodId: "login" });
  let seen: { codes: string[]; urls: string[] } | null = null;
  for (let attempt = 0; attempt < 40 && !seen; attempt += 1) {
    const state = await service.getAgentSignInState({ sessionId: started.sessionId });
    if (state.codes.length > 0) seen = { codes: state.codes, urls: state.urls };
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(seen?.codes, ["ABCD-EFGH"], "the entry's FAKE_MODE reached the sign-in process");
  assert.deepEqual(seen?.urls, ["https://example.test/device"]);
});

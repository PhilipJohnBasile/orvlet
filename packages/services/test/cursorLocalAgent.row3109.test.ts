// Run with: pnpm exec tsx --test packages/services/test/cursorLocalAgent.row3109.test.ts
// Row 3109 (specs/cursor-local-agent-row3109.md): Cursor API key credential-store isolation,
// renderer RPC blocking, clean sign-out without touching Cursor's own auth store, spawn carrier
// env, and read-only on-disk MCP/plugin config inspection.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CURSOR_AGENT_ID, CURSOR_API_KEY_CREDENTIAL_KEY } from "@orvlet/shared/cursor-local";
import { agentSecretEnvKey } from "@orvlet/shared/runtime-env";
import type { ICredentialService } from "../src/credential/credential.js";
import { createRendererCredentialService } from "../src/credential/credentialService.js";
import { agentSecretSpawnEnv } from "../src/external-agents/agentSensitiveEnv.js";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";

function createMemoryCredentials(): ICredentialService & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async load(key) {
      return map.get(key) ?? null;
    },
    async loadStored(key) {
      return map.get(key) ?? null;
    },
    async save(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function createCursorFixtureHome(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cursor-svc-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const workspace = join(home, "workspace");
  await mkdir(bin, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(home, ".cursor"), { recursive: true });
  await mkdir(join(workspace, ".cursor"), { recursive: true });

  const cursorBin = join(bin, "cursor-agent");
  await writeFile(cursorBin, "#!/bin/sh\necho \"signed-out-ok\"\nexit 0\n");
  await chmod(cursorBin, 0o755);

  return { home, bin, workspace, env: { HOME: home, PATH: bin } };
}

test("createRendererCredentialService blocks general renderer RPC access to cursor-agent:api-key", async () => {
  const backing = createMemoryCredentials();
  await backing.save(CURSOR_API_KEY_CREDENTIAL_KEY, "cur_secret_value");
  const rendererCreds = createRendererCredentialService(backing);

  await assert.rejects(rendererCreds.load(CURSOR_API_KEY_CREDENTIAL_KEY), /Cursor API keys are private/u);
  await assert.rejects(rendererCreds.save(CURSOR_API_KEY_CREDENTIAL_KEY, "new"), /Cursor API keys are private/u);
  await assert.rejects(rendererCreds.delete(CURSOR_API_KEY_CREDENTIAL_KEY), /Cursor API keys are private/u);
});

test("saveCursorApiKey and clearCursorApiKey store/forget key cleanly without touching Cursor's own auth file", async (t) => {
  const { home, env } = await createCursorFixtureHome(t);
  const fakeCursorAuthFile = join(home, ".cursor", "auth.json");
  await writeFile(fakeCursorAuthFile, JSON.stringify({ cursorOwnToken: "do-not-touch" }));

  const credentials = createMemoryCredentials();
  const service = createExternalAgentService({ env, credentials });

  const initial = await service.listAgents();
  const initialCursor = initial.agents.find((a) => a.id === CURSOR_AGENT_ID);
  assert.equal(initialCursor?.installed, true);
  assert.equal(initialCursor?.protocol, "cursor-local");
  assert.deepEqual(initialCursor?.cursorAuth, { hasStoredApiKey: false, authMode: "cursor-cli" });

  const KEY = "cur_user_supplied_key_3109";
  const afterSave = await service.saveCursorApiKey({ apiKey: `  ${KEY}  ` });
  assert.equal(JSON.stringify(afterSave).includes(KEY), false, "list response must never expose the raw API key");
  assert.deepEqual(afterSave.agents.find((a) => a.id === CURSOR_AGENT_ID)?.cursorAuth, {
    hasStoredApiKey: true,
    authMode: "stored-api-key",
  });
  assert.equal(credentials.map.get(CURSOR_API_KEY_CREDENTIAL_KEY), KEY);

  // Spawn env carries the key under the hashed carrier for cursor only.
  const spawnEnv = await agentSecretSpawnEnv(credentials, env);
  assert.equal(spawnEnv[agentSecretEnvKey(CURSOR_AGENT_ID, "CURSOR_API_KEY")], KEY);

  // Clear forgets Orvlet's stored key and leaves Cursor's own auth store untouched.
  const afterClear = await service.clearCursorApiKey();
  assert.deepEqual(afterClear.agents.find((a) => a.id === CURSOR_AGENT_ID)?.cursorAuth, {
    hasStoredApiKey: false,
    authMode: "cursor-cli",
  });
  assert.equal(credentials.map.has(CURSOR_API_KEY_CREDENTIAL_KEY), false);
  assert.equal(await readFile(fakeCursorAuthFile, "utf8"), JSON.stringify({ cursorOwnToken: "do-not-touch" }));
  assert.deepEqual(await agentSecretSpawnEnv(credentials, env), {});
});

test("saveCursorApiKey fails closed when Host has no OS-backed credential store", async (t) => {
  const { env } = await createCursorFixtureHome(t);
  const service = createExternalAgentService({ env });
  await assert.rejects(
    service.saveCursorApiKey({ apiKey: "cur_test" }),
    /no OS-backed credential store/u,
  );
  await assert.rejects(
    service.saveCursorApiKey({ apiKey: "   " }),
    /Enter a Cursor API key/u,
  );
});

test("signOutAgent for cursor runs confirmed CLI logout and also forgets Orvlet's stored Cursor API key", async (t) => {
  const { env } = await createCursorFixtureHome(t);
  const credentials = createMemoryCredentials();
  const service = createExternalAgentService({ env, credentials });

  await service.saveCursorApiKey({ apiKey: "cur_to_forget" });
  const listed = await service.listAgents();
  const cursor = listed.agents.find((a) => a.id === CURSOR_AGENT_ID);
  assert.ok(cursor?.signOutCommand);

  const outcome = await service.signOutAgent({
    id: CURSOR_AGENT_ID,
    confirmedCommand: cursor.signOutCommand,
  });
  assert.equal(outcome.ok, true);
  assert.equal(credentials.map.has(CURSOR_API_KEY_CREDENTIAL_KEY), false);
});

test("inspectCursorConfig returns user + project MCP servers without leaking secret values", async (t) => {
  const { home, workspace, env } = await createCursorFixtureHome(t);
  const SECRET = "sk-inspect-secret-3109";
  await writeFile(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "github-mcp", env: { GITHUB_TOKEN: SECRET } },
      },
    }),
  );
  await writeFile(
    join(workspace, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        local: { url: `http://127.0.0.1:9000/mcp?key=${SECRET}` },
      },
    }),
  );

  const service = createExternalAgentService({ env });
  const summary = await service.inspectCursorConfig({ workspacePath: workspace });
  assert.equal(summary.mcpServers.length, 2);
  assert.equal(JSON.stringify(summary).includes(SECRET), false);
});

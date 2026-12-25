// Row 849: real Settings and Host credentials with synthetic loopback account identities.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";
import { activePane, submit } from "./wave20-agent-feedback-helpers.mjs";
import { assistantTextInLatestTurn, waitForIdle } from "./wave20-agent-feedback-observation.mjs";

export { activePane, submit, waitFor, waitForIdle, assistantTextInLatestTurn };
export const PROVIDER_ID = "row849-loopback-accounts";
export const PROVIDER_NAME = "Row 849 loopback accounts";
export const MODEL_ID = "row849-scripted-model";
export const STALE_MESSAGE = "Provider settings changed after this model request was prepared.";
const exec = promisify(execFile);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const BUILD_SOURCE_PATHS = `
specs/provider-account-switcher.md specs/provider-credentials.md
packages/provider/src/config/provider-config.ts packages/provider/src/config/provider-data-schema.ts
packages/provider-node/src/personal-provider-config-repository.ts packages/provider-node/src/provider-accounts.ts
packages/provider-node/src/provider-credentials.ts packages/provider-node/src/provider-credential-base.ts
packages/provider-node/src/provider-config-file-codec.ts packages/provider-node/src/provider-registry-runtime.ts
packages/services/src/model-provider/providerRequestAuth.ts packages/services/src/model-provider/providerRuntime.ts
packages/services/src/model-provider/providerConfigRuntime.ts packages/services/src/model-provider/providerFacadeServices.ts
packages/services/src/credential/credentialService.ts packages/services/src/credential/providers/credentialCipherProvider.ts
packages/services/src/node.ts packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts
packages/desktop/src/host/index.ts packages/desktop/src/host/credentialMainBridge.ts
packages/desktop/src/main/index.ts packages/desktop/src/main/desktopRuntimeEnv.ts packages/desktop/src/main/desktopCredentialEncryption.ts
packages/ui/src/SettingsPage.tsx packages/ui/src/hooks/useModelProviders.ts packages/ui/src/settings/ModelProviderSection.tsx
packages/ui/src/settings/model-provider-section/InlineEditableProviderCard.tsx
packages/ui/src/settings/model-provider-section/ProviderAccountsSection.tsx
packages/ui/src/settings/model-provider-section/ProviderAdvancedSection.tsx
packages/ui/src/settings/model-provider-section/ApiKeyInput.tsx
apps/orvlet-cli/packages/adapters/src/model/runner.ts
apps/orvlet-cli/packages/adapters/src/model/runner-runtime-headers.ts
apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/provider-runtime-headers.ts
`.trim().split(/\s+/u);
const FIXTURE_PATHS = [
  "tests/fixtures/wave20-provider-accounts-acceptance.mjs",
  "tests/fixtures/wave20-provider-accounts-helpers.mjs",
  "tests/fixtures/wave20-editor-library-helpers.mjs",
  "tests/fixtures/wave20-agent-feedback-helpers.mjs",
  "tests/fixtures/wave20-agent-feedback-observation.mjs",
  "apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts",
];

async function treeHashes(directory) {
  const files = {};
  async function visit(current) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(current, entry.name);
      assert.equal(entry.isSymbolicLink(), false, "Candidate artifact symlinks require an explicit provenance review");
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files[relative(directory, path).split(sep).join("/")] = sha256(await readFile(path));
    }
  }
  await visit(directory);
  return { fileCount: Object.keys(files).length,
    sha256: sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))), files };
}

export async function captureIdentity({ sourceRoot, desktopPath }) {
  const metadata = JSON.parse(await readFile(join(desktopPath, "out/metadata/build-meta.json"), "utf8"));
  assert.match(metadata.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u);
  assert.equal(metadata.appVersion, JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8")).version);
  const git = async (args) => (await exec("git", args, { cwd: sourceRoot })).stdout.trim();
  const buildCommit = await git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  const checkoutHead = await git(["rev-parse", "HEAD"]);
  await exec("git", ["merge-base", "--is-ancestor", buildCommit, checkoutHead], { cwd: sourceRoot });
  const sourceHashes = {};
  for (const path of BUILD_SOURCE_PATHS) {
    const source = await readFile(join(sourceRoot, path));
    const { stdout: built } = await exec("git", ["show", `${buildCommit}:${path}`], {
      cwd: sourceRoot, encoding: "buffer", maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(sha256(source), sha256(built), `Candidate source differs: ${path}`);
    sourceHashes[path] = sha256(source);
  }
  const fixtureHashes = {};
  for (const path of FIXTURE_PATHS) fixtureHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  const artifacts = {};
  for (const path of ["out", "resources/orvlet-engine", "bundled-agents"]) artifacts[path] = await treeHashes(join(desktopPath, path));
  const require = createRequire(join(sourceRoot, "packages/desktop/package.json"));
  const electronBinary = require("electron");
  artifacts.electronBinary = { path: electronBinary, sha256: sha256(await readFile(electronBinary)) };
  return { buildCommit, checkoutHead, appVersion: metadata.appVersion, buildTime: metadata.buildTime,
    sourceHashes, fixtureHashes, artifacts };
}

export function createIdentities() {
  const nonce = randomUUID().replaceAll("-", "");
  return Object.fromEntries(["A", "B"].map((name) => [name, {
    key: `synthetic-row849-${name}-${nonce}`,
    headers: { "OpenAI-Organization": `org-row849-${name}-${nonce}`,
      "OpenAI-Project": `project-row849-${name}-${nonce}`, [`X-Row849-${name}`]: `only-${name}-${nonce}` },
  }]));
}

export function classifyIdentity(headers, identities) {
  const account = Object.keys(identities).find((name) => headers.authorization === `Bearer ${identities[name].key}`);
  if (!account) return { account: "unknown", credentialsMatched: false, exclusiveHeaders: false };
  const current = identities[account];
  const other = account === "A" ? "B" : "A";
  return { account,
    credentialsMatched: Object.entries(current.headers).every(([name, value]) => headers[name.toLowerCase()] === value),
    exclusiveHeaders: headers[`x-row849-${other.toLowerCase()}`] === undefined };
}

/** A separate real HTTP peer observes auth; no Model, Host, IPC or renderer service is replaced. */
export async function startIdentityObserver(identities, { rateLimitFor } = {}) {
  const requests = [];
  const failures = [];
  let held;
  let holdMarker;
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model" }] })); return;
      }
      assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/chat/completions");
      const chunks = []; let bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; assert.ok(bytes <= 2 * 1024 * 1024); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const marker = [...JSON.stringify(body.messages ?? []).matchAll(/ROW849_[A-Z0-9_]+/gu)].at(-1)?.[0] ?? null;
      const identity = classifyIdentity(request.headers, identities);
      const entry = { sequence: requests.length + 1, marker, stream: body.stream === true,
        ...identity, toolDefinitionCount: body.tools?.length ?? 0, status: null, held: false };
      requests.push(entry);
      assert.ok(identity.credentialsMatched && identity.exclusiveHeaders, "Loopback request used an unknown or mixed identity");
      assert.equal(entry.toolDefinitionCount, 0, "The context-only scripted model offers no tools");
      if (body.stream && marker === holdMarker) {
        assert.equal(held, undefined, "A stale prepared request must never reach a second network attempt");
        entry.held = true; held = { response, entry }; return;
      }
      entry.status = 200;
      const text = body.stream ? `ROW849_RESPONSE_${identity.account}_${marker ?? "SIDE"}` : "Provider accounts acceptance";
      const base = { id: `row849-${entry.sequence}`, created: 1, model: MODEL_ID };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })); return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", ...rateLimitFor?.(identity.account) });
      const send = (choices, usage) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
      response.end("data: [DONE]\n\n");
    })().catch((error) => {
      failures.push({ name: error.name, code: error.code ?? "OBSERVER_FAILURE" });
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Local identity fixture rejected the request." } }));
    });
  });
  server.requestTimeout = 30_000;
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { port: server.address().port, requests, failures,
    holdNext(marker) { assert.equal(holdMarker, undefined); holdMarker = marker; },
    releaseHeldWith503() {
      assert.ok(held && !held.response.destroyed, "The actual prepared request is still waiting at the peer");
      held.entry.status = 503;
      held.response.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      held.response.end(JSON.stringify({ error: { type: "server_error", message: "Bounded account-switch retry probe." } }));
      // Keep the held record and marker so any second network attempt fails explicitly.
    },
    async close() { server.closeAllConnections(); await new Promise((done) => server.close(done)); },
  };
}

export async function prepareHome(port) {
  const fixture = await createAcpHome(port);
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  const providerPath = join(fixture.home, ".orvlet/v2/provider_config.json");
  await writeFile(providerPath, JSON.stringify({ schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [{ providerId: PROVIDER_ID, templateId: "local-openai-compatible",
      providerName: PROVIDER_NAME, enabled: true, config: { group: "standard-personal", access: { type: "api-key" },
        api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [MODEL_ID] } }] },
    modelConfigRules: { providerModelRules: [{ providerId: PROVIDER_ID, modelId: MODEL_ID,
      config: { properties: { toolCalling: "off", contextWindow: 32768 } } }], manualProviderModelRules: [] },
    defaultModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
  } }), { mode: 0o600 });
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false,
    settingsSyncFirstRunPromptHandled: true, companionPetEnabled: false,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }), { mode: 0o600 });
  return { ...fixture, providerPath };
}

export async function launchDesktop({ fixture, sourceRoot, desktopPath, report }) {
  const app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name: "Wave 20 provider accounts acceptance" });
  const child = app.process();
  const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { process.kill(child.pid, "SIGKILL"); } catch { /* exited */ } } };
  const page = await waitFor(async () => (await Promise.all(app.windows().map(async (candidate) =>
    (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) ? candidate : false))).find(Boolean), "real Electron composer", 60_000);
  page.setDefaultTimeout(30_000); report.appLaunches++;
  page.on("pageerror", () => report.pageErrors++);
  return { page, kill, async quit() {
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "clean Electron exit", 35_000);
    assert.equal(child.exitCode, 0); await app.close().catch(() => {}); kill();
  } };
}


/** Opens a Settings section: its nav item when listed, else through the "All settings" A-Z index (redesigned Settings). */
export async function gotoSettingsSection(page, sectionId) {
  const nav = page.getByTestId(`settings-section-nav-${sectionId}`);
  const indexOpen = page.getByTestId("settings-index-open");
  if (!(await nav.count()) && !(await indexOpen.count())) {
    await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
    await nav.or(indexOpen).first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (await nav.count()) {
    await nav.scrollIntoViewIfNeeded().catch(() => undefined);
    await nav.click();
  } else {
    await indexOpen.click();
    const row = page.getByTestId(`settings-index-row-${sectionId}`);
    await row.waitFor({ timeout: 30_000 });
    await row.scrollIntoViewIfNeeded();
    await row.click();
  }
}

export async function openAccounts(page) {
  await gotoSettingsSection(page, "modelProvider");
  await page.locator('[data-testid^="model-provider-nav-item"]').filter({ hasText: PROVIDER_NAME }).first().click();
  await page.getByTestId("model-provider-api-key-input").waitFor();
}
export async function backToTask(page) {
  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("v4-composer-input").waitFor();
}
export const accountRow = (page, name) => page.getByTestId("model-provider-accounts").locator("li").filter({ hasText: name });
export const headerLines = (identity) => Object.entries(identity.headers).map(([name, value]) => `${name}: ${value}`).join("\n");

export async function readProfile(fixture, identities) {
  const bytes = await readFile(fixture.providerPath, "utf8");
  for (const identity of Object.values(identities)) for (const secret of [identity.key, ...Object.values(identity.headers)])
    assert.equal(bytes.includes(secret), false, "Provider metadata must not contain credential values");
  const parsed = JSON.parse(bytes);
  const provider = parsed.config.providerConfigRules.providerRules.find((rule) => rule.providerId === PROVIDER_ID);
  assert.ok(provider); const config = provider.config;
  return { sha256: sha256(bytes), activeCredentialRef: config.access?.credentialRef,
    accounts: config.access?.accounts ?? null, headerNames: config.api?.headerNames ?? [] };
}

/** Inspect only encrypted record keys in this fixture's store; never decrypt or retain values. */
export async function credentialRecordKeys(fixture, identities) {
  const bytes = await readFile(join(fixture.home, ".orvlet/v2/credentials.json"), "utf8");
  for (const identity of Object.values(identities)) for (const secret of [identity.key, ...Object.values(identity.headers)])
    assert.equal(bytes.includes(secret), false, "The Host credential file must not store plaintext values");
  return Object.keys(JSON.parse(bytes));
}

export async function readUsage(fixture, sessionId) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(fixture.home, ".orvlet/sessions.db"), { readOnly: true, timeout: 10_000 });
  try {
    return db.prepare(`SELECT id,provider_id,model_id,status,finish_reason,tool_call_count,retry_count,error_type,error_code,
      CASE WHEN instr(COALESCE(error_message,''),'Provider settings changed after this model request was prepared.')>0
        THEN 1 ELSE 0 END AS stale_binding_error
      FROM model_usage WHERE session_id=? AND query_source='main_turn' ORDER BY started_at,id`).all(sessionId);
  } finally { db.close(); }
}

export async function capture(page, output, name) {
  const path = join(output, `${name}.png`);
  await page.screenshot({ path, fullPage: true, mask: [page.locator(
    'input[type="password"], [data-testid="model-provider-headers-input"], [data-testid="model-provider-account-headers"]')],
  });
  await chmod(path, 0o600);
  return { file: `${name}.png`, sha256: sha256(await readFile(path)) };
}

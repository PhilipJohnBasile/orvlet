// Row 601 desktop acceptance: production UI/Host/Engine only, with disposable local data.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";
import { activePane, submit, verifyCandidateBuild } from "./wave20-agent-feedback-helpers.mjs";
import { assistantTextInLatestTurn, waitForIdle } from "./wave20-agent-feedback-observation.mjs";

export { activePane, assistantTextInLatestTurn, submit, waitFor, waitForIdle };
const run = promisify(execFile);
export const PROVIDER_ID = "row601-real-engine";
export const INITIAL_CONTEXT = 32768;
export const TRAINED_CONTEXT = 131072;
export const GROWTH_NOTICE = /The context window expanded automatically from ([\d,]+) to ([\d,]+) tokens\. Earlier conversation remains available\./u;
export const REFUSAL_NOTICE = /The context needs more room, but expansion was unavailable:/u;

export const BUILD_SOURCE_PATHS = [
  "packages/shared/src/orvlet-engine.ts",
  "apps/orvlet-cli/packages/contracts/src/model/model.ts",
  "apps/orvlet-cli/packages/adapters/src/model/model.ts",
  "apps/orvlet-cli/packages/adapters/src/model/runner.ts",
  "apps/orvlet-cli/packages/adapters/src/model/orvlet-context-admission.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/runtime-model.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/context-expansion.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/turn-loop.ts",
  "packages/services/src/model-provider/providerRequestAuth.ts",
  "packages/desktop/src/main/orvletEngine.ts",
  "packages/desktop/src/main/orvletEngineRequests.ts",
  "packages/desktop/src/host/orvletEngineMainBridge.ts",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineModelHost.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/MLXEngine.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineContextAdmissionAPI.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/LocalModelServer.swift",
  "packages/ui/src/v4/ConversationRowView.tsx",
];
const REVIEW_SOURCE_PATHS = [
  "specs/automatic-context-expansion-row601.md",
  "tests/fixtures/wave20-context-expansion-acceptance.mjs",
  "tests/fixtures/wave20-context-expansion-helpers.mjs",
  "tests/fixtures/wave20-agent-feedback-helpers.mjs",
  "tests/fixtures/wave20-agent-feedback-observation.mjs",
  "tests/fixtures/wave20-editor-library-helpers.mjs",
];

export async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyRow601Build({ sourceRoot, desktopPath, expectedEngineHash }) {
  assert.match(expectedEngineHash ?? "", /^[0-9a-f]{64}$/u,
    "Provide ORVLET_ROW601_ENGINE_SHA256 from the coordinated native candidate build");
  const identity = await verifyCandidateBuild({ sourceRoot, desktopPath,
    buildSourcePaths: BUILD_SOURCE_PATHS, reviewSourcePaths: REVIEW_SOURCE_PATHS });
  // The shared guard's git diff omits untracked paths; require every new implementation file
  // to be present in the actual built revision too.
  for (const path of BUILD_SOURCE_PATHS) {
    const { stdout } = await run("git", ["show", `${identity.buildCommit}:${path}`], {
      cwd: sourceRoot, encoding: "buffer", maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(createHash("sha256").update(stdout).digest("hex"), identity.sourceHashes[path],
      `The built revision must contain the exact current implementation: ${path}`);
  }
  assert.equal(identity.buildAssetHashes["resources/orvlet-engine/orvlet-engine"], expectedEngineHash,
    "The desktop embeds the coordinated row 601 native Engine candidate");
  return identity;
}

export async function prepareRow601Home(sourceModel, sourceRoot) {
  assert.equal(basename(sourceModel), "Llama-3.2-1B-Instruct-Q4_K_M.gguf",
    "Use the already-installed qualified Llama 3.2 1B GGUF");
  const canonicalSource = await realpath(sourceModel);
  const sourceInfo = await stat(canonicalSource);
  assert.ok(sourceInfo.isFile() && sourceInfo.size > 100_000_000, "The installed model is a completed local file");
  const sourceHash = await hashFile(canonicalSource);
  // No model listener is started. Replace the harness's disposable provider record immediately.
  const fixture = await createAcpHome(0);
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  fixture.env.ORVLET_BUILTIN_PROVIDER_CONFIG_FILE = join(sourceRoot, "config/provider/orvlet-builtin.json");
  const library = join(fixture.home, "installed-model");
  const clone = join(library, basename(sourceModel));
  await mkdir(library, { recursive: true });
  await run("/bin/cp", ["-cL", canonicalSource, clone]);
  assert.equal(await hashFile(clone), sourceHash, "The disposable APFS clone matches the installed model");
  const modelId = `library/row601/${basename(sourceModel)}`;
  const providerPath = join(fixture.home, ".orvlet/v2/provider_config.json");
  // The public model setting is Settings → model → Tool calling → Off.
  // This acceptance exercises context capacity with real text inference, without agent tools.
  const modelProfile = { providerId: PROVIDER_ID, modelId, config: { properties: { toolCalling: "off" } } };
  await writeFile(providerPath, JSON.stringify({ schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [{ providerId: PROVIDER_ID,
      templateId: "orvlet-engine", providerName: "Row 601 real local Engine", enabled: true,
      config: { group: "standard-personal", access: { type: "api-key" },
        api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1", promptCacheKey: "prompt_cache_key" },
        personalModelIds: [modelId] } }] },
    modelConfigRules: { providerModelRules: [modelProfile], manualProviderModelRules: [] },
    defaultModelSelection: { providerId: PROVIDER_ID, modelId },
  } }));
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false,
    companionPetEnabled: false, settingsSyncFirstRunPromptHandled: true,
    orvletModelsDirectory: join(fixture.home, "managed-models"),
    orvletModelLibraryFolders: [{ id: "row601", path: library }],
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }));
  await writeFile(join(fixture.workspace, "README.md"), "Disposable row 601 acceptance workspace. No file changes are requested.\n");
  return { ...fixture, modelId, providerPath, providerHash: await hashFile(providerPath),
    providerConfiguration: JSON.parse(await readFile(providerPath, "utf8")), modelProfile,
    modelProfileHash: createHash("sha256").update(JSON.stringify(modelProfile)).digest("hex"),
    sourceModel: canonicalSource, modelClone: clone, modelHash: sourceHash, modelBytes: sourceInfo.size };
}

export async function launchRow601({ fixture, sourceRoot, desktopPath, onPageError }) {
  const app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name: "Wave 20 context expansion acceptance" });
  const page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "real desktop task composer", 60_000);
  page.setDefaultTimeout(30_000);
  page.on("pageerror", onPageError);
  const child = app.process();
  return { app, page, pid: child.pid,
    async quit() {
      void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, "clean Electron shutdown", 30_000);
      assert.equal(child.exitCode, 0, "The candidate app exits cleanly");
      await app.close().catch(() => {});
    },
    kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch { try { process.kill(child.pid, "SIGKILL"); } catch { /* Already exited. */ } }
    },
  };
}

export async function waitForRealTurn(page, pane, label, timeoutMs = 240_000) {
  await waitFor(async () => (await assistantTextInLatestTurn(pane)).trim().length > 0,
    `${label} actual assistant output`, timeoutMs);
  await waitForIdle(page, label, timeoutMs);
}

// Stored input_tokens already includes cached input; follow the production usage convention.
export function inputTokens(usage) {
  return Number(usage.input_tokens) > 0 ? Number(usage.input_tokens)
    : Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0);
}

async function openLocalModels(page) {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  await page.getByTestId("orvlet-engine-card").waitFor();
}

export async function backToTask(page) {
  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("v4-composer-input").waitFor();
}

export async function loadThroughUI(page, modelId, context = "Longest that fits") {
  await openLocalModels(page);
  const start = page.getByTestId("orvlet-engine-start");
  if (await start.isVisible().catch(() => false)) {
    await start.click();
    await page.getByTestId("orvlet-engine-stop").waitFor({ timeout: 60_000 });
  }
  const unload = page.getByTestId("orvlet-engine-unload");
  if (await unload.isVisible().catch(() => false)) {
    await unload.click();
    await unload.waitFor({ state: "hidden", timeout: 30_000 });
  }
  await page.getByTestId("orvlet-engine-list-models").click();
  const row = page.getByTestId("orvlet-engine-model").filter({ hasText: modelId });
  await row.waitFor();
  assert.match(await row.innerText(), /128K trained context/u, "The installed model advertises its original trained limit");
  const contextChoice = page.getByTestId("orvlet-engine-load-options").getByRole("combobox", { name: "Context", exact: true });
  await contextChoice.click();
  await page.getByRole("option", { name: context, exact: true }).click();
  await row.getByTestId("orvlet-engine-load").click();
  await page.getByTestId("orvlet-engine-unload").waitFor({ timeout: 120_000 });
  const status = await page.getByTestId("orvlet-engine-status").innerText();
  assert.match(status, /32K context/u, "The initial serving window is 32768 tokens");
  await backToTask(page);
  return { contextChoice: context, status };
}

export async function monitorContext(page, expected, automatic) {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await page.getByTestId("model-library-tab-engine").click();
  const text = await waitFor(async () => {
    const value = await page.getByTestId("engine-monitor-state").innerText().catch(() => "");
    return value.includes(`${expected / 1024}K context`) ? value : false;
  }, "real Engine serving context", 30_000);
  assert.equal(text.includes("longest context that fits"), automatic, "The native load retains its Automatic or explicit setting");
  await backToTask(page);
  return text;
}

export async function capture(page, output, name) {
  const path = join(output, `${name}.png`);
  await page.screenshot({ path, fullPage: false });
  await chmod(path, 0o600);
  return name + ".png";
}

async function databases(directory, depth = 0) {
  const found = [];
  if (depth > 6) return found;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await databases(path, depth + 1));
    else if (entry.isFile() && /\.(?:db|sqlite)$/u.test(entry.name)) found.push(path);
  }
  return found;
}

/** Read-only counts/identifiers from the disposable profile; encrypted contents remain sealed. */
export async function readSessionEvidence(fixture, sessionId) {
  const { DatabaseSync } = await import("node:sqlite");
  for (const path of await databases(join(fixture.home, ".orvlet"))) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 10_000 });
    try {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get()) continue;
      if (!db.prepare("SELECT id FROM session WHERE id = ?").get(sessionId)) continue;
      return {
        database: path.slice(resolve(fixture.home).length + 1), sessionId,
        messageIds: db.prepare("SELECT id FROM message WHERE session_id = ? ORDER BY time_created, id").all(sessionId).map((row) => row.id),
        usage: db.prepare(`SELECT id, provider_id, model_id, query_source, status, input_tokens,
          output_tokens, cache_read_input_tokens, cache_creation_input_tokens, context_exceeded, cancelled_by_user,
          finish_reason, tool_call_count, retry_count, error_type, error_code
          FROM model_usage WHERE session_id = ? ORDER BY started_at, id`).all(sessionId),
      };
    } finally { db.close(); }
  }
  return undefined;
}

async function boundedJsonLines(path) {
  const info = await stat(path);
  assert.ok(info.size <= 16 * 1024 * 1024, "Diagnostic file exceeds the fixture's bounded read limit");
  return (await readFile(path, "utf8")).split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
}

/** Only counts and flags leave private model-I/O logs; no prompts, outputs, headers or keys. */
export async function readToolModeEvidence(fixture, sessionId) {
  assert.match(sessionId, /^sess_[a-zA-Z0-9_-]+$/u);
  const rows = await boundedJsonLines(join(fixture.home, ".orvlet/cli/debug", `model-io-${sessionId}.jsonl`));
  return rows.filter((row) => row.model?.providerId === PROVIDER_ID && row.model?.modelId === fixture.modelId
    && row.querySource === "main_turn").map((row) => {
    const request = row.request ?? {};
    const body = request.body ?? {};
    const messages = [...(request.messages ?? []), ...(request.sdkMessages ?? []), ...(body.messages ?? [])];
    return { requestId: row.requestId, querySource: row.querySource,
      offeredToolCount: Array.isArray(request.toolNames) ? request.toolNames.length : 0,
      nativeToolDefinitionCount: Array.isArray(body.tools) ? body.tools.length : 0,
      textToolProtocolPresent: messages.some((message) => JSON.stringify(message).includes(
        "You can use the tools below. To call a tool, write a block in exactly this form:")),
      responseToolCallCount: Array.isArray(row.response?.toolCalls) ? row.response.toolCalls.length : 0,
      responseTextCharacters: typeof row.response?.text === "string" ? row.response.text.length : 0,
      finishReason: row.response?.finishReason ?? null };
  });
}

export function assertTextOnlyRequests(observations) {
  assert.ok(observations.length > 0, "Actual private model-I/O observations must exist");
  for (const observation of observations) {
    assert.equal(observation.offeredToolCount, 0, "Tool calling Off offered no agent tools");
    assert.equal(observation.nativeToolDefinitionCount, 0, "Tool calling Off sent no native tool definitions");
    assert.equal(observation.textToolProtocolPresent, false, "The text tool shim was not used");
    assert.equal(observation.responseToolCallCount, 0, "The model returned no executable tool calls");
  }
}

/** Bounded failure metadata only; freeform errors and model/HTTP bodies remain in the retained profile. */
export async function readFailureObservations(fixture, sessionId) {
  const observations = {};
  if (sessionId) {
    observations.session = await readSessionEvidence(fixture, sessionId).catch(() => undefined);
    observations.modelRequests = await readToolModeEvidence(fixture, sessionId).catch(() => undefined);
  }
  const engine = await boundedJsonLines(join(fixture.home, ".orvlet/engine/logs/engine.log")).catch(() => []);
  observations.engineRequests = engine.filter((row) => row.event === "request"
    && ["/orvlet/context/admit", "/v1/chat/completions"].includes(row.fields?.route)).slice(-32)
    .map(({ time, fields }) => ({ time, route: fields.route, status: fields.status,
      outcome: fields.outcome, errorCode: fields.errorCode ?? null, durationMs: fields.durationMs }));
  const directory = join(fixture.home, ".orvlet/cli/log");
  const names = (await readdir(directory).catch(() => [])).filter((name) => /^orvlet-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)).sort().slice(-2);
  const failures = [];
  for (const name of names) {
    for (const row of await boundedJsonLines(join(directory, name)).catch(() => [])) {
      if (row.event !== "model.network.failed" || (sessionId && row.sessionId !== sessionId)) continue;
      const context = row.context ?? {};
      failures.push({ timestamp: row.timestamp, event: row.event, attempt: context.attempt,
        reason: context.reason, statusCode: context.statusCode, retryable: context.retryable });
    }
  }
  observations.modelFailures = failures.slice(-32);
  return observations;
}

export function retainedMessages(before, after) {
  assert.ok(before.messageIds.length >= 2, "The earlier completed turn has persisted messages");
  const ids = new Set(after.messageIds);
  assert.ok(before.messageIds.every((id) => ids.has(id)), "Every earlier persisted message remains in the same task");
}

export async function revealHistory(pane) {
  const closed = pane.locator('button[data-history-open="false"]');
  for (let count = 0; count < 12 && await closed.count(); count++) await closed.first().click();
}

// Real-app acceptance for the Orvlet Engine's role alternation (specs/orvlet-engine.md, "Role
// alternation"): the source desktop app on a disposable home, with the bundled native Orvlet Engine
// and an MLX model whose chat template requires alternating roles (Gemma 3) as the task's default
// model. Two composer turns must each be answered (with ALTERNATION_TOOL_TURN=1, a third asks the model
// to read a workspace file through its tools, so tool results travel back in the conversation); the engine log must record every chat request as
// 200 (no chat_template_rejected, no 502), and the task must never show "Reconnecting".
//
// Safety: --use-mock-keychain, its own profile and home; the model is an APFS clone of a folder
// already on this Mac (never downloaded); Electron and the engine it starts are quit at the end.
// Run (fresh TMPDIR under /private/tmp; desktop, CLI and engine builds must exist):
//   TMPDIR=/private/tmp/<fresh> ORVLET_FIXTURE_OUTPUT=<dir> \
//     ALTERNATION_MODEL_DIR=~/.orvlet/models/mlx-community--gemma-3-1b-it-4bit \
//     node --import tsx tests/fixtures/engine-role-alternation-real-app.mjs
// ALTERNATION_PACKAGED_EXECUTABLE=<Orvlet.app>/Contents/MacOS/Orvlet runs a packaged app instead of the
// source build (its bundled engine then answers).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
const modelDir = (process.env.ALTERNATION_MODEL_DIR ?? "").replace(/^~(?=\/)/u, homedir());
assert.ok(modelDir, "ALTERNATION_MODEL_DIR is required");
const MODEL = process.env.ALTERNATION_MODEL_ID ?? "mlx-community/gemma-3-1b-it-4bit";
const packagedExecutable = process.env.ALTERNATION_PACKAGED_EXECUTABLE || undefined;
// What Local models → Add as provider stores for this model: `discoveredModelFromEngine` takes tool
// calling from the engine catalog's capabilities, which have no `tools` for Gemma 3's template
// (specs/orvlet-engine.md, `supports_tools`; tests/orvlet-engine-provider.test.ts). The agent then
// uses Text tool calling. ALTERNATION_SUPPORTS_TOOLS=1 stores true instead.
const TOOLS = process.env.ALTERNATION_SUPPORTS_TOOLS === "1";
await mkdir(output, { recursive: true });

const report = { output, model: MODEL, phase: "prepared", turns: [], engineRequests: [], reconnectingSeen: false, passed: false };
let app;
let page;
let fixture;

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

async function findFiles(dir, name, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await findFiles(path, name, found);
    else if (entry.name === name) found.push(path);
  }
  return found;
}

async function engineChatRequests() {
  const requests = [];
  for (const file of await findFiles(fixture.home, "engine.log")) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const fields = entry.fields ?? {};
        if (entry.event === "request" && String(fields.path ?? fields.route ?? "").includes("/chat/completions")) {
          requests.push({ status: fields.status, errorCode: fields.errorCode, durationMs: fields.durationMs ?? fields.duration_ms });
        }
      } catch {}
    }
  }
  return requests;
}

async function turn(question) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(question);
  await page.getByTestId("v4-composer-send").click();
  const replyText = async () => {
    const body = await page.locator("body").innerText();
    if (/Reconnecting/u.test(body)) report.reconnectingSeen = true;
    const at = body.lastIndexOf(question);
    return at < 0 ? "" : body.slice(at + question.length).trim();
  };
  let previous = "";
  let stableSince = Date.now();
  await waitFor(async () => {
    const current = await replyText();
    const working = await page.getByText(/^Working for/u).first().isVisible().catch(() => false);
    if (current !== previous) { previous = current; stableSince = Date.now(); return false; }
    return current.length > 0 && !working && Date.now() - stableSince > 5_000;
  }, `a settled reply to "${question}"`, 300_000);
  report.turns.push({ question, reply: previous.slice(0, 2_000) });
}

try {
  await access(packagedExecutable
    ? join(packagedExecutable, "../../Resources/orvlet-engine/orvlet-engine")
    : join(desktopAppPath, "resources", "orvlet-engine", "orvlet-engine"));
  await access(join(modelDir, "config.json"));
  fixture = await createAcpHome(1);
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false,
    companionPetEnabled: false, voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }));
  // The model, as a Hugging Face cache entry in the disposable home (APFS clone; the source is only read).
  const entry = join(fixture.home, ".cache/huggingface/hub", `models--${MODEL.replaceAll("/", "--")}`);
  await mkdir(join(entry, "refs"), { recursive: true });
  await mkdir(join(entry, "snapshots"), { recursive: true });
  await run("cp", ["-cR", modelDir, join(entry, "snapshots", "acceptance")]);
  await writeFile(join(entry, "refs", "main"), "acceptance");
  const provider = { providerId: "engine", templateId: "orvlet-engine", providerName: "Orvlet Engine", enabled: true, config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" }, personalModelIds: [MODEL] } };
  const rules = { providerModelRules: [{ providerId: "engine", modelId: MODEL, config: { properties: { contextWindow: 32768, supportsToolCall: TOOLS } } }], manualProviderModelRules: [] };
  await writeFile(join(fixture.home, ".orvlet/v2/provider_config.json"), JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [provider] }, modelConfigRules: rules, defaultModelSelection: { providerId: "engine", modelId: MODEL } } }));
  report.source = packagedExecutable
    ? { packagedExecutable }
    : { buildMeta: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")) };

  await phase("launch");
  ({ app, page } = await launchDesktop(fixture, "Orvlet role alternation acceptance",
    packagedExecutable ? {
      packagedExecutable: { path: packagedExecutable, sha256: createHash("sha256").update(await readFile(packagedExecutable)).digest("hex") },
      onApp: (launched) => { app = launched; },
    } : {}));
  await phase("turn-1");
  await turn("Reply with one short friendly greeting. Do not use any tools.");
  await page.screenshot({ path: join(output, "turn-1.png") });
  await phase("turn-2");
  await turn("Now name one color in a single word. Do not use any tools.");
  await page.screenshot({ path: join(output, "turn-2.png") });
  if (process.env.ALTERNATION_TOOL_TURN === "1") {
    await writeFile(join(fixture.workspace, "notes.txt"), "The code word is PERIWINKLE.\n");
    await phase("turn-3-tool");
    await turn(`Use the Read tool to read ${join(fixture.workspace, "notes.txt")} and tell me the code word.`);
    await page.screenshot({ path: join(output, "turn-3.png") });
    report.toolTurnNamedCodeWord = /PERIWINKLE/iu.test(report.turns.at(-1).reply);
  }

  report.engineRequests = await engineChatRequests();
  assert.ok(report.engineRequests.length >= 2, `the engine log records the chat requests: ${JSON.stringify(report.engineRequests)}`);
  assert.deepEqual(report.engineRequests.filter((request) => request.status !== 200), [], "every chat request answered 200");
  assert.equal(report.reconnectingSeen, false, "the task never showed Reconnecting");
  for (const { reply } of report.turns) assert.ok(reply.length > 0, "each turn has a reply");
  report.passed = true;
  await phase("passed");
} catch (error) {
  report.error = String(error?.stack ?? error);
  report.engineRequests = fixture ? await engineChatRequests().catch(() => []) : [];
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await phase("failed");
  process.exitCode = 1;
} finally {
  if (app) await quitDesktop(app).catch(() => app.process().kill("SIGKILL"));
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

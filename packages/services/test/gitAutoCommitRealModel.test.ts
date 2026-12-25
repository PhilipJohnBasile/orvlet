// Run with (opt-in, real local model; no network):
//   ORVLET_ENGINE_TEST_BINARY=/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine \
//   ORVLET_AUTO_COMMIT_REAL_MODEL=Qwen3-8B-4bit ORVLET_AUTO_COMMIT_MODEL_LIBRARY=$HOME/.cache/huggingface/hub \
//   pnpm exec tsx --test test/gitAutoCommitRealModel.test.ts   (from packages/services; needs the built CLI)
// specs/auto-commit.md, "Real model test": the Orvlet Engine serves a real local MLX model; the built
// agent (over stdio) uses it through the built-in `orvlet-engine` provider, whose endpoint and token
// the Host hands over per request, as in production. The model itself decides to call Write, and the
// Host's production generator asks the same model for the commit message. A temporary home and
// engine state are used; the model library folder is only read.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { bindAutoCommitToTaskIndex, createAutoCommitEngine, createAutoCommitStore } from "../src/git/autoCommitService.js";
import { GitCommitMessageGenerator } from "../src/git/gitCommitMessageGenerator.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";
import { commitFiles, git, initRepo, log, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI = join(REPO_ROOT, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY ?? "";
const MODEL = process.env.ORVLET_AUTO_COMMIT_REAL_MODEL ?? "";
const LIBRARY = process.env.ORVLET_AUTO_COMMIT_MODEL_LIBRARY ?? "";
const skip =
  existsSync(CLI) && ENGINE && existsSync(ENGINE) && MODEL && LIBRARY && existsSync(LIBRARY)
    ? false
    : "opt-in: needs the built CLI, ORVLET_ENGINE_TEST_BINARY, ORVLET_AUTO_COMMIT_REAL_MODEL and ORVLET_AUTO_COMMIT_MODEL_LIBRARY";
const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: \S/u;

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((done) => setTimeout(done, 250));
  }
}

test("a real local model's turn writes a file and the Host commits it with a Conventional Commit message", { skip, timeout: 900_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-auto-commit-real-model-")));
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const engine = await startOrvletEngineProcess({
    executablePath: ENGINE,
    token,
    engineOptions: {
      idleUnloadSeconds: 0,
      promptReuse: false,
      home,
      modelsDirectory: join(home, "models"),
      stateDirectory: join(home, "engine-state"),
      libraryFolders: [{ id: "lib", path: LIBRARY }],
    } as never,
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  const restoreGit = useFixtureGitEnvironment();
  let service: ReturnType<typeof createOrvletAgentService> | undefined;
  let repoIndex: TaskIndexRepo | undefined;
  let syncer: ReturnType<typeof createOrvletTaskIndexSyncer> | undefined;
  try {
    const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as
      | { models?: Array<{ id: string }> }
      | Array<{ id: string }>;
    const models = Array.isArray(listed) ? listed : (listed.models ?? []);
    const modelId = models.map((model) => model.id).find((id) => id.includes(MODEL));
    assert.ok(modelId, `the model library has ${MODEL}`);
    await engine.request("load", { model: modelId }, { timeoutMs: 600_000 });
    const baseUrl = `http://127.0.0.1:${engine.port}/v1`;

    // An isolated Orvlet home with the built-in Orvlet Engine provider and this model.
    const orvlet = join(home, ".orvlet");
    await mkdir(join(orvlet, "v2"), { recursive: true });
    await mkdir(join(orvlet, "cli"), { recursive: true });
    const personal = join(orvlet, "v2", "provider_config.json");
    await writeFile(
      personal,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "orvlet-engine",
                templateId: "orvlet-engine",
                providerName: "Orvlet Engine",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key" },
                  // The engine's placeholder: the Host supplies the real endpoint and token per request.
                  api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" },
                  personalModelIds: [modelId],
                },
              },
            ],
          },
          modelConfigRules: {
            providerModelRules: [
              {
                providerId: "orvlet-engine",
                modelId,
                config: {
                  properties: { contextWindow: 32_768, supportsToolCall: true },
                  optionSpecs: { maxOutputTokens: { max: 4_096 }, reasoningLevel: { values: ["default"] } },
                },
              },
            ],
            manualProviderModelRules: [],
          },
          defaultModelSelection: { providerId: "orvlet-engine", modelId },
        },
      }),
    );
    const selection = { providerId: "orvlet-engine", modelId, options: { reasoningLevel: "default" } } as never;
    setDataBaseDir(home);
    const repo = await initRepo(join(home, "repo"));
    await commitFiles(repo, "initial", { "README.md": "# Fixture\n" });

    let beforeTurnInput: NonNullable<Parameters<typeof createOrvletAgentService>[0]>["beforeTurnInput"];
    let engineRequests = 0;
    service = createOrvletAgentService({
      beforeTurnInput: (submission) => beforeTurnInput?.(submission),
      modelSelectionReadinessSource: {
        getView: async () => ({ revision: "1", providers: [{ providerId: "orvlet-engine", models: [{ modelId }] }] }) as never,
      },
      // As the Host's resolver does for the built-in engine provider: this engine's endpoint and token, per request.
      resolveProviderRequestAuth: async (request) => {
        engineRequests += 1;
        assert.equal(request.providerId, "orvlet-engine");
        return { headersApplied: true, requestAuth: { apiKey: token, baseUrl } };
      },
      commandResolver: () => ({
        command: process.execPath,
        args: [CLI, "app-server", "--stdio"],
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
          ORVLET_DATA_BASE_DIR: home,
          ORVLET_STORAGE_DIR: orvlet,
          ORVLET_SESSION_DB_PATH: join(orvlet, "sessions.db"),
          ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
          ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
          ORVLET_LOCAL_RUNTIME_DETECTION: "off",
          ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "absent.json"),
        },
      }),
    });
    repoIndex = new TaskIndexRepo(join(home, "tasks-index.sqlite"));
    syncer = createOrvletTaskIndexSyncer({ agentService: service, taskIndexRepo: repoIndex });

    const store = createAutoCommitStore(join(home, "data", "auto-commit.json"));
    await store.setSettings({ workspacePath: repo }, { enabled: true });
    const generator = new GitCommitMessageGenerator({
      currentModelProvider: { readCurrentModel: async () => selection },
      textGenerator: {
        generateText: (params) =>
          service!.generateWorkspaceText({
            workspacePath: params.workspacePath,
            selection: params.selection,
            prompt: params.prompt,
            querySource: params.querySource,
            maxOutputTokens: params.maxOutputTokens,
            requestTimeoutMs: params.requestTimeoutMs,
          } as never),
      },
    });
    const autoCommit = createAutoCommitEngine({ store, model: generator, sandbox: testCheckSandbox() });
    beforeTurnInput = (submission) => autoCommit.submitTurnInput(submission);
    const outcomes: Array<Awaited<ReturnType<typeof autoCommit.turnEnded>>> = [];
    bindAutoCommitToTaskIndex(syncer, {
      turnStarted: (target) => autoCommit.turnStarted(target),
      turnEnded: async (target, succeeded) => {
        const outcome = await autoCommit.turnEnded(target, succeeded);
        outcomes.push(outcome);
        return outcome;
      },
    });
    const workspace = { workspacePath: repo };
    syncer.ensureWorkspaceSubscription(workspace);
    const current = await service.getProjectPermissionRules(workspace);
    await service.updateProjectPermissionRules({
      ...workspace,
      rules: { ...current.rules, allow: [...current.rules.allow, { toolName: "Write" }] },
      expectedDigest: current.digest,
    });

    const ack = (await service.sendConversationCommandV4({
      workspacePath: repo,
      envelope: {
        commandId: randomUUID(),
        clientId: "auto-commit-real-model",
        sessionId: null,
        type: "createSession",
        payload: {
          workspaceId: repo,
          firstInput: {
            text: `Use the Write tool to create the file ${join(repo, "src", "greeting.ts")} with exactly this content: export const greeting = "hello";\nDo nothing else. /no_think`,
            modelSelection: selection,
          },
          config: { modelSelection: selection, thought: "default", mode: "build" },
        },
        issuedAt: Date.now(),
      },
    } as never)) as { status: string; result?: { sessionId?: string } };
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    syncer.ensureSessionSubscription({ ...workspace, sessionId: ack.result!.sessionId! });

    const sessionId = ack.result!.sessionId!;
    let lastReport = 0;
    const outcome = await waitFor(async () => {
      if (outcomes[0]) return outcomes[0];
      // Progress for the operator: the turn's status and its last parts (no file contents).
      if (Date.now() - lastReport > 20_000) {
        lastReport = Date.now();
        const snapshot = (await service!.readSession({ ...workspace, sessionId } as never).catch(() => null)) as {
          session?: { status?: string };
          messages?: Array<{ info: { role: string; error?: unknown }; parts?: Array<{ type: string; tool?: string; state?: { status?: string }; text?: string }> }>;
        } | null;
        if (snapshot?.session?.status === "error") {
          const { messages: _messages, ...rest } = snapshot as Record<string, unknown>;
          throw new Error(`The agent turn failed: ${JSON.stringify(rest).slice(0, 4000)}`);
        }
        const last = snapshot?.messages?.at(-1);
        console.error("real-model progress", snapshot?.session?.status, last?.info.role, JSON.stringify(last?.info.error ?? null).slice(0, 300),
          JSON.stringify(last?.parts?.map((part) => [part.type, part.tool ?? "", part.state?.status ?? "", (part.text ?? "").slice(0, 120)]) ?? []).slice(0, 600));
      }
      return undefined;
    }, "the automatic commit outcome", 600_000);
    console.error("real-model outcome", JSON.stringify(outcome), "engine auth requests", engineRequests);
    assert.equal(outcome?.status, "committed", JSON.stringify(outcome));
    assert.deepEqual(outcome?.files, ["src/greeting.ts"]);
    assert.match(await readFile(join(repo, "src", "greeting.ts"), "utf8"), /greeting/u);
    const subject = (await log(repo))[0]!;
    assert.match(subject, CONVENTIONAL, subject);
    assert.deepEqual((await git(repo, "show", "--name-only", "--format=", "HEAD")).split("\n"), ["src/greeting.ts"]);
    assert.ok(engineRequests >= 2, "the agent turn and the commit message both used the engine");
    console.error("real-model commit subject:", subject);
  } finally {
    syncer?.disposeAll();
    await service?.disposeAllAndWait();
    repoIndex?.close();
    restoreGit();
    setDataBaseDir(null);
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});

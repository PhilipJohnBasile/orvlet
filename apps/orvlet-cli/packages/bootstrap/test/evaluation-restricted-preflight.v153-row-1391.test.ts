// specs/evaluations.md, "Baseline comparison with a local skill": restricted eval preflight skips
// user/project runtime configuration before storage-root lookup and skill discovery.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { listOrvletSkills } from "../src/skills.ts";
import { resolveEvaluationModels } from "../src/evals/models.ts";
import { resolveTemporarySessionStorageRoot } from "../src/orvlet-protocol/temporary-sessions.ts";

async function readLogContents(logDirectory: string): Promise<string> {
  const entries = await readdir(logDirectory).catch(() => [] as string[]);
  const contents = await Promise.all(entries.map((entry) => readFile(join(logDirectory, entry), "utf8")));
  return contents.join("\n");
}

test("restricted eval preflight skips malformed user, project and MCP config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-eval-restricted-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });
  await Promise.all([
    mkdir(join(home, ".orvlet", "cli"), { recursive: true }),
    mkdir(join(home, ".agents"), { recursive: true }),
    mkdir(join(project, ".orvlet"), { recursive: true }),
    mkdir(join(project, ".agents"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(home, ".orvlet", "cli", "config.json"), "{ malformed user runtime config"),
    writeFile(join(home, ".agents", "mcp.json"), "{ malformed user MCP config"),
    writeFile(join(project, ".orvlet", "config.json"), "{ malformed project runtime config"),
    writeFile(join(project, ".agents", "mcp.json"), "{ malformed project MCP config"),
  ]);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_LOG_CONSOLE: "1",
    ORVLET_LOG_DIR: join(root, "logs"),
  };
  assert.equal(homedir(), home);

  const control = createConfig({ env, workingDirectory: project });
  assert.equal(control.sources.user.diagnostics[0]?.code, "config_file_invalid");
  assert.ok(control.sources.project.diagnostics.some((entry) => entry.code === "config_file_invalid"));
  const logDirectory = env.ORVLET_LOG_DIR!;
  const baselineLogs = await readLogContents(logDirectory);
  assert.match(baselineLogs, /config_file_invalid/u, "the malformed files make config reads observable");

  const storageRoot = resolveTemporarySessionStorageRoot(env, {
    skipUserConfig: true,
    skipProjectConfig: true,
  });
  assert.equal(storageRoot, join(home, ".orvlet", "cli"));
  assert.equal(await readLogContents(logDirectory), baselineLogs, "restricted storage lookup does not parse user config");

  await listOrvletSkills({
    env,
    workingDirectory: project,
    skipUserConfig: true,
    skipProjectConfig: true,
  });
  assert.equal(await readLogContents(logDirectory), baselineLogs, "restricted skill discovery does not parse user/project config or MCP files");
});

test("evaluation model resolution reports the actual local prompt profile", () => {
  const registryFor = (properties: { promptProfile?: "auto" | "full" | "compact"; contextWindow?: number }) => {
    const provider = { config: { api: { baseUrl: "http://127.0.0.1:8080/v1" } } };
    const model = {
      config: {
        properties,
        optionSpecs: { reasoningLevel: { values: ["high"] } },
      },
    };
    const registryView = {
      providers: [{
        providerId: "fixture",
        models: [{
          modelId: "fixture-model",
          config: { optionSpecs: { reasoningLevel: { values: ["high"] } } },
        }],
      }],
    };
    return {
      getProvider: () => provider,
      getModel: () => model,
      getSnapshot: () => ({ registry: registryView }),
    };
  };
  const resolve = (properties: { promptProfile?: "auto" | "full" | "compact"; contextWindow?: number }) =>
    resolveEvaluationModels({
      requested: ["fixture/fixture-model"],
      registry: registryFor(properties) as never,
    })[0]?.promptProfile;

  assert.equal(resolve({ promptProfile: "auto" }), "compact", "a local auto model resolves to Compact");
  assert.equal(resolve({ promptProfile: "full" }), "full");
  assert.equal(resolve({ promptProfile: "auto", contextWindow: 4_096 }), "minimal");
});

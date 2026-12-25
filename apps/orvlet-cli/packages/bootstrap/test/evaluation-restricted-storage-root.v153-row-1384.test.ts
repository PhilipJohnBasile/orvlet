// specs/headless-cli.md restricted mode: `orvlet eval --restricted` resolves its storage root
// without reading user or project runtime configuration.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { resolveAgentProfileStorageRoot } from "../src/orvlet-protocol/session-agent-profile.ts";
import { resolveTemporarySessionStorageRoot } from "../src/orvlet-protocol/temporary-sessions.ts";

async function readLogContents(logDirectory: string): Promise<string> {
  const entries = await readdir(logDirectory).catch(() => [] as string[]);
  const contents = await Promise.all(entries.map((entry) => readFile(join(logDirectory, entry), "utf8")));
  return contents.join("\n");
}

test("restricted storage-root and agent-profile lookups skip malformed user and project config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-eval-restricted-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousCwd = process.cwd();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });
  await Promise.all([
    mkdir(join(home, ".orvlet", "cli"), { recursive: true }),
    mkdir(join(project, ".orvlet"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(home, ".orvlet", "cli", "config.json"), "{ malformed user runtime config"),
    writeFile(join(project, ".orvlet", "config.json"), "{ malformed project runtime config"),
  ]);
  process.chdir(project);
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
  const logDirectory = env.ORVLET_LOG_DIR!;
  const baselineLogs = await readLogContents(logDirectory);
  assert.match(baselineLogs, /config_file_invalid/u, "the malformed files make config reads observable");

  const storageRoot = resolveTemporarySessionStorageRoot(env, {
    skipUserConfig: true,
    skipProjectConfig: true,
  });
  assert.equal(storageRoot, join(home, ".orvlet", "cli"));
  assert.equal(await readLogContents(logDirectory), baselineLogs, "restricted lookup does not parse config");

  const profileRoot = resolveAgentProfileStorageRoot(env, {
    skipUserConfig: true,
    skipProjectConfig: true,
  });
  assert.equal(profileRoot, join(home, ".orvlet"));
  assert.equal(await readLogContents(logDirectory), baselineLogs, "restricted --agent-profile lookup does not parse config");

  resolveTemporarySessionStorageRoot(env);
  assert.notEqual(await readLogContents(logDirectory), baselineLogs, "the unrestricted lookup still reads config");
});

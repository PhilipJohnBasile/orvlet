// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/git-agent-policy-rows1865-1812.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/git-agent-policy.md (ledger rows 1865 and 1812): a real app with a real SQLite session store, a
// scripted loopback model and real git. The Host's Git rules in the runtime config refuse a force push
// before it runs, let one through when allowed, and add the co-author trailer to the agent's commits.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { DEFAULT_AGENT_COMMIT_TRAILER } from "@orvlet/shared/git-agent-policy";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const run = promisify(execFile);
let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let remote: string;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, args: string[]) => run("git", args, { cwd, env: gitEnv });

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  // A workspace repository with a bare remote it can push to.
  remote = join(home.home, "remote.git");
  await git(home.home, ["init", "-q", "--bare", remote]);
  await git(home.workspace, ["init", "-q", "-b", "main"]);
  await writeFile(join(home.workspace, "a.txt"), "a\n");
  await git(home.workspace, ["add", "a.txt"]);
  await git(home.workspace, ["commit", "-q", "-m", "Initial"]);
  await git(home.workspace, ["remote", "add", "origin", remote]);
  await git(home.workspace, ["push", "-q", "-u", "origin", "main"]);
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function createApp(gitAgentPolicy: Record<string, unknown>) {
  return createOrvletApp({
    env: { ...home.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    // A session with nobody to ask never has Full access, so these runs need an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "yolo",
      gitAgentPolicy,
    } as never,
  });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

const requestText = (index: number) => JSON.stringify(model.turnRequests[index] ?? {});

test("row 1865: with force pushes off, the force push is refused before it runs and the model is told why", { timeout: 90_000 }, async () => {
  const marker = join(home.workspace, "ran-marker.txt");
  const app = await createApp({ allowForcePush: false });
  try {
    const start = model.turnRequests.length;
    model.script.push(
      { toolCall: { id: "call_force", name: "Bash", arguments: { command: `touch "${marker}" && git push --force origin main`, description: "Force push" } } },
      { text: ["Refused."] },
    );
    const result = await app.submitPrompt({ text: "force push main" });
    assert.equal(result.response, "Refused.");
    assert.equal(await exists(marker), false, "the command never ran, not even its first part");
    assert.match(requestText(start + 1), /Force-pushing is turned off for the agent/u);
  } finally {
    await app.close();
  }
});

test("row 1865: with force pushes allowed the same command runs and rewrites the remote branch", { timeout: 90_000 }, async () => {
  const app = await createApp({ allowForcePush: true });
  try {
    await git(home.workspace, ["commit", "-q", "--amend", "-m", "Initial (rewritten)"]);
    model.script.push(
      { toolCall: { id: "call_force2", name: "Bash", arguments: { command: "git push --force origin main", description: "Force push" } } },
      { text: ["Pushed."] },
    );
    const result = await app.submitPrompt({ text: "force push main" });
    assert.equal(result.response, "Pushed.");
    const remoteSubject = (await git(remote, ["log", "-1", "--format=%s", "main"])).stdout.trim();
    assert.equal(remoteSubject, "Initial (rewritten)");
  } finally {
    await app.close();
  }
});

test("row 1812: a commit the agent makes carries the co-author trailer; with no trailer it does not", { timeout: 90_000 }, async () => {
  const withTrailer = await createApp({ allowForcePush: false, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER });
  try {
    await writeFile(join(home.workspace, "b.txt"), "b\n");
    model.script.push(
      { toolCall: { id: "call_commit", name: "Bash", arguments: { command: "git add b.txt && git commit -q -m 'Agent change'", description: "Commit" } } },
      { text: ["Committed."] },
    );
    const result = await withTrailer.submitPrompt({ text: "commit b" });
    assert.equal(result.response, "Committed.");
    const message = (await git(home.workspace, ["log", "-1", "--format=%B"])).stdout.trim();
    assert.equal(message, `Agent change\n\n${DEFAULT_AGENT_COMMIT_TRAILER}`);
  } finally {
    await withTrailer.close();
  }
  const withoutTrailer = await createApp({ allowForcePush: false });
  try {
    await writeFile(join(home.workspace, "c.txt"), "c\n");
    model.script.push(
      { toolCall: { id: "call_commit2", name: "Bash", arguments: { command: "git add c.txt && git commit -q -m 'Plain change'", description: "Commit" } } },
      { text: ["Committed."] },
    );
    await withoutTrailer.submitPrompt({ text: "commit c" });
    assert.equal((await git(home.workspace, ["log", "-1", "--format=%B"])).stdout.trim(), "Plain change");
  } finally {
    await withoutTrailer.close();
  }
});

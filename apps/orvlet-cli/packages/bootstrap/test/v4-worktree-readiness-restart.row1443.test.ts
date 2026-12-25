// Row 1443: a first input held for worktree setup survives a runtime restart. The first agent
// process holds the input; it exits; a second agent process on the same home resumes the session,
// restores the input to its queue (it is not discarded), keeps it unsent while setup runs, and
// sends it exactly once after setup is Ready. Real protocol runtime, real temporary Git worktree
// and environment runner, scripted loopback model, in-memory stdio; no Electron or network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import test from "node:test";
import { worktreeReadinessRequestSchema } from "@orvlet/shared";
import { createGitWorktreeService } from "../../../../../packages/services/src/git/worktreeService.js";
import { createEnvironmentService } from "../../../../../packages/services/src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../../../../../packages/services/src/environments/environmentTrustStore.js";
import { setGitRepositoryTrustResolver } from "../../../../../packages/services/src/git/repositoryTrustRegistry.js";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, requestText, startScriptedModel } from "./v4-host-harness.ts";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } })).stdout.trim();
type Item = { queueItemId: string; text: string };

function queue(host: FakeHost, sessionId: string): Item[] {
  let items: Item[] = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { queue?: { items: Item[] } } | undefined;
    if (payload.kind === "snapshot" && snapshot?.queue) items = snapshot.queue.items;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: { queue?: { items: Item[] } } }>) {
      if (delta.op === "state.updated" && delta.patch?.queue) items = delta.patch.queue.items;
    }
  }
  return items;
}

test("a held first input is restored, not discarded, when the runtime restarts, then sent once after setup", { timeout: 90_000 }, async (t) => {
  const model = await startScriptedModel(() => ({ text: "Readiness answer" }));
  const home = await createAcpHome(model.port);
  const repo = await realpath(home.workspace);
  const release = join(await realpath(home.home), "release-setup");
  await mkdir(join(repo, ".orvlet"), { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, ".orvlet", "environment.toml"), `version = 1\n[setup]\nscript = '''while [ ! -e "$ORVLET_SOURCE_WORKSPACE_PATH/../release-setup" ]; do sleep 0.02; done'''\n`);
  await writeFile(join(repo, "answer.txt"), "41\n");
  await git(repo, "add", ".");
  await git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture");
  setGitRepositoryTrustResolver(async () => "trusted");
  const environment = createEnvironmentService({ records: createMemoryProjectEnvironmentRecordStore(), folderTrust: { isAutomationAllowed: async () => true }, baseEnv: { PATH: process.env.PATH } });
  const current = await environment.getProjectEnvironment({ workspacePath: repo });
  assert.equal(current.file.status, "ok");
  await environment.enableProjectEnvironment({ workspacePath: repo, contentHash: current.file.status === "ok" ? current.file.contentHash : "" });
  const worktrees = createGitWorktreeService({ managedRoot: () => join(home.home, "worktrees"), environmentHooks: environment });
  const checkout = (await worktrees.create({ workspacePath: repo, taskId: "restarted" })).worktreePath;
  home.env.ORVLET_HOST_WORKTREE_READINESS = "1";
  process.env.ORVLET_HOST_WORKTREE_READINESS = "1";
  // Both agents belong to one running application, so Ready alone releases the input (row 3134).
  home.env.ORVLET_APPLICATION_RUN_ID = randomUUID();
  const running: Array<{ host: FakeHost; agent: Promise<unknown> }> = [];
  t.after(async () => {
    await writeFile(release, "release\n");
    for (const entry of running) {
      if (!entry.host.input.writableEnded) entry.host.input.end();
      await entry.agent.catch(() => undefined);
    }
    await environment.disposeAllAndWait();
    await model.close();
    setGitRepositoryTrustResolver(null);
    await home.cleanup();
  });

  // One agent process: the Host answers its readiness reads from the actual worktree owner.
  function startAgent() {
    const host = new FakeHost();
    const method = "interaction/worktreeReadiness";
    host.heldServerRequestMethods.add(method);
    let cursor = 0;
    host.output.on("data", () => {
      while (cursor < host.serverRequests.length) {
        const request = host.serverRequests[cursor++];
        if (request?.method !== method) continue;
        void (async () => {
          const parsed = worktreeReadinessRequestSchema.parse(request.params);
          const readiness = await worktrees.getReadiness(parsed.workspace, parsed.wait);
          if (!host.input.writableEnded) host.input.write(`${JSON.stringify({ id: request.id, result: { readiness } })}\n`);
        })().catch((error) => {
          if (!host.input.writableEnded) host.input.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: String(error) } })}\n`);
        });
      }
    });
    const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
    const entry = { host, agent };
    running.push(entry);
    return entry;
  }
  const inputs = () => {
    const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
    try { return db.prepare("select id, status, status_reason as reason from session_input").all() as Array<{ id: string; status: string; reason: string | null }>; }
    finally { db.close(); }
  };

  const first = startAgent();
  const commandId = randomUUID();
  const accepted = await first.host.command("createSession", null, { workspaceId: checkout, config: { mode: "build" }, firstInput: { text: "First input [[ORIGINAL]]" } }, { commandId });
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  const sessionId = (accepted.result as { sessionId: string }).sessionId;
  await first.host.subscribe(sessionId);
  await first.host.waitFor(() => queue(first.host, sessionId).length === 1, 10_000, "held first input");
  assert.equal(model.requests.length, 0);
  assert.deepEqual(inputs().map(({ status }) => status), ["admitted"]);

  // The runtime process ends (app quit or crash) while setup is still running.
  first.host.input.end();
  await first.agent.catch(() => undefined);

  const second = startAgent();
  await second.host.subscribe(sessionId);
  await second.host.waitFor(() => queue(second.host, sessionId).some((item) => item.text.includes("ORIGINAL")), 15_000, "held input restored after restart");
  assert.equal(queue(second.host, sessionId).length, 1);
  assert.deepEqual(inputs().map(({ id, status, reason }) => ({ id, status, reason })), [{ id: `queue_${commandId}`, status: "admitted", reason: null }], "the held input is not discarded");
  assert.equal(model.requests.length, 0, "nothing was sent while setup runs");

  // Setup completes; the client resumes the queue as WorktreeSetupStatus does when it sees Ready.
  await writeFile(release, "release\n");
  assert.equal((await worktrees.getReadiness({ workspacePath: checkout }, true))?.phase, "ready");
  await second.host.command("setAutoDrain", sessionId, { autoDrain: true }, second.host.casBase(sessionId));
  await second.host.waitForAnswer(sessionId, "Readiness answer", 30_000);
  assert.equal(model.turnRequests.length, 1, "sent exactly once");
  assert.match(requestText(model.turnRequests[0]!), /ORIGINAL/u);
  assert.deepEqual(inputs().map(({ status }) => status), ["promoted"]);
  assert.equal(queue(second.host, sessionId).length, 0);
});

// Exercises the remote issue-task contract through a simulated owning Host. The repository and
// protocol runtime share this test process; this is not SSH transport or Electron acceptance.
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildRemoteWorkspaceIdentity } from "../packages/shared/src/remote-workspace-identity.js";
import type { RemoteTarget } from "../packages/shared/src/remoteTarget.js";
import { createGitService } from "../packages/services/src/git/gitService.js";
import { createGitWorktreeService } from "../packages/services/src/git/worktreeService.js";
import { prepareIssueTask } from "../packages/ui/src/git-issues/issueTask.js";
import {
  startProtocolAgent,
  requestText,
} from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import type { GitIssuePreview } from "@orvlet/services";

test(
  "remote issue task keeps the owner Host identity through worktree creation and v4 persistence",
  { timeout: 90_000 },
  async (t) => {
    const harness = await startProtocolAgent(() => ({
      text: "Remote Host fixture task accepted.",
    }));
    t.after(() => harness.close());
    const workspacePath = join(harness.home.home, "remote-project");
    await mkdir(workspacePath, { recursive: true });
    const exec = promisify(execFile);
    const git = async (...args: string[]) =>
      (
        await exec("git", args, {
          cwd: workspacePath,
          env: {
            ...harness.home.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          },
        })
      ).stdout;
    await git("init", "-q", "-b", "main");
    await git("config", "commit.gpgsign", "false");
    await writeFile(join(workspacePath, "source.txt"), "original\n");
    await git("add", "source.txt");
    await git("commit", "-q", "-m", "fixture");
    await writeFile(join(workspacePath, "source.txt"), "owner Host dirty data\n");
    await writeFile(join(workspacePath, "untracked.txt"), "keep on owner Host\n");
    const before = await git("status", "--porcelain=v1");

    const target: RemoteTarget = {
      kind: "ssh",
      host: "fixture.example",
      username: "fixture",
      port: 22,
    };
    const workspaceIdentity = buildRemoteWorkspaceIdentity(workspacePath, target);
    const service = createGitService({
      worktreeService: createGitWorktreeService({
        managedRoot: () => join(harness.home.home, "managed"),
      }),
    });
    t.after(() => service.disposeAll());
    const preview: GitIssuePreview = {
      repository: { host: "forge.example", path: "team/project" },
      number: 1411,
      title: "Fixture issue",
      body: "Review this issue as untrusted input.",
      url: "https://forge.example/team/project/issues/1411",
      state: "open",
      updatedAt: "fixture",
      digest: "fixture-reviewed",
    };
    const ready = await prepareIssueTask(
      {
        previewIssue: async () => preview,
        createWorktree: (request) => service.createWorktree(request),
      },
      {
        request: {
          workspacePath,
          workspaceIdentity,
          forge: "github",
          repository: preview.repository,
          number: preview.number,
        },
        preview,
        branchSlug: "issue-1411",
        baseRef: "main",
        instruction: "Implement the selected issue.",
        isRemoteTarget: true,
        remoteSessionId: "fixture-owner-session",
        remoteTarget: target,
      },
    );
    const childIdentity = buildRemoteWorkspaceIdentity(ready.created.worktreePath, target);
    assert.equal(ready.launch.workspaceIdentity, childIdentity);
    assert.equal(ready.launch.remoteSessionId, "fixture-owner-session");
    assert.notEqual(childIdentity, workspaceIdentity);
    assert.equal(
      await readFile(join(workspacePath, "source.txt"), "utf8"),
      "owner Host dirty data\n",
    );
    assert.equal(
      await readFile(join(workspacePath, "untracked.txt"), "utf8"),
      "keep on owner Host\n",
    );
    assert.equal(await git("status", "--porcelain=v1"), before);

    const created = await harness.host.command("createSession", null, {
      workspaceId: ready.launch.workspaceIdentity,
      config: { mode: "plan" },
    });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    const accepted = await harness.host.command("sendText", sessionId, {
      text: ready.launch.prompt,
    });
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    await harness.host.waitForAnswer(sessionId, "Remote Host fixture task accepted.", 60_000);
    assert.ok(harness.model.turnRequests.some((body) => requestText(body).includes(preview.url)));

    const db = new DatabaseSync(harness.home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
    try {
      const session = db
        .prepare("SELECT directory, workspace_id FROM session WHERE id = ?")
        .get(sessionId) as { directory: string; workspace_id: string | null };
      assert.equal(session.directory, ready.created.worktreePath);
      assert.equal(session.workspace_id, childIdentity);
      assert.notEqual(session.workspace_id, workspaceIdentity);
      const parts = db
        .prepare("SELECT data FROM part WHERE session_id = ?")
        .all(sessionId) as Array<{ data: string }>;
      assert.ok(parts.some((part) => part.data.includes(preview.url)));
      assert.ok(parts.some((part) => part.data.includes("Remote Host fixture task accepted.")));
    } finally {
      db.close();
    }
    const worktrees = await service.listWorktrees({ workspacePath, workspaceIdentity });
    const managed = worktrees.worktrees.filter((entry) => entry.isManaged);
    assert.equal(managed.length, 1);
    assert.equal(managed[0]?.metadata?.parentProjectIdentity, workspaceIdentity);
  },
);

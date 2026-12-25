// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-list-workspace-identity.test.ts
// ASTRA-03 & ASTRA-10 (specs/ssh-remote-workspaces.md):
// - Unscoped global `session/list` and exact-`sessionIds` listings preserve distinct remote and local
//   workspace identities even when multiple workspaces share the exact same filesystem path, and
//   subsequent `session/resume` enforces those bindings.
// - Scoped `session/list` pushes the canonical workspace identity predicate into SQLite before
//   ORDER BY + LIMIT, preserving local legacy (NULL/empty) and explicit-path rows while preventing
//   interleaved same-path remote/local histories from hiding older sessions at `limit: 1` or across
//   the default 50-row page boundary.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ProjectId, SessionId, WorkspaceId } from "@orvlet/contracts";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import { buildRemoteWorkspaceIdentity } from "@orvlet/shared";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { mapSessionInfo } from "../src/orvlet-protocol/session-mapper.js";
import { createAcpHome, startFakeModel } from "./acp-harness.js";

type Message = Record<string, unknown> & {
  id?: number | string;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();

  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Message);
      }
    });
  }

  private receive(message: Message): void {
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const result =
          message.method === "session/requestRuntimePreferences"
            ? { nativeSearchEnhancementsEnabled: false }
            : {};
        this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(
      `${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`,
    );
    return response;
  }
}

interface ListedSession {
  sessionId: string;
  title: string;
  workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey: string;
  };
}

test("SQLite session repository filters canonical workspace identity before ORDER BY + LIMIT across same-path histories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-list-sqlite-"));
  const store = openStartupSqliteSessionStore({ dbPath: join(dir, "sessions.db") });
  const sharedPath = "/srv/shared/project";
  const remoteHostA = buildRemoteWorkspaceIdentity(sharedPath, {
    kind: "ssh",
    host: "host-a.example",
    port: 22,
    username: "alice",
  }) as WorkspaceId;
  const remoteHostB = buildRemoteWorkspaceIdentity(sharedPath, {
    kind: "ssh",
    host: "host-b.example",
    port: 22,
    username: "bob",
  }) as WorkspaceId;

  const seed = async (input: {
    id: string;
    workspaceID?: string;
    path?: string | null;
    updatedAt: number;
  }) => {
    await store.createSession({
      id: input.id as SessionId,
      projectID: "proj_shared" as ProjectId,
      ...(input.workspaceID !== undefined ? { workspaceID: input.workspaceID as WorkspaceId } : {}),
      slug: input.id,
      directory: sharedPath,
      ...(input.path === null ? {} : { path: input.path ?? sharedPath }),
      title: input.id,
      version: "test",
      time: { created: input.updatedAt, updated: input.updatedAt },
    });
  };

  try {
    // Older sessions across all local storage representations (legacy NULL workspace_id + NULL path,
    // legacy NULL workspace_id + path, whitespace workspace_id, and explicit path workspace_id).
    await seed({ id: "local_legacy_null_path", path: null, updatedAt: 90 });
    await seed({ id: "local_legacy_null", updatedAt: 100 });
    await seed({ id: "local_legacy_whitespace", workspaceID: "   ", updatedAt: 110 });
    await seed({ id: "local_explicit_path", workspaceID: sharedPath, updatedAt: 120 });

    // Older sessions for Remote Host A.
    await seed({ id: "remote_a_old_1", workspaceID: remoteHostA, updatedAt: 200 });
    await seed({ id: "remote_a_old_2", workspaceID: remoteHostA, updatedAt: 210 });

    // Interleave 55 newer sessions owned by Remote Host B so Remote Host A and Local sit past the default 50-row page boundary.
    for (let i = 1; i <= 55; i++) {
      await seed({
        id: `remote_b_new_${String(i).padStart(2, "0")}`,
        workspaceID: remoteHostB,
        updatedAt: 1_000 + i,
      });
    }

    // Remote Host A: limit: 1 and default 50-row boundary still return Remote A's sessions.
    const remoteALimit1 = await store.listSessions({
      directory: sharedPath,
      workspaceID: remoteHostA,
      limit: 1,
    });
    assert.deepEqual(
      remoteALimit1.map((row) => row.id),
      ["remote_a_old_2"],
    );

    const remoteAAll = await store.listSessions({
      directory: sharedPath,
      workspaceID: remoteHostA,
      limit: 50,
    });
    assert.deepEqual(
      remoteAAll.map((row) => row.id),
      ["remote_a_old_2", "remote_a_old_1"],
    );

    // Local workspace queried via null workspaceID (or explicit local path): finds all 4 local rows, zero remote rows.
    const localViaNull = await store.listSessions({
      directory: sharedPath,
      workspaceID: null,
      limit: 50,
    });
    assert.deepEqual(
      localViaNull.map((row) => row.id),
      ["local_explicit_path", "local_legacy_whitespace", "local_legacy_null", "local_legacy_null_path"],
    );

    const localViaExplicitPath = await store.listSessions({
      directory: sharedPath,
      workspaceID: sharedPath as WorkspaceId,
      limit: 50,
    });
    assert.deepEqual(
      localViaExplicitPath.map((row) => row.id),
      ["local_explicit_path", "local_legacy_whitespace", "local_legacy_null", "local_legacy_null_path"],
    );

    const localLimit1 = await store.listSessions({
      directory: sharedPath,
      workspaceID: null,
      limit: 1,
    });
    assert.deepEqual(
      localLimit1.map((row) => row.id),
      ["local_explicit_path"],
    );

    // Remote Host B returns only Remote Host B sessions, capped cleanly at limit.
    const remoteBLimit1 = await store.listSessions({
      directory: sharedPath,
      workspaceID: remoteHostB,
      limit: 1,
    });
    assert.deepEqual(
      remoteBLimit1.map((row) => row.id),
      ["remote_b_new_55"],
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mapSessionInfo never strips a persisted remote workspaceID when given a path-only workspace", () => {
  const remoteIdentity = buildRemoteWorkspaceIdentity("/srv/shared/project", {
    kind: "ssh",
    host: "host-a.example",
    port: 22,
    username: "alice",
  }) as WorkspaceId;
  const mapped = mapSessionInfo({
    session: {
      id: "sess_remote_mapper" as SessionId,
      projectID: "proj_1" as ProjectId,
      workspaceID: remoteIdentity,
      taskType: "interactive",
      slug: "sess_remote_mapper",
      directory: "/srv/shared/project",
      path: "/srv/shared/project",
      title: "Remote task",
      version: "test",
      time: { created: 1000, updated: 2000 },
    },
    workspace: {
      workspacePath: "/srv/shared/project",
      workspaceKey: "/srv/shared/project",
    },
  });
  assert.equal(mapped.workspace.workspaceIdentity, remoteIdentity);
  assert.equal(mapped.workspace.workspaceKey, remoteIdentity);
  assert.equal(mapped.workspace.workspacePath, "/srv/shared/project");
});

test(
  "protocol session/list preserves distinct identities on unscoped and exact-ID listings, enforces resume bindings, and paginates interleaved same-path histories",
  { timeout: 120_000 },
  async () => {
    const model = await startFakeModel([{ text: ["Resumed ok."] }]);
    const home = await createAcpHome(model.port);
    const sharedPath = home.workspace;
    const remoteHostA = buildRemoteWorkspaceIdentity(sharedPath, {
      kind: "ssh",
      host: "host-a.example",
      port: 22,
      username: "alice",
    });
    const remoteHostB = buildRemoteWorkspaceIdentity(sharedPath, {
      kind: "ssh",
      host: "host-b.example",
      port: 22,
      username: "bob",
    });
    const workspaceA = {
      workspacePath: sharedPath,
      workspaceIdentity: remoteHostA,
      workspaceKey: remoteHostA,
    };
    const workspaceB = {
      workspacePath: sharedPath,
      workspaceIdentity: remoteHostB,
      workspaceKey: remoteHostB,
    };
    const workspaceLocal = {
      workspacePath: sharedPath,
      workspaceKey: sharedPath,
    };

    // Seed persisted sessions directly into the agent's SQLite store before booting the protocol server.
    const dbPath = home.env.ORVLET_SESSION_DB_PATH!;
    const seedStore = openStartupSqliteSessionStore({ dbPath });
    const seedSession = async (input: {
      id: string;
      workspaceID?: string;
      updatedAt: number;
    }) => {
      await seedStore.createSession({
        id: input.id as SessionId,
        projectID: "proj_proto" as ProjectId,
        ...(input.workspaceID !== undefined ? { workspaceID: input.workspaceID as WorkspaceId } : {}),
        slug: input.id,
        directory: sharedPath,
        path: sharedPath,
        title: input.id,
        version: "test",
        time: { created: input.updatedAt, updated: input.updatedAt },
      });
    };

    const localLegacyId = `sess_local_legacy_${randomUUID().slice(0, 8)}`;
    const localWhitespaceId = `sess_local_ws_${randomUUID().slice(0, 8)}`;
    const localExplicitId = `sess_local_explicit_${randomUUID().slice(0, 8)}`;
    const remoteAOlderId = `sess_remote_a_old_${randomUUID().slice(0, 8)}`;
    const remoteANewerId = `sess_remote_a_new_${randomUUID().slice(0, 8)}`;
    const remoteBNewestId = `sess_remote_b_55_${randomUUID().slice(0, 8)}`;

    try {
      await seedSession({ id: localLegacyId, updatedAt: 100 });
      await seedSession({ id: localWhitespaceId, workspaceID: "  ", updatedAt: 110 });
      await seedSession({ id: localExplicitId, workspaceID: sharedPath, updatedAt: 120 });
      await seedSession({ id: remoteAOlderId, workspaceID: remoteHostA, updatedAt: 200 });
      await seedSession({ id: remoteANewerId, workspaceID: remoteHostA, updatedAt: 210 });
      for (let i = 1; i <= 54; i++) {
        await seedSession({
          id: `sess_remote_b_${String(i).padStart(2, "0")}`,
          workspaceID: remoteHostB,
          updatedAt: 1_000 + i,
        });
      }
      await seedSession({ id: remoteBNewestId, workspaceID: remoteHostB, updatedAt: 2_000 });
    } finally {
      seedStore.close();
    }

    const host = new FakeHost();
    const agent = runOrvletProtocolAgent({
      cwd: sharedPath,
      env: home.env,
      input: host.input,
      output: host.output,
      presentationSurface: "desktop",
      version: "astra-03-10-test",
    });

    try {
      // 1. ASTRA-03: Unscoped global listing preserves all three distinct workspace identities.
      const unscopedResp = await host.call("session/list", { limit: 100 });
      assert.equal(unscopedResp.error, undefined, JSON.stringify(unscopedResp.error));
      const unscopedSessions = (unscopedResp.result?.sessions ?? []) as ListedSession[];
      const unscopedById = new Map(unscopedSessions.map((entry) => [entry.sessionId, entry]));

      const listedA = unscopedById.get(remoteANewerId);
      const listedB = unscopedById.get(remoteBNewestId);
      const listedLocal = unscopedById.get(localLegacyId);
      assert.ok(listedA, "unscoped list includes remote host A session");
      assert.ok(listedB, "unscoped list includes remote host B session");
      assert.ok(listedLocal, "unscoped list includes local workspace session");

      assert.equal(listedA.workspace.workspaceIdentity, remoteHostA);
      assert.equal(listedA.workspace.workspaceKey, remoteHostA);
      assert.equal(listedA.workspace.workspacePath, sharedPath);

      assert.equal(listedB.workspace.workspaceIdentity, remoteHostB);
      assert.equal(listedB.workspace.workspaceKey, remoteHostB);
      assert.equal(listedB.workspace.workspacePath, sharedPath);

      assert.equal(listedLocal.workspace.workspaceIdentity, undefined);
      assert.equal(listedLocal.workspace.workspaceKey, sharedPath);
      assert.equal(listedLocal.workspace.workspacePath, sharedPath);

      // 2. ASTRA-03: Exact-session-ID listing (without workspace) preserves all three identities.
      const exactResp = await host.call("session/list", {
        sessionIds: [remoteANewerId, remoteBNewestId, localLegacyId],
      });
      assert.equal(exactResp.error, undefined, JSON.stringify(exactResp.error));
      const exactSessions = (exactResp.result?.sessions ?? []) as ListedSession[];
      const exactById = new Map(exactSessions.map((entry) => [entry.sessionId, entry]));
      assert.deepEqual(exactById.get(remoteANewerId)?.workspace, workspaceA);
      assert.deepEqual(exactById.get(remoteBNewestId)?.workspace, workspaceB);
      assert.equal(exactById.get(localLegacyId)?.workspace.workspaceIdentity, undefined);
      assert.equal(exactById.get(localLegacyId)?.workspace.workspaceKey, sharedPath);

      // 3. ASTRA-10: Scoped listing pushes identity predicate into SQLite before ORDER BY + LIMIT.
      // Remote A sits behind 55 newer Remote B sessions on the exact same path!
      const scopedALimit1Resp = await host.call("session/list", {
        workspace: workspaceA,
        limit: 1,
      });
      assert.equal(scopedALimit1Resp.error, undefined, JSON.stringify(scopedALimit1Resp.error));
      assert.deepEqual(
        ((scopedALimit1Resp.result?.sessions ?? []) as ListedSession[]).map((s) => s.sessionId),
        [remoteANewerId],
      );

      const scopedADefaultPageResp = await host.call("session/list", {
        workspace: workspaceA,
      });
      assert.equal(
        scopedADefaultPageResp.error,
        undefined,
        JSON.stringify(scopedADefaultPageResp.error),
      );
      assert.deepEqual(
        ((scopedADefaultPageResp.result?.sessions ?? []) as ListedSession[]).map(
          (s) => s.sessionId,
        ),
        [remoteANewerId, remoteAOlderId],
      );

      // Local sits behind 57 newer Remote A + B sessions on the exact same path!
      const scopedLocalLimit1Resp = await host.call("session/list", {
        workspace: workspaceLocal,
        limit: 1,
      });
      assert.equal(
        scopedLocalLimit1Resp.error,
        undefined,
        JSON.stringify(scopedLocalLimit1Resp.error),
      );
      assert.deepEqual(
        ((scopedLocalLimit1Resp.result?.sessions ?? []) as ListedSession[]).map((s) => s.sessionId),
        [localExplicitId],
      );

      const scopedLocalDefaultPageResp = await host.call("session/list", {
        workspace: workspaceLocal,
      });
      assert.equal(
        scopedLocalDefaultPageResp.error,
        undefined,
        JSON.stringify(scopedLocalDefaultPageResp.error),
      );
      assert.deepEqual(
        ((scopedLocalDefaultPageResp.result?.sessions ?? []) as ListedSession[]).map(
          (s) => s.sessionId,
        ),
        [localExplicitId, localWhitespaceId, localLegacyId],
      );

      // Local queried with explicit workspaceIdentity === workspacePath also returns all 3 local rows (including legacy NULL/whitespace) and zero remote rows.
      const scopedLocalExplicitIdentityResp = await host.call("session/list", {
        workspace: {
          workspacePath: sharedPath,
          workspaceIdentity: sharedPath,
          workspaceKey: sharedPath,
        },
      });
      assert.equal(
        scopedLocalExplicitIdentityResp.error,
        undefined,
        JSON.stringify(scopedLocalExplicitIdentityResp.error),
      );
      assert.deepEqual(
        ((scopedLocalExplicitIdentityResp.result?.sessions ?? []) as ListedSession[]).map(
          (s) => s.sessionId,
        ),
        [localExplicitId, localWhitespaceId, localLegacyId],
      );

      // 4. ASTRA-03: Subsequent session/resume bindings using the listed workspace refs succeed for matching owners and reject cross-workspace bindings.
      const wrongResumeAAsLocal = await host.call("session/resume", {
        sessionId: remoteANewerId,
        workspace: listedLocal.workspace,
      });
      assert.equal(wrongResumeAAsLocal.error?.code, -32602, JSON.stringify(wrongResumeAAsLocal.error));

      const wrongResumeAAsB = await host.call("session/resume", {
        sessionId: remoteANewerId,
        workspace: listedB.workspace,
      });
      assert.equal(wrongResumeAAsB.error?.code, -32602);

      const resumeA = await host.call("session/resume", {
        sessionId: remoteANewerId,
        workspace: listedA.workspace,
      });
      assert.equal(resumeA.error, undefined, JSON.stringify(resumeA.error));
      assert.equal(
        (resumeA.result?.session as ListedSession | undefined)?.workspace.workspaceIdentity,
        remoteHostA,
      );
      assert.equal(
        (resumeA.result?.session as ListedSession | undefined)?.workspace.workspaceKey,
        remoteHostA,
      );

      const resumeB = await host.call("session/resume", {
        sessionId: remoteBNewestId,
        workspace: listedB.workspace,
      });
      assert.equal(resumeB.error, undefined, JSON.stringify(resumeB.error));
      assert.equal(
        (resumeB.result?.session as ListedSession | undefined)?.workspace.workspaceIdentity,
        remoteHostB,
      );

      const wrongResumeLocalAsA = await host.call("session/resume", {
        sessionId: localLegacyId,
        workspace: listedA.workspace,
      });
      assert.equal(wrongResumeLocalAsA.error?.code, -32602);

      const resumeLocal = await host.call("session/resume", {
        sessionId: localLegacyId,
        workspace: listedLocal.workspace,
      });
      assert.equal(resumeLocal.error, undefined, JSON.stringify(resumeLocal.error));
      assert.equal(
        (resumeLocal.result?.session as ListedSession | undefined)?.workspace.workspaceIdentity,
        undefined,
      );
      assert.equal(
        (resumeLocal.result?.session as ListedSession | undefined)?.workspace.workspaceKey,
        sharedPath,
      );
    } finally {
      host.input.end();
      await agent.catch(() => undefined);
      await model.close();
      await home.cleanup();
    }
  },
);

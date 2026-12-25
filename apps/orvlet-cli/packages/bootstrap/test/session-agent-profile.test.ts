// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-agent-profile.test.ts
// specs/agent-profiles.md: the session keeps a snapshot of its profile, resume applies the snapshot
// (not the file), an unreadable snapshot refuses the resume, an unknown id refuses creation, and a
// temporary chat's purge removes the snapshot. The runtime configuration only narrows.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  establishSessionAgentProfile,
  inheritSessionAgentProfile,
  readSessionAgentProfile,
  SessionAgentProfileUnreadableError,
} from "../src/orvlet-protocol/session-agent-profile.ts";
import { purgeTemporarySession, rememberTemporarySession } from "../src/orvlet-protocol/temporary-sessions.ts";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.ts";
import { createConfigCliOverrides } from "../src/app/app-config-options.ts";

async function withRoots(
  run: (roots: { cli: string; storage: string; project: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-session-profile-"));
  const roots = { cli: join(root, "cli"), storage: join(root, "cli"), project: join(root, "project") };
  await mkdir(join(roots.project, ".orvlet", "agents"), { recursive: true });
  try {
    await run(roots);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a created session keeps its snapshot; resume applies it even after the file changed", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    const file = join(project, ".orvlet", "agents", "docs.md");
    await writeFile(file, "---\nname: docs\ndescription: Docs\ntools: Read, Grep\n---\nWrite docs.\n");
    const created = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_one",
      requestedId: "custom:docs",
      resume: false,
      workingDirectory: project,
    });
    assert.deepEqual(created?.toolAllowlist, ["Read", "Grep"]);
    const mode = (await stat(join(cli, "session-agent-profiles", "sess_one.json"))).mode & 0o777;
    assert.equal(mode, 0o600);

    // The file now allows everything; the resumed session keeps the snapshot.
    await writeFile(file, "---\nname: docs\ndescription: Docs\n---\nAnything goes.\n");
    const resumed = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_one",
      requestedId: undefined,
      resume: true,
      workingDirectory: project,
    });
    assert.deepEqual(resumed, created);
  });
});

test("no profile, unknown ids and unreadable snapshots", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    assert.equal(
      await establishSessionAgentProfile({
        cliStorageRoot: cli,
        storageRoot: storage,
        sessionId: "sess_plain",
        requestedId: undefined,
        resume: false,
        workingDirectory: project,
      }),
      null,
    );
    await assert.rejects(
      establishSessionAgentProfile({
        cliStorageRoot: cli,
        storageRoot: storage,
        sessionId: "sess_bad",
        requestedId: "custom:nope",
        resume: false,
        workingDirectory: project,
      }),
      /Agent profile custom:nope was not found\./,
    );
    await mkdir(join(cli, "session-agent-profiles"), { recursive: true });
    await writeFile(join(cli, "session-agent-profiles", "sess_corrupt.json"), '{"version":1,"id":"reviewer"');
    await assert.rejects(readSessionAgentProfile(cli, "sess_corrupt"), SessionAgentProfileUnreadableError);
    await assert.rejects(
      establishSessionAgentProfile({
        cliStorageRoot: cli,
        storageRoot: storage,
        sessionId: "sess_corrupt",
        requestedId: undefined,
        resume: true,
        workingDirectory: project,
      }),
      /The agent profile of this task could not be read\./,
    );
  });
});

test("profile homes are isolated by source and remote workspace identity", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    const userRoot = join(storage, "agents");
    const projectRoot = join(project, ".orvlet", "agents");
    await mkdir(userRoot, { recursive: true });
    await writeFile(
      join(userRoot, "docs.md"),
      "---\nname: docs\ndescription: User docs\nmemory: project\n---\nUser profile.\n",
    );
    await writeFile(
      join(projectRoot, "project-docs.md"),
      "---\nname: project-docs\ndescription: Project docs\nmemory: project\n---\nProject profile.\n",
    );

    const userOne = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "profile_user_one",
      requestedId: "custom:docs",
      resume: false,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-one",
    });
    const userTwo = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "profile_user_two",
      requestedId: "custom:docs",
      resume: false,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-two",
    });
    assert.equal(userOne?.profileHomeKey, userTwo?.profileHomeKey);
    assert.notEqual(userOne?.profileWorkspaceKey, userTwo?.profileWorkspaceKey);

    const projectOne = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "profile_project_one",
      requestedId: "custom:project-docs",
      resume: false,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-one",
    });
    const projectTwo = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "profile_project_two",
      requestedId: "custom:project-docs",
      resume: false,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-two",
    });
    assert.notEqual(projectOne?.profileHomeKey, projectTwo?.profileHomeKey);
    assert.notEqual(userOne?.profileHomeKey, projectOne?.profileHomeKey);
    assert.doesNotMatch(JSON.stringify(projectOne), /remote:workspace-one/u);

    const resumed = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "profile_project_one",
      requestedId: undefined,
      resume: true,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-two",
    });
    assert.deepEqual(resumed, projectOne);
  });
});

test("purging a temporary chat removes its snapshot", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    await rememberTemporarySession(cli, "sess_temp");
    await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_temp",
      requestedId: "reviewer",
      resume: false,
      workingDirectory: project,
    });
    await purgeTemporarySession({ cliStorageRoot: cli }, "sess_temp");
    await assert.rejects(readFile(join(cli, "session-agent-profiles", "sess_temp.json")));
  });
});

test("the runtime configuration narrows tool visibility and never becomes an approval list", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    const snapshot = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_rev",
      requestedId: "reviewer",
      resume: false,
      workingDirectory: project,
    });
    assert.ok(snapshot);

    const options = {
      providerRegistry: undefined,
      // A resumed session: no registry lookup for an initial model is needed.
      resume: true,
      mainAgentProfile: snapshot,
      runtimeConfig: { workingDirectory: project },
    };
    // The approval list (permission.allowedTools) is untouched by a profile.
    assert.equal(createConfigCliOverrides(options as never)?.permission?.allowedTools, undefined);
    const resolved = resolveAppRuntimeConfig({
      cliStorageRoot: cli,
      configResult: {
        config: {
          permission: { mode: "build" },
          skills: {},
          toolConcurrency: {},
          modelAnomalyGuard: {},
          mcp: { servers: {} },
          features: { mcp: false, subagent: false, memory: false },
          hooks: { enabled: false, events: {}, maxOutputBytes: 1, timeoutMs: 1 },
          memory: { use: false },
        },
        sources: { user: {} },
      } as never,
      options: options as never,
      subagentOutputRootDir: join(cli, "agents-out"),
      workingDirectory: project,
    });
    assert.equal(resolved.runtimeConfig.agentProfile?.name, "Reviewer");
    assert.equal(resolved.runtimeConfig.agentProfile?.readOnly, true);
    assert.ok(resolved.runtimeConfig.toolDisallowlist?.includes("Write"));
    assert.equal(resolved.runtimeConfig.toolAllowlist, undefined);
  });
});

test("profile memory uses the profile home and keeps the existing memory switches", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    await mkdir(join(storage, "agents"), { recursive: true });
    await writeFile(
      join(storage, "agents", "rememberer.md"),
      "---\nname: rememberer\ndescription: Keeps its own notes\nmemory: user\n---\nRemember useful facts.\n",
    );
    const snapshot = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_profile_memory",
      requestedId: "custom:rememberer",
      resume: false,
      workingDirectory: project,
      workspaceIdentity: "remote:workspace-memory",
    });
    assert.ok(snapshot?.profileHomeKey);
    const resolved = resolveAppRuntimeConfig({
      cliStorageRoot: cli,
      configResult: {
        config: {
          permission: { mode: "build" },
          skills: {},
          toolConcurrency: {},
          modelAnomalyGuard: {},
          mcp: { servers: {} },
          features: { mcp: false, subagent: false, memory: true },
          hooks: { enabled: false, events: {}, maxOutputBytes: 1, timeoutMs: 1 },
          memory: { use: true },
        },
        sources: { user: {} },
      } as never,
      options: {
        providerRegistry: undefined,
        resume: false,
        mainAgentProfile: snapshot,
        runtimeConfig: { workingDirectory: project },
      } as never,
      subagentOutputRootDir: join(cli, "agents-out"),
      workingDirectory: project,
    });
    assert.equal(
      resolved.runtimeConfig.memory?.cliStorageRoot,
      join(cli, "agent-profile-homes", snapshot.profileHomeKey),
    );
    assert.equal(resolved.runtimeConfig.memory?.enabled, true);
    assert.equal(resolved.runtimeConfig.memory?.use, true);
    assert.equal(
      resolved.runtimeConfig.memory?.workspaceIdentity,
      `agent-profile-user:${snapshot.profileHomeKey}`,
    );
  });
});

test("a fork keeps its parent's profile snapshot when it resumes", async () => {
  await withRoots(async ({ cli, storage, project }) => {
    await writeFile(
      join(project, ".orvlet", "agents", "docs.md"),
      "---\nname: docs\ndescription: Docs\ntools: Read, Grep\n---\nWrite docs.\n",
    );
    const parent = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_parent",
      requestedId: "custom:docs",
      resume: false,
      workingDirectory: project,
    });
    assert.ok(parent);
    assert.deepEqual(await inheritSessionAgentProfile(cli, "sess_parent", "sess_fork"), parent);
    // The fork's runtime starts as a resume without a requested profile.
    const fork = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: storage,
      sessionId: "sess_fork",
      requestedId: undefined,
      resume: true,
      workingDirectory: project,
    });
    assert.deepEqual(fork, parent);
    // A parent without a profile gives a fork without one.
    assert.equal(await inheritSessionAgentProfile(cli, "sess_plain", "sess_plain_fork"), null);
    assert.equal(await readSessionAgentProfile(cli, "sess_plain_fork"), null);
  });
});

test("only servers the Host supplies as built-in are marked built-in, never same-named configured ones", async () => {
  await withRoots(async ({ cli, project }) => {
    const userServer = { type: "stdio", command: "/usr/bin/true" };
    const hostAppleData = { type: "stdio", command: "/opt/orvlet/apple-data-mcp" };
    const resolved = resolveAppRuntimeConfig({
      cliStorageRoot: cli,
      configResult: {
        config: {
          permission: { mode: "build" },
          skills: {},
          toolConcurrency: {},
          modelAnomalyGuard: {},
          mcp: { servers: { node_repl: userServer, apple_data: userServer, "computer-use": userServer } },
          features: { mcp: true, subagent: false, memory: false },
          hooks: { enabled: false, events: {}, maxOutputBytes: 1, timeoutMs: 1 },
          memory: { use: false },
        },
        sources: { user: {} },
      } as never,
      options: {
        providerRegistry: undefined,
        resume: true,
        runtimeConfig: { workingDirectory: project },
      } as never,
      builtInMcpServers: { apple_data: hostAppleData } as never,
      subagentOutputRootDir: join(cli, "agents-out"),
      workingDirectory: project,
    });
    assert.deepEqual(resolved.runtimeConfig.mcp?.builtInServerNames, ["apple_data"]);
    // The Host's server replaces the configured one of the same name.
    assert.equal(resolved.runtimeConfig.mcp?.servers?.apple_data, hostAppleData);
  });
});

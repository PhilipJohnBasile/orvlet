import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCheckScript, runScriptOnRunner } from "@orvlet/shared/node/runner-environments";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import {
  createRunnerEnvironmentManagementService,
  runnerEnvironmentOperations,
  withRunnerEnvironmentOperations,
} from "../src/environments/runnerEnvironmentManagement.row944.js";
import { sshdAvailable, startTestSshd } from "../../../tests/support/unprivilegedSshd.js";

test("runner profile CRUD validates names and refuses stale identity mutations", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-service-row944-"));
  try {
    const service = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home } });
    const profile = { name: "build", host: "runner", directory: "~/work" };
    const created = await service.saveRunnerEnvironment({ environment: profile });
    assert.equal(created.identity, "ssh://runner/~/work");
    assert.equal(created.provision, null);
    await assert.rejects(
      service.saveRunnerEnvironment({ environment: profile }),
      /already exists/u,
    );
    await assert.rejects(
      service.saveRunnerEnvironment({ environment: { ...profile, env: { API_KEY: "must-not-save" } } }),
      /Keep secrets on the runner/u,
    );

    const changed = await service.saveRunnerEnvironment({
      environment: { ...profile, directory: "~/new-work" },
      replace: true,
      expectedIdentity: "ssh://runner/~/work",
    });
    assert.equal(changed.identity, "ssh://runner/~/new-work");
    await assert.rejects(
      service.removeRunnerEnvironment({ name: "build", expectedIdentity: "ssh://runner/~/work" }),
      /changed while Settings was open/u,
    );
    await service.removeRunnerEnvironment({ name: "build", expectedIdentity: changed.identity });
    assert.deepEqual(await service.listRunnerEnvironments(), []);

    const profilePath = join(home, ".orvlet", "cli", "runner-environments.json");
    const stored = await readFile(profilePath, "utf8");
    assert.match(stored, /"environments": \[\]/u);
    assert.doesNotMatch(stored, /must-not-save/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("row 1668: codeMode and nodeCommand are saved through the Host validator; off removes the key", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-code-mode-row1668-"));
  try {
    const service = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home } });
    const profilePath = join(home, ".orvlet", "cli", "runner-environments.json");
    const base = { name: "box", host: "runner", directory: "~/work" };
    const created = await service.saveRunnerEnvironment({ environment: base });
    const on = await service.saveRunnerEnvironment({
      environment: { ...base, codeMode: true, nodeCommand: "/opt/node22/bin/node" },
      replace: true,
      expectedIdentity: created.identity,
    });
    assert.equal(on.environment.codeMode, true);
    assert.deepEqual(JSON.parse(await readFile(profilePath, "utf8")).environments, [
      { ...base, codeMode: true, nodeCommand: "/opt/node22/bin/node" },
    ]);
    const before = await readFile(profilePath, "utf8");
    await assert.rejects(
      service.saveRunnerEnvironment({ environment: { ...base, codeMode: true, nodeCommand: "node; touch /tmp/x" }, replace: true, expectedIdentity: on.identity }),
      /nodeCommand: Use a command without shell special characters/u,
    );
    await assert.rejects(
      service.saveRunnerEnvironment({ environment: { ...base, codeMode: "yes" } as never, replace: true, expectedIdentity: on.identity }),
      /codeMode/u,
    );
    assert.equal(await readFile(profilePath, "utf8"), before, "a refused save writes nothing");
    await service.saveRunnerEnvironment({ environment: { ...base, nodeCommand: "/opt/node22/bin/node" }, replace: true, expectedIdentity: on.identity });
    const off = JSON.parse(await readFile(profilePath, "utf8")).environments[0];
    assert.equal("codeMode" in off, false, "switching off removes the key");
    assert.equal(off.nodeCommand, "/opt/node22/bin/node");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a runner busy in another process is refused with a clear message, not a lock path", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-busy-row944-"));
  try {
    const sshMarker = join(home, "ssh-started");
    const fakeSsh = join(home, "fake-ssh");
    await writeFile(fakeSsh, `#!/bin/sh\ntouch '${sshMarker}'\nexit 0\n`, { mode: 0o755 });
    const service = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home }, sshProgram: fakeSsh });
    const saved = await service.saveRunnerEnvironment({ environment: { name: "alpha", host: "runner", directory: "~/work" } });
    // Another process (for example `orvlet env provision alpha`) holds alpha's operation lock.
    const lock = join(home, ".orvlet", "cli", "runner-environments.json.alpha.operation.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "owner-other.json"), `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other" })}\n`);
    const refused = await service.checkRunnerEnvironment({ name: "alpha", expectedIdentity: saved.identity }).then(
      () => assert.fail("the check must not run while another process holds the runner"),
      (error: unknown) => error as Error,
    );
    assert.equal(
      refused.message,
      "Runner environment alpha is busy with another check, provision or edit (for example from orvlet env). Try again when it finishes.",
    );
    assert.equal(existsSync(sshMarker), false, "no ssh started while the runner was busy");
    await rm(lock, { recursive: true, force: true });
    const result = await service.checkRunnerEnvironment({ name: "alpha", expectedIdentity: saved.identity });
    assert.equal(result.exitCode, 0);
    assert.equal(existsSync(sshMarker), true, "once the other process finishes, the check runs");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("concurrent UI profile saves preserve both environments", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-concurrent-row944-"));
  try {
    const service = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home } });
    await Promise.all([
      service.saveRunnerEnvironment({ environment: { name: "build", host: "runner-a", directory: "~/a" } }),
      service.saveRunnerEnvironment({ environment: { name: "test", host: "runner-b", directory: "~/b" } }),
    ]);
    assert.deepEqual(
      (await service.listRunnerEnvironments()).map(({ environment }) => environment.name).sort(),
      ["build", "test"],
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("check and provision use real strict SSH, run setup and record only the matching identity", { skip: !sshdAvailable }, async () => {
  const sshd = await startTestSshd();
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-ssh-row944-"));
  const knownHosts = join(sshd.dir, "known_hosts");
  const sshConfig = join(sshd.dir, "ssh_config");
  try {
    await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
    await writeFile(
      sshConfig,
      [
        "Host runner",
        "  HostName 127.0.0.1",
        `  Port ${sshd.port}`,
        `  User ${process.env.USER ?? process.env.LOGNAME}`,
        `  IdentityFile ${sshd.clientKey}`,
        "  IdentitiesOnly yes",
        "  IdentityAgent none",
        `  UserKnownHostsFile ${knownHosts}`,
        "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes",
        "  UpdateHostKeys no",
        "  LogLevel ERROR",
        "",
      ].join("\n"),
    );
    const env = { ...process.env, HOME: home };
    delete env.SSH_AUTH_SOCK;
    const service = createRunnerEnvironmentManagementService({ env });
    const saved = await service.saveRunnerEnvironment({
      environment: {
        name: "build",
        host: "runner",
        directory: "~/work/app",
        sshConfigFile: sshConfig,
        setup: 'printf "ready\\n" > setup-result.txt\nprintf "provision output\\n"',
      },
    });

    const before = await service.checkRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.equal(before.exitCode, 0, before.stderr);
    assert.match(before.stdout, /folder=missing/u);

    const provisioned = await service.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.equal(provisioned.exitCode, 0, provisioned.stderr);
    assert.match(provisioned.stdout, /provision output/u);
    const current = await service.listRunnerEnvironments();
    assert.equal(current[0]!.provision?.identity, saved.identity);
    assert.equal(current[0]!.provision?.exitCode, 0);
    assert.equal(await readFile(join(sshd.home, "work", "app", "setup-result.txt"), "utf8"), "ready\n");

    const profile = (await service.listRunnerEnvironments())[0]!.environment;
    const checkAfter = await runScriptOnRunner(profile, buildCheckScript(profile), { env });
    assert.match(checkAfter.stdout, /folder=exists/u);

    const alternateKnownHosts = join(sshd.dir, "empty_known_hosts");
    await writeFile(alternateKnownHosts, "");
    const strangerConfig = join(sshd.dir, "stranger_config");
    await writeFile(
      strangerConfig,
      (await readFile(sshConfig, "utf8"))
        .replace(`UserKnownHostsFile ${knownHosts}`, `UserKnownHostsFile ${alternateKnownHosts}`)
        .replace("StrictHostKeyChecking yes", "StrictHostKeyChecking no\n  ForwardAgent yes\n  PermitLocalCommand yes\n  LocalCommand touch " + join(sshd.dir, "local-command-ran")),
    );
    const unknownKey = await service.saveRunnerEnvironment({
      environment: { ...profile, name: "unknown-key", sshConfigFile: strangerConfig },
    });
    const rejected = await service.checkRunnerEnvironment({
      name: "unknown-key",
      expectedIdentity: unknownKey.identity,
    });
    assert.equal(rejected.exitCode, 255);
    assert.match(rejected.stderr, /Host key verification failed/u);
    const rejectedProvision = await service.provisionRunnerEnvironment({
      name: "unknown-key",
      expectedIdentity: unknownKey.identity,
    });
    assert.equal(rejectedProvision.exitCode, 255);
    assert.equal((await service.listRunnerEnvironments()).find(({ environment }) => environment.name === "unknown-key")?.provision, null);
    await assert.rejects(readFile(join(sshd.dir, "local-command-ran")));
    assert.deepEqual(await readFile(alternateKnownHosts, "utf8"), "");
  } finally {
    await sshd.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("malformed runner requests are refused before any file is written or ssh starts", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-requests-row944-"));
  try {
    const marker = join(home, "ssh-started");
    const fakeSsh = join(home, "fake-ssh");
    await writeFile(fakeSsh, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
    const service = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home }, sshProgram: fakeSsh });
    const loose = service as unknown as Record<string, (request: unknown) => Promise<unknown>>;
    await assert.rejects(loose.saveRunnerEnvironment!({ environment: "build" }), /request is not valid/u);
    await assert.rejects(
      loose.saveRunnerEnvironment!({ environment: { name: "build", host: "runner", directory: "~/w" }, unexpected: true }),
      /request is not valid/u,
    );
    await assert.rejects(loose.saveRunnerEnvironment!({ environment: { name: "build", host: "-oProxyCommand=x", directory: "~/w" } }), /host/u);
    await assert.rejects(loose.removeRunnerEnvironment!({ name: 5, expectedIdentity: "ssh://runner/~/w" }), /request is not valid/u);
    await assert.rejects(loose.checkRunnerEnvironment!({ name: "build" }), /request is not valid/u);
    await assert.rejects(loose.provisionRunnerEnvironment!(null), /request is not valid/u);
    assert.equal(existsSync(join(home, ".orvlet", "cli", "runner-environments.json")), false, "nothing was written");
    assert.equal(existsSync(marker), false, "no ssh process was started");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("IEnvironmentService carries the runner operations; a remote Host refuses them", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-env-service-row944-"));
  try {
    const runnerEnvironments = createRunnerEnvironmentManagementService({ env: { ...process.env, HOME: home } });
    const local = withRunnerEnvironmentOperations(
      createEnvironmentService({
        records: createMemoryProjectEnvironmentRecordStore(),
        folderTrust: { isAutomationAllowed: async () => false },
      }),
      runnerEnvironments,
    );
    const saved = await local.saveRunnerEnvironment({ environment: { name: "build", host: "runner", directory: "~/work" } });
    assert.equal(saved.identity, "ssh://runner/~/work");
    assert.deepEqual((await local.listRunnerEnvironments()).map(({ identity }) => identity), ["ssh://runner/~/work"]);
    await local.removeRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.deepEqual(await local.listRunnerEnvironments(), []);
    local.disposeAll();

    const remote = withRunnerEnvironmentOperations(
      createEnvironmentService({
        records: createMemoryProjectEnvironmentRecordStore(),
        folderTrust: { isAutomationAllowed: async () => false },
      }),
      null,
    );
    await assert.rejects(remote.listRunnerEnvironments(), /managed by the Local Host on this Mac/u);
    await assert.rejects(
      remote.saveRunnerEnvironment({ environment: { name: "build", host: "runner", directory: "~/work" } }),
      /managed by the Local Host on this Mac/u,
    );
    remote.disposeAll();
    const refused = runnerEnvironmentOperations(null);
    await assert.rejects(refused.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity }), /Local Host/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("provision clones a repository, a second provision keeps it, and a non-empty folder is refused", { skip: !sshdAvailable }, async () => {
  const sshd = await startTestSshd();
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-clone-row944-"));
  const knownHosts = join(sshd.dir, "known_hosts");
  const sshConfig = join(sshd.dir, "ssh_config");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
    });
  try {
    await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
    await writeFile(
      sshConfig,
      [
        "Host runner",
        "  HostName 127.0.0.1",
        `  Port ${sshd.port}`,
        `  User ${process.env.USER ?? process.env.LOGNAME}`,
        `  IdentityFile ${sshd.clientKey}`,
        "  IdentitiesOnly yes",
        "  IdentityAgent none",
        `  UserKnownHostsFile ${knownHosts}`,
        "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes",
        "  UpdateHostKeys no",
        "  LogLevel ERROR",
        "",
      ].join("\n"),
    );
    // A repository that exists on the runner (the runner is this Mac).
    const origin = join(sshd.dir, "origin");
    await mkdir(origin, { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    await writeFile(join(origin, "README.md"), "hello from origin\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "-q", "-m", "first");

    const env = { ...process.env, HOME: home };
    delete env.SSH_AUTH_SOCK;
    const service = createRunnerEnvironmentManagementService({ env });
    const saved = await service.saveRunnerEnvironment({
      environment: {
        name: "app",
        host: "runner",
        directory: "~/runners/app",
        sshConfigFile: sshConfig,
        repository: origin,
        ref: "main",
        env: { SETUP_MARK: "hello" },
        setup: 'echo "setup $SETUP_MARK" > setup-ran.txt\necho setup-output',
      },
    });
    const first = await service.provisionRunnerEnvironment({ name: "app", expectedIdentity: saved.identity });
    assert.equal(first.exitCode, 0, first.stderr);
    assert.match(first.stdout, /setup-output/u);
    const folder = join(sshd.home, "runners", "app");
    assert.equal(await readFile(join(folder, "README.md"), "utf8"), "hello from origin\n");
    assert.equal(await readFile(join(folder, "setup-ran.txt"), "utf8"), "setup hello\n");
    const receipt = (await service.listRunnerEnvironments())[0]!.provision;
    assert.equal(receipt?.identity, saved.identity);
    assert.equal(receipt?.exitCode, 0);
    assert.match(receipt?.setupSha256 ?? "", /^[0-9a-f]{64}$/u);

    const second = await service.provisionRunnerEnvironment({ name: "app", expectedIdentity: saved.identity });
    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /already a Git repository; it is left as it is/u);
    assert.equal(git(folder, "rev-list", "--count", "HEAD").trim(), "1");

    await mkdir(join(sshd.home, "busy"), { recursive: true });
    await writeFile(join(sshd.home, "busy", "keep.txt"), "mine\n");
    const busy = await service.saveRunnerEnvironment({
      environment: { name: "busy", host: "runner", directory: "~/busy", sshConfigFile: sshConfig, repository: origin },
    });
    const refused = await service.provisionRunnerEnvironment({ name: "busy", expectedIdentity: busy.identity });
    assert.equal(refused.exitCode, 96);
    assert.match(refused.stderr, /not empty and not a Git repository; nothing was cloned/u);
    assert.equal(existsSync(join(sshd.home, "busy", "README.md")), false);
    assert.equal(await readFile(join(sshd.home, "busy", "keep.txt"), "utf8"), "mine\n");

    await service.removeRunnerEnvironment({ name: "app", expectedIdentity: saved.identity });
    assert.deepEqual((await service.listRunnerEnvironments()).map(({ environment }) => environment.name), ["busy"]);
    assert.equal(await readFile(join(folder, "README.md"), "utf8"), "hello from origin\n", "removing a profile leaves the runner alone");
  } finally {
    await sshd.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("an unreachable runner's provision keeps the prior receipt, a lost folder is provisioned again, and a profile changed elsewhere is refused", { skip: !sshdAvailable }, async () => {
  const sshd = await startTestSshd();
  const home = await mkdtemp(join(tmpdir(), "orvlet-runner-recover-row944-"));
  const knownHosts = join(sshd.dir, "known_hosts");
  const sshConfig = join(sshd.dir, "ssh_config");
  try {
    await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
    await writeFile(
      sshConfig,
      [
        "Host runner",
        "  HostName 127.0.0.1",
        `  Port ${sshd.port}`,
        `  User ${process.env.USER ?? process.env.LOGNAME}`,
        `  IdentityFile ${sshd.clientKey}`,
        "  IdentitiesOnly yes",
        "  IdentityAgent none",
        `  UserKnownHostsFile ${knownHosts}`,
        "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes",
        "  UpdateHostKeys no",
        "  LogLevel ERROR",
        "",
      ].join("\n"),
    );
    const env = { ...process.env, HOME: home };
    delete env.SSH_AUTH_SOCK;
    let clock = Date.parse("2026-10-13T10:00:00.000Z");
    const service = createRunnerEnvironmentManagementService({ env, now: () => new Date((clock += 1_000)) });
    const saved = await service.saveRunnerEnvironment({
      environment: { name: "build", host: "runner", directory: "~/work/app", sshConfigFile: sshConfig, setup: 'printf "ready\\n" > setup-result.txt' },
    });
    const folder = join(sshd.home, "work", "app");
    const first = await service.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.equal(first.exitCode, 0, first.stderr);
    const receiptBefore = (await service.listRunnerEnvironments())[0]!.provision;
    assert.equal(receiptBefore?.provisionedAt, "2026-10-13T10:00:01.000Z");

    // Failure handling: the runner is unreachable. The connection fails (255) and no receipt changes.
    await sshd.pause();
    const outage = await service.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.equal(outage.exitCode, 255);
    assert.match(outage.stderr, /Connection refused|connect to host/iu, outage.stderr);
    assert.deepEqual((await service.listRunnerEnvironments())[0]!.provision, receiptBefore);
    const stateFile = JSON.parse(await readFile(join(home, ".orvlet", "cli", "environments-state.json"), "utf8"));
    assert.equal(stateFile.build.provisionedAt, receiptBefore?.provisionedAt);
    await sshd.resume();

    // Recovery: the folder on the runner is lost; a check reports it and a provision restores it.
    await rm(folder, { recursive: true, force: true });
    const lost = await service.checkRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.match(lost.stdout, /folder=missing/u);
    const recovered = await service.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity });
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    assert.equal(await readFile(join(folder, "setup-result.txt"), "utf8"), "ready\n");
    const receiptAfter = (await service.listRunnerEnvironments())[0]!.provision;
    assert.equal(receiptAfter?.identity, saved.identity);
    assert.ok(receiptAfter!.provisionedAt > receiptBefore!.provisionedAt);

    // Identity: another process moves the runner's folder. The identity Settings saw no longer
    // matches, so check and provision are refused without a connection, and the earlier receipt is
    // not shown for the moved runner until the identity matches again.
    const paths = { file: join(home, ".orvlet", "cli", "runner-environments.json") };
    const { updateRunnerEnvironments } = await import("@orvlet/shared/node/runner-environments");
    await updateRunnerEnvironments(paths.file, (current) => ({
      environments: current.map((candidate) => ({ ...candidate, directory: "~/work/moved" })),
      result: undefined,
    }));
    const connectionsBefore = (sshd.log().match(/Accepted publickey/gu) ?? []).length;
    await assert.rejects(
      service.checkRunnerEnvironment({ name: "build", expectedIdentity: saved.identity }),
      /changed while Settings was open/u,
    );
    await assert.rejects(
      service.provisionRunnerEnvironment({ name: "build", expectedIdentity: saved.identity }),
      /changed while Settings was open/u,
    );
    assert.equal((sshd.log().match(/Accepted publickey/gu) ?? []).length, connectionsBefore, "no connection for a stale identity");
    const movedSummary = (await service.listRunnerEnvironments())[0]!;
    assert.equal(movedSummary.identity, "ssh://runner/~/work/moved");
    assert.equal(movedSummary.provision, null);
    await updateRunnerEnvironments(paths.file, (current) => ({
      environments: current.map((candidate) => ({ ...candidate, directory: "~/work/app" })),
      result: undefined,
    }));
    assert.deepEqual((await service.listRunnerEnvironments())[0]!.provision, receiptAfter);
  } finally {
    await sshd.stop();
    await rm(home, { recursive: true, force: true });
  }
});

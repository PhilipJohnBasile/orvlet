// specs/repository-clone-and-discovery.md "Clone": URL validation (injection cases included),
// destination checks, progress parsing, and a real clone of a scratch bare repository through the
// test-only file override. Nothing touches the network.
// Run: pnpm exec tsx --test packages/services/test/repositoryClone.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import {
  deriveCloneFolderName,
  isSshRefusal,
  parseCloneProgressLine,
  sshCloneUrlToHttps,
  redactCloneOutputLine,
  validateCloneUrl,
  type CloneStatus,
} from "@orvlet/shared";
import {
  buildCloneArgs,
  checkCloneDestination,
  createRepositoryCloneService,
} from "../src/git/repositoryClone.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-clone-test-"));
  roots.push(root);
  return root;
}

test("accepted URL forms", () => {
  for (const [url, kind, name] of [
    ["https://github.com/org/repo.git", "https", "repo"],
    ["https://example.com:8443/group/sub/project", "https", "project"],
    ["ssh://git@example.com/org/repo.git", "ssh", "repo"],
    ["ssh://git@example.com:2222/org/repo.git", "ssh", "repo"],
    ["ssh://example.com/repo", "ssh", "repo"],
    ["git@github.com:org/repo.git", "scp", "repo"],
    ["deploy@host.example:path/to/my repo".replace(" ", "_"), "scp", "my_repo"],
  ] as const) {
    const result = validateCloneUrl(url);
    assert.ok(result.ok, `${url} should be accepted: ${result.ok ? "" : result.reason}`);
    assert.equal(result.kind, kind);
    assert.equal(result.repositoryName, name);
  }
});

test("refused URLs, including transport and option injection", () => {
  const refused: Array<[string, RegExp]> = [
    ["", /Enter a repository URL/],
    ["file:///tmp/repo.git", /file: scheme is not allowed/],
    ["FILE:///etc", /file: scheme/],
    ["/tmp/repo.git", /Use an https URL/],
    ["./repo", /Use an https URL/],
    ["ext::sh -c touch% /tmp/pwned", /spaces|transport helpers/],
    ["ext::sh", /transport helpers/],
    ["fd::17", /transport helpers/],
    ["git://example.com/repo.git", /git: scheme is not allowed/],
    ["http://example.com/repo.git", /http: scheme is not allowed/],
    ["ftp://example.com/repo.git", /ftp: scheme/],
    ["--upload-pack=touch /tmp/pwned", /cannot start with/],
    ["-uevil", /cannot start with/],
    ["--config=core.sshCommand=evil", /cannot start with/],
    ["git@host:--upload-pack=evil", /cannot start with/],
    ["-oProxyCommand=evil@host:repo", /cannot start with/],
    ["https://github.com/org/repo.git --upload-pack=evil", /spaces/],
    ["https://github.com/org/re\npo", /control characters/],
    ["https://github.com/org/re\u0000po", /control characters/],
    ["https://github.com\\org\\repo", /backslash/],
    ["https://user:secret@github.com/org/repo.git", /password/],
    ["https://ghp_token@github.com/org/repo.git", /user name or token/],
    ["ssh://git:secret@example.com/repo.git", /password/],
    ["https://-evil.example/repo.git", /valid host/],
    ["ssh://-oProxyCommand=evil/repo", /valid host|not valid/],
    // An option-looking ssh user name (Git's own check is the only other barrier).
    ["ssh://-oProxyCommand=touch%20pwned@example.com/repo.git", /user name is not valid/],
    ["ssh://%2DoProxyCommand=evil@example.com/repo.git", /user name is not valid/],
    ["host:repo.git", /Use user@host:path/],
    ["C:repo", /Use user@host:path/],
    ["git@-evil:repo", /valid host/],
    ["https://github.com/", /does not name a repository/],
    ["https://github.com/org/..", /does not name a repository/],
    [`https://github.com/${"a".repeat(2100)}`, /too long/],
  ];
  for (const [url, reason] of refused) {
    const result = validateCloneUrl(url);
    assert.equal(result.ok, false, `${JSON.stringify(url)} must be refused`);
    if (!result.ok) assert.match(result.reason, reason, JSON.stringify(url));
  }
});

test("folder names, progress parsing and redaction", () => {
  assert.equal(deriveCloneFolderName("/org/My%20Repo.git"), "My-Repo");
  assert.equal(deriveCloneFolderName("/org/-dash"), null);
  assert.equal(deriveCloneFolderName("/"), null);
  assert.deepEqual(parseCloneProgressLine("Receiving objects:  45% (45/100), 1.2 MiB | 3 MiB/s"), {
    phase: "receiving",
    percent: 45,
  });
  assert.deepEqual(parseCloneProgressLine("remote: Compressing objects: 100% (3/3), done."), {
    phase: "compressing",
    percent: 100,
  });
  assert.deepEqual(parseCloneProgressLine("Resolving deltas: 12% (1/8)"), { phase: "resolving", percent: 12 });
  assert.equal(parseCloneProgressLine("Cloning into 'repo'..."), null);
  assert.equal(
    redactCloneOutputLine("fatal: unable to access 'https://user:pw@host/r.git/'"),
    "fatal: unable to access 'https://***@host/r.git/'",
  );
});

test("git argv ends options before the URL and restricts protocols", () => {
  const args = buildCloneArgs("git@github.com:org/repo.git", "/tmp/x/repo", false);
  assert.deepEqual(args.slice(-3), ["--", "git@github.com:org/repo.git", "/tmp/x/repo"]);
  assert.ok(args.includes("protocol.allow=never"));
  assert.ok(args.includes("--no-recurse-submodules"));
  assert.ok(!args.join(" ").includes("protocol.file.allow"));
});

test("destination checks", async () => {
  const root = await scratch();
  assert.match((await checkCloneDestination("relative/path")).ok ? "" : "absolute", /absolute/);
  const optionLike = await checkCloneDestination("--upload-pack=evil");
  assert.equal(optionLike.ok, false);
  const noParent = await checkCloneDestination(join(root, "missing", "repo"));
  assert.equal(noParent.ok, false);
  await mkdir(join(root, "full"));
  await writeFile(join(root, "full", "file.txt"), "x");
  const full = await checkCloneDestination(join(root, "full"));
  assert.ok(!full.ok && /not empty/.test(full.reason));
  await mkdir(join(root, "empty"));
  assert.equal((await checkCloneDestination(join(root, "empty"))).ok, true);
  assert.equal((await checkCloneDestination(join(root, "new"))).ok, true);
});

async function makeBareRepository(root: string): Promise<string> {
  const work = join(root, "source");
  await mkdir(work);
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: work, env: GIT_ENV });
  for (let index = 0; index < 20; index += 1) {
    await writeFile(join(work, `file-${index}.txt`), `content ${index}\n`.repeat(200));
  }
  await execFileAsync("git", ["add", "."], { cwd: work, env: GIT_ENV });
  await execFileAsync("git", ["commit", "-q", "-m", "initial"], { cwd: work, env: GIT_ENV });
  const bare = join(root, "origin.git");
  await execFileAsync("git", ["clone", "-q", "--bare", work, bare], { env: GIT_ENV });
  return bare;
}

async function waitForClone(
  service: ReturnType<typeof createRepositoryCloneService>,
  cloneId: string,
): Promise<{ final: CloneStatus; seen: CloneStatus[] }> {
  const seen: CloneStatus[] = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await service.getCloneStatus({ cloneId });
    assert.ok(status);
    seen.push(status);
    if (status.state !== "running") return { final: status, seen };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("clone did not finish");
}

test("the production service refuses a local path and file: URLs", async () => {
  const root = await scratch();
  const bare = await makeBareRepository(root);
  const service = createRepositoryCloneService();
  const local = await service.cloneRepository({ url: bare, destination: join(root, "out1") });
  assert.equal(local.ok, false);
  const fileUrl = await service.cloneRepository({ url: `file://${bare}`, destination: join(root, "out2") });
  assert.equal(fileUrl.ok, false);
  await assert.rejects(stat(join(root, "out1")));
});

test("a real clone of a scratch bare repository (test-only file override)", async () => {
  const root = await scratch();
  const bare = await makeBareRepository(root);
  const service = createRepositoryCloneService({ allowFileProtocolForTesting: true });
  const destination = join(root, "clones", "origin");
  await mkdir(join(root, "clones"));
  const started = await service.cloneRepository({ url: bare, destination });
  assert.ok(started.ok, started.ok ? "" : started.reason);
  const { final } = await waitForClone(service, started.cloneId);
  assert.equal(final.state, "succeeded", final.error);
  assert.equal(final.percent, 100);
  const files = await readdir(destination);
  assert.ok(files.includes("file-0.txt") && files.includes(".git"));
  const { stdout } = await execFileAsync("git", ["log", "-1", "--format=%s"], { cwd: destination });
  assert.equal(stdout.trim(), "initial");

  // Cloning into the same, now non-empty, folder is refused before Git runs.
  const again = await service.cloneRepository({ url: bare, destination });
  assert.ok(!again.ok && /not empty/.test(again.reason));
});

test("a failed clone removes the folder it created", async () => {
  const root = await scratch();
  const service = createRepositoryCloneService({ allowFileProtocolForTesting: true });
  const destination = join(root, "broken");
  const started = await service.cloneRepository({ url: join(root, "does-not-exist.git"), destination });
  assert.ok(started.ok);
  const { final } = await waitForClone(service, started.cloneId);
  assert.equal(final.state, "failed");
  assert.ok(final.error && final.error.length > 0);
  await assert.rejects(stat(destination), "the created folder was removed");
});

test("cancel stops Git and removes the created folder", async () => {
  const root = await scratch();
  const bare = await makeBareRepository(root);
  const service = createRepositoryCloneService({ allowFileProtocolForTesting: true });
  const destination = join(root, "cancelled");
  const started = await service.cloneRepository({ url: bare, destination });
  assert.ok(started.ok);
  await service.cancelClone({ cloneId: started.cloneId });
  const { final } = await waitForClone(service, started.cloneId);
  // A tiny local clone can finish before the signal lands; both outcomes must leave a consistent folder.
  if (final.state === "cancelled") {
    await assert.rejects(stat(destination));
  } else {
    assert.equal(final.state, "succeeded");
  }
});

test("sshCloneUrlToHttps and isSshRefusal (row 3037)", () => {
  assert.equal(sshCloneUrlToHttps("git@github.com:org/repo.git"), "https://github.com/org/repo.git");
  assert.equal(sshCloneUrlToHttps("ssh://git@example.com:2222/org/repo.git"), "https://example.com/org/repo.git");
  assert.equal(sshCloneUrlToHttps("https://github.com/org/repo.git"), null);
  assert.ok(isSshRefusal("git@github.com: Permission denied (publickey)."));
  assert.ok(isSshRefusal("Host key verification failed."));
  assert.ok(!isSshRefusal("ssh: Could not resolve hostname nowhere: nodename nor servname provided"));
});

test("a refused SSH key falls back to HTTPS once and says so; without the option it just fails (row 3037)", async () => {
  const root = await scratch();
  const bare = await makeBareRepository(root);
  const refuse = join(root, "refuse-ssh.sh");
  await writeFile(refuse, '#!/bin/sh\necho "git@example.invalid: Permission denied (publickey)." >&2\nexit 255\n', { mode: 0o755 });
  const previous = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = refuse;
  const seenUrls: string[] = [];
  try {
    const service = createRepositoryCloneService({
      allowFileProtocolForTesting: true,
      httpsFallbackSourceForTesting: (httpsUrl) => {
        seenUrls.push(httpsUrl);
        return bare;
      },
    });
    // Control: the same SSH refusal with the fallback off is a plain failure and no HTTPS attempt happens.
    const off = await service.cloneRepository({ url: "git@example.invalid:org/repo.git", destination: join(root, "off") });
    assert.ok(off.ok);
    const offResult = await waitForClone(service, off.cloneId);
    assert.equal(offResult.final.state, "failed");
    assert.match(offResult.final.error ?? "", /Permission denied/u);
    assert.equal(offResult.final.fellBackToHttps, undefined);
    assert.deepEqual(seenUrls, []);
    await assert.rejects(stat(join(root, "off")));

    const destination = join(root, "on");
    const on = await service.cloneRepository({ url: "git@example.invalid:org/repo.git", destination, allowHttpsFallback: true });
    assert.ok(on.ok);
    const onResult = await waitForClone(service, on.cloneId);
    assert.equal(onResult.final.state, "succeeded", onResult.final.error);
    assert.equal(onResult.final.fellBackToHttps, true);
    assert.deepEqual(seenUrls, ["https://example.invalid/org/repo.git"]);
    assert.ok((await readdir(destination)).includes("file-0.txt"));
  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = previous;
  }
});

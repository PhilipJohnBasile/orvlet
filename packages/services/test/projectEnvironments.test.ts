import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EnvironmentRunOutputChunk, EnvironmentRunSnapshot } from "@orvlet/shared";
import {
  detectDevServerCandidates,
  inferPackageScriptFramework,
  parseProcfile,
} from "../src/devserver/devServerDetection.js";
import { DevServerManager } from "../src/devserver/devServerManager.js";
import { extractListeningUrl, probeLocalPort } from "../src/devserver/devServerUrl.js";
import { parseEnvironmentFile } from "../src/environments/environmentFile.js";
import { EnvironmentProcessRunner } from "../src/environments/environmentProcessRunner.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import {
  createMemoryProjectEnvironmentRecordStore,
  createProjectEnvironmentRecordStore,
} from "../src/environments/environmentTrustStore.js";

const NODE = JSON.stringify(process.execPath);

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `orvlet-env-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
}

function createTestService(t: test.TestContext) {
  const runner = new EnvironmentProcessRunner();
  const secrets = new Map<string, string>();
  const service = createEnvironmentService({
    records: createMemoryProjectEnvironmentRecordStore(),
    folderTrust: { isAutomationAllowed: async () => true },
    runner,
    devServers: new DevServerManager(runner, undefined, { intervalMs: 100, limitMs: 10_000 }),
    secrets: {
      load: async (key) => secrets.get(key) ?? null,
      save: async (key, value) => void secrets.set(key, value),
      delete: async (key) => void secrets.delete(key),
    },
  });
  t.after(() => service.disposeAllAndWait());
  return { service, runner, secrets };
}

async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

const FAKE_SERVER = `
import { createServer } from "node:http";
const server = createServer((_req, res) => res.end("ok"));
const quiet = process.argv.includes("--quiet");
const port = Number(process.env.FIXED_PORT ?? 0);
server.listen(port, "127.0.0.1", () => {
  if (!quiet) console.log("\\u001b[32m  VITE ready\\u001b[39m  Local:   http://localhost:" + server.address().port + "/");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

test("environment file: a complete file parses into a definition", () => {
  const result = parseEnvironmentFile(`
version = 1
name = "Web"
[setup]
script = "pnpm install"
timeout_seconds = 60
[cleanup]
script = "rm -rf .cache"
[env]
NODE_ENV = "development"
[secrets]
API_TOKEN = "web-api-token"
[[actions]]
name = "Run tests"
command = "pnpm test"
icon = "test"
shortcut = 1
[[servers]]
name = "Web"
command = "pnpm dev"
cwd = "apps/web"
port = 5173
`);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.definition.setup?.timeoutSeconds, 60);
  assert.equal(result.definition.cleanup?.timeoutSeconds, 1800);
  assert.deepEqual(result.definition.actions, [
    { id: "run-tests", name: "Run tests", command: "pnpm test", icon: "test", shortcut: 1 },
  ]);
  assert.deepEqual(result.definition.servers[0], {
    id: "web",
    name: "Web",
    command: "pnpm dev",
    cwd: "apps/web",
    port: 5173,
  });
  assert.deepEqual(result.definition.secrets, { API_TOKEN: "web-api-token" });
});

test("environment file: invalid files report every issue", () => {
  const cases: Array<[string, RegExp]> = [
    ["version = 1\n[setup\nscript='x'", /TOML syntax error/],
    ["version = 2", /version/],
    ["version = 1\nunknown = true", /unknown|Unrecognized/i],
    [
      "version = 1\n[[actions]]\nname='A'\ncommand='a'\nshortcut=1\n[[actions]]\nname='B'\ncommand='b'\nshortcut=1",
      /shortcut: is already used/,
    ],
    ["version = 1\n[[actions]]\nname='A'\ncommand='a'\nshortcut=10", /shortcut/],
    ["version = 1\n[env]\nORVLET_PROJECT_PATH='x'", /reserved ORVLET_ prefix/],
    ["version = 1\n[[servers]]\nname='W'\ncommand='w'\ncwd='../outside'", /project-relative/],
    ["version = 1\n[env]\nTOKEN='a'\n[secrets]\nTOKEN='name'", /also declared in \[env\]/],
    ["version = 1\n[secrets]\nTOKEN='bad name!'", /must name a credential/],
    ["version = 1\n[[actions]]\nname='A'\ncommand='   '", /must not be empty/],
  ];
  for (const [content, expected] of cases) {
    const result = parseEnvironmentFile(content);
    assert.equal(result.ok, false, content);
    if (!result.ok) assert.match(result.issues.join("\n"), expected, content);
  }
});

// ---------------------------------------------------------------------------------------------
// Detection and URL parsing
// ---------------------------------------------------------------------------------------------

test("dev-server detection: vite, next, django, rails, procfile and environment servers", async (t) => {
  const vite = await tempDir(t, "vite");
  await writeFiles(vite, {
    "package.json": JSON.stringify({
      scripts: { dev: "vite", preview: "vite preview", build: "vite build" },
      devDependencies: { vite: "^6.0.0" },
    }),
    "pnpm-lock.yaml": "",
  });
  const viteCandidates = await detectDevServerCandidates(vite, null);
  assert.deepEqual(
    viteCandidates.map((c) => [c.id, c.command, c.framework, c.expectedPort]),
    [
      ["detected:package-json:dev", "pnpm run dev", "Vite", 5173],
      ["detected:package-json:preview", "pnpm run preview", "Vite", 4173],
    ],
  );

  const next = await tempDir(t, "next");
  await writeFiles(next, {
    "package.json": JSON.stringify({ scripts: { dev: "next dev", start: "next start" }, dependencies: { next: "15" } }),
    "yarn.lock": "",
  });
  const nextCandidates = await detectDevServerCandidates(next, null);
  assert.deepEqual(
    nextCandidates.map((c) => [c.command, c.framework, c.expectedPort]),
    [
      ["yarn dev", "Next.js", 3000],
      ["yarn start", "Next.js", 3000],
    ],
  );

  const django = await tempDir(t, "django");
  await writeFiles(django, { "manage.py": "#!/usr/bin/env python\n", "requirements.txt": "Django==5.0\n" });
  const djangoCandidates = await detectDevServerCandidates(django, null);
  assert.deepEqual(
    djangoCandidates.map((c) => [c.source, c.command, c.expectedPort]),
    [["django", "python3 manage.py runserver", 8000]],
  );

  const rails = await tempDir(t, "rails");
  await writeFiles(rails, {
    "bin/rails": "#!/usr/bin/env ruby\n",
    Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 7.1"\n',
    Procfile: "worker: bundle exec sidekiq\nweb: bin/rails server -p $PORT\n",
  });
  const railsCandidates = await detectDevServerCandidates(rails, null);
  assert.deepEqual(
    railsCandidates.map((c) => [c.id, c.command]),
    [
      ["detected:procfile:web", "bin/rails server -p $PORT"],
      ["detected:procfile:worker", "bundle exec sidekiq"],
      ["detected:rails:server", "bin/rails server"],
    ],
  );

  const flask = await tempDir(t, "flask");
  await writeFiles(flask, { "app.py": "from flask import Flask\napp = Flask(__name__)\n" });
  assert.deepEqual(
    (await detectDevServerCandidates(flask, null)).map((c) => [c.source, c.expectedPort]),
    [["flask", 5000]],
  );

  const parsed = parseEnvironmentFile(
    "version = 1\n[[servers]]\nname = 'Docs site'\ncommand = 'npm run docs'\nport = 4000",
  );
  assert.equal(parsed.ok, true);
  const withEnvironment = await detectDevServerCandidates(vite, parsed.ok ? parsed.definition : null);
  assert.equal(withEnvironment[0]?.id, "env:docs-site");
  assert.equal(withEnvironment[0]?.source, "environment");
  assert.equal(withEnvironment[0]?.expectedPort, 4000);
});

test("dev-server detection helpers", () => {
  assert.deepEqual(inferPackageScriptFramework("dev", "astro dev", new Set(["astro"])), {
    framework: "Astro",
    port: 4321,
  });
  assert.deepEqual(inferPackageScriptFramework("dev", "vite dev", new Set(["@sveltejs/kit"])), {
    framework: "SvelteKit",
    port: 5173,
  });
  assert.equal(inferPackageScriptFramework("start", "node server.js", new Set()), null);
  assert.deepEqual(parseProcfile("# comment\nweb: npm start\n"), [{ name: "web", command: "npm start" }]);
});

test("listening URL extraction", () => {
  assert.equal(
    extractListeningUrl("\u001b[32m➜\u001b[39m  \u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m"),
    "http://localhost:5173/",
  );
  assert.equal(extractListeningUrl("   - Local:        http://localhost:3000"), "http://localhost:3000/");
  assert.equal(
    extractListeningUrl("Starting development server at http://127.0.0.1:8000/\nQuit with CONTROL-C."),
    "http://127.0.0.1:8000/",
  );
  assert.equal(extractListeningUrl("* Listening on http://0.0.0.0:3000"), "http://localhost:3000/");
  assert.equal(extractListeningUrl("listening on http://[::]:4000/app."), "http://localhost:4000/app");
  assert.equal(extractListeningUrl("See https://nextjs.org/docs for help"), null);
  assert.equal(extractListeningUrl("Network: http://192.168.1.4:5173/"), null);
});

// ---------------------------------------------------------------------------------------------
// Trust gating
// ---------------------------------------------------------------------------------------------

test("trust gating: nothing runs until the exact file content is enabled", async (t) => {
  const { service } = createTestService(t);
  const root = await tempDir(t, "trust");
  const ref = { workspacePath: root };
  assert.equal((await service.getProjectEnvironment(ref)).file.status, "missing");
  await assert.rejects(service.runSetup(ref), /no environment file/);

  await writeFiles(root, {
    ".orvlet/environment.toml": `version = 1\n[setup]\nscript = "echo setup-ran"\n[[actions]]\nname = "Hello"\ncommand = "echo hello"\n`,
  });
  let state = await service.getProjectEnvironment(ref);
  assert.equal(state.file.status, "ok");
  assert.equal(state.trust, "untrusted");
  await assert.rejects(service.runAction({ ...ref, actionId: "hello" }), /Enable this project/);
  await assert.rejects(
    service.enableProjectEnvironment({ ...ref, contentHash: "0".repeat(64) }),
    /changed while you were reviewing/,
  );
  const hash = state.file.status === "ok" ? state.file.contentHash : "";
  state = await service.enableProjectEnvironment({ ...ref, contentHash: hash });
  assert.equal(state.trust, "trusted");
  const run = await service.runAction({ ...ref, actionId: "hello" });
  const done = await service.waitForRun(run.runId, 10_000);
  assert.equal(done?.status, "succeeded");
  assert.match(
    (await service.getRunOutput({ runId: run.runId })).chunks.map((c) => c.text).join(""),
    /hello/,
  );

  await writeFiles(root, {
    ".orvlet/environment.toml": `version = 1\n[[actions]]\nname = "Hello"\ncommand = "echo changed"\n`,
  });
  state = await service.getProjectEnvironment(ref);
  assert.equal(state.trust, "changed");
  await assert.rejects(service.runAction({ ...ref, actionId: "hello" }), /changed since it was enabled/);

  state = await service.disableProjectEnvironment(ref);
  assert.equal(state.trust, "untrusted");

  await assert.rejects(
    service.getProjectEnvironment({ workspacePath: root, workspaceIdentity: `remote:ssh:example-host:22:dev:${root}` }),
    /local projects only/,
  );
});

test("trust store: persisted records and corrupt-file fail-closed", async (t) => {
  const dir = await tempDir(t, "store");
  const filePath = join(dir, "security", "project-environments-v1.json");
  const store = createProjectEnvironmentRecordStore(filePath);
  await store.update("/p", (current) => ({ ...current, trustedContentHash: "a".repeat(64), autoVerify: true }));
  assert.equal((await store.get("/p"))?.autoVerify, true);
  assert.match(await readFile(filePath, "utf8"), /"schemaVersion": 1/);
  await writeFile(filePath, "{ not json");
  let corrupt = false;
  const reread = createProjectEnvironmentRecordStore(filePath, () => {
    corrupt = true;
  });
  assert.equal(await reread.get("/p"), null);
  assert.equal(corrupt, true);
});

// ---------------------------------------------------------------------------------------------
// Process lifecycle
// ---------------------------------------------------------------------------------------------

test("dev server lifecycle: start, stream output, detect URL, stop", async (t) => {
  const { service } = createTestService(t);
  const root = await tempDir(t, "server");
  await writeFiles(root, {
    "server.mjs": FAKE_SERVER,
    "package.json": JSON.stringify({ scripts: { dev: `${process.execPath} server.mjs` } }),
  });
  const ref = { workspacePath: root };
  const candidates = await service.detectDevServers(ref);
  assert.equal(candidates[0]?.id, "detected:package-json:dev");

  const changes: EnvironmentRunSnapshot[] = [];
  const changeSubscription = service.onDidChangeRun((run) => changes.push(run));
  t.after(() => changeSubscription.dispose());
  const run = await service.startDevServer({ ...ref, candidateId: "detected:package-json:dev" });
  assert.equal(run.status, "running");
  const chunks: EnvironmentRunOutputChunk[] = [];
  const outputSubscription = service.onDynamicRunOutput(run.runId)((chunk) => chunks.push(chunk));
  t.after(() => outputSubscription.dispose());

  const url = await waitFor(() => changes.find((c) => c.runId === run.runId && c.url)?.url);
  assert.match(url, /^http:\/\/localhost:\d+\/$/);
  const port = Number(new URL(url).port);
  assert.equal(await probeLocalPort(port), true);
  await waitFor(() => chunks.some((c) => c.text.includes("VITE ready")));

  const again = await service.startDevServer({ ...ref, candidateId: "detected:package-json:dev" });
  assert.equal(again.runId, run.runId, "one active run per target");

  await service.cancelRun({ runId: run.runId });
  const stopped = await service.waitForRun(run.runId, 10_000);
  assert.equal(stopped?.status, "cancelled");
  assert.equal(await probeLocalPort(port), false);
  const listed = await service.listRuns(ref);
  assert.equal(listed[0]?.runId, run.runId);
});

test("dev server: explicit environment port is polled when logs have no URL", async (t) => {
  const { service } = createTestService(t);
  const root = await tempDir(t, "poll");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  await writeFiles(root, {
    "server.mjs": FAKE_SERVER,
    ".orvlet/environment.toml": `version = 1\n[env]\nFIXED_PORT = "${port}"\n[[servers]]\nname = "Quiet"\ncommand = '${NODE} server.mjs --quiet'\nport = ${port}\n`,
  });
  const ref = { workspacePath: root };
  await assert.rejects(service.startDevServer({ ...ref, candidateId: "env:quiet" }), /Enable this project/);
  const state = await service.getProjectEnvironment(ref);
  await service.enableProjectEnvironment({
    ...ref,
    contentHash: state.file.status === "ok" ? state.file.contentHash : "",
  });
  const run = await service.startDevServer({ ...ref, candidateId: "env:quiet" });
  const runs = async () => (await service.listRuns(ref)).find((r) => r.runId === run.runId);
  const deadline = Date.now() + 10_000;
  let current = await runs();
  while (!current?.url && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    current = await runs();
  }
  assert.equal(current?.url, `http://localhost:${port}/`);

  // Row 1820: auto-verify is on by default and the hint tells the agent to screenshot, check errors and confirm.
  const defaultHint = (await service.getAgentContextHint(ref)) ?? "";
  assert.match(defaultHint, new RegExp(`localhost:${port}`));
  assert.match(defaultHint, /screenshot/);
  assert.match(defaultHint, /errors/);
  assert.match(defaultHint, /before you finish your response/);
  assert.equal((await service.getProjectEnvironment(ref)).autoVerify, true);
  assert.equal((await service.getProjectEnvironment(ref)).autoVerifySource, "default");
  await service.setAutoVerify({ ...ref, enabled: false });
  assert.equal(await service.getAgentContextHint(ref), null, "the pane menu toggle turns auto-verify off");
  assert.equal((await service.getProjectEnvironment(ref)).autoVerifySource, "user");
  await service.setAutoVerify({ ...ref, enabled: true });
  assert.match((await service.getAgentContextHint(ref)) ?? "", new RegExp(`localhost:${port}`));

  const restarted = await service.restartDevServer({ ...ref, candidateId: "env:quiet" });
  assert.notEqual(restarted.runId, run.runId);
  assert.equal((await service.waitForRun(run.runId, 1_000))?.status, "cancelled");
});

test("runs: failure exit codes, cancellation and setup timeout", async (t) => {
  const { service } = createTestService(t);
  const root = await tempDir(t, "runs");
  await writeFiles(root, {
    ".orvlet/environment.toml": `version = 1
[setup]
script = '${NODE} -e "setTimeout(() => {}, 60000)"'
timeout_seconds = 1
[[actions]]
name = "Fail"
command = "exit 3"
[[actions]]
name = "Sleep"
command = '${NODE} -e "setTimeout(() => {}, 60000)"'
`,
  });
  const ref = { workspacePath: root };
  const state = await service.getProjectEnvironment(ref);
  await service.enableProjectEnvironment({
    ...ref,
    contentHash: state.file.status === "ok" ? state.file.contentHash : "",
  });

  const failed = await service.waitForRun((await service.runAction({ ...ref, actionId: "fail" })).runId, 10_000);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.exitCode, 3);

  const sleeping = await service.runAction({ ...ref, actionId: "sleep" });
  await service.cancelRun({ runId: sleeping.runId });
  assert.equal((await service.waitForRun(sleeping.runId, 10_000))?.status, "cancelled");

  const setup = await service.runSetup(ref);
  const timedOut = await service.waitForRun(setup.runId, 10_000);
  assert.equal(timedOut?.status, "failed");
  assert.match(timedOut?.error ?? "", /time limit/);
});

// ---------------------------------------------------------------------------------------------
// Worktree API and secrets
// ---------------------------------------------------------------------------------------------

test("worktree setup API: gated by project trust and run in the worktree", async (t) => {
  const { service } = createTestService(t);
  const project = await tempDir(t, "project");
  const worktree = await tempDir(t, "worktree");
  const request = { project: { workspacePath: project }, worktreePath: worktree };
  assert.deepEqual(await service.runWorktreeSetup(request), { status: "not-configured" });

  await writeFiles(project, {
    ".orvlet/environment.toml": `version = 1
[env]
GREETING = "hi"
[secrets]
TOKEN = "test-token"
[setup]
script = 'echo "$GREETING $TOKEN $ORVLET_WORKTREE_PATH $ORVLET_SOURCE_WORKSPACE_PATH" > setup-proof.txt'
[cleanup]
script = "rm setup-proof.txt"
`,
  });
  assert.deepEqual(await service.runWorktreeSetup(request), { status: "untrusted", trust: "untrusted" });
  const state = await service.getProjectEnvironment(request.project);
  assert.deepEqual(state.missingSecrets, ["test-token"]);
  await service.setSecret({ credentialName: "test-token", value: "s3cret" });
  assert.deepEqual((await service.getProjectEnvironment(request.project)).missingSecrets, []);
  await service.enableProjectEnvironment({
    ...request.project,
    contentHash: state.file.status === "ok" ? state.file.contentHash : "",
  });

  const result = await service.runWorktreeSetup(request);
  assert.equal(result.status, "started");
  if (result.status !== "started") return;
  assert.equal(result.run.cwd, worktree);
  assert.equal((await service.waitForRun(result.run.runId, 10_000))?.status, "succeeded");
  const proof = await readFile(join(worktree, "setup-proof.txt"), "utf8");
  assert.equal(proof.trim(), `hi s3cret ${worktree} ${project}`);
  const output = await service.getRunOutput({ runId: result.run.runId });
  assert.ok(!output.chunks.some((chunk) => chunk.text.includes("s3cret")));

  const cleanup = await service.runWorktreeCleanup(request);
  assert.equal(cleanup.status, "started");
  if (cleanup.status === "started") {
    assert.equal((await service.waitForRun(cleanup.run.runId, 10_000))?.status, "succeeded");
  }
  await assert.rejects(readFile(join(worktree, "setup-proof.txt"), "utf8"));
  await assert.rejects(service.setSecret({ credentialName: "../bad", value: "x" }), /not valid/);
});

test("auto-verify (row 1820): auto_verify = false in the file turns it off and the pane toggle cannot override it", async (t) => {
  const parsed = parseEnvironmentFile('version = 1\nauto_verify = false\n');
  assert.equal(parsed.ok && parsed.definition.autoVerify, false);
  const unset = parseEnvironmentFile("version = 1\n");
  assert.equal(unset.ok && unset.definition.autoVerify, undefined);
  assert.equal(parseEnvironmentFile("version = 1\nauto_verify = 3\n").ok, false);

  const { service } = createTestService(t);
  const root = await tempDir(t, "autoverify");
  const ref = { workspacePath: root };
  assert.equal((await service.getProjectEnvironment(ref)).autoVerifySource, "default", "no file: on by default");
  await writeFiles(root, { ".orvlet/environment.toml": "version = 1\nauto_verify = false\n" });
  const state = await service.getProjectEnvironment(ref);
  assert.equal(state.autoVerify, false);
  assert.equal(state.autoVerifySource, "file");
  await service.setAutoVerify({ ...ref, enabled: true });
  const after = await service.getProjectEnvironment(ref);
  assert.equal(after.autoVerify, false, "the project's file wins over the user's choice");
  assert.equal(await service.getAgentContextHint(ref), null);
});

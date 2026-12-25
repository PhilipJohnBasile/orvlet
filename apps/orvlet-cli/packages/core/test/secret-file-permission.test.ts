// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/secret-file-permission.test.ts
// Files that may contain secrets (specs/tool-approvals.md): which paths count, path tricks, shell
// commands, symbolic links, Grep folder results, the ask replacing every allow (Full access, plan
// mode, rules), denies kept, per-file SecretRead rules and the approval reviewer hard limit.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService, type PermissionDecisionResult } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import {
  SECRET_READ_REASON,
  findSecretPathsInCommand,
  isSecretFilePath,
} from "../src/permission/secret-files.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { grepToolEntry } from "../src/tool/handlers/grep.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import {
  applySecretReadPermission,
  resolveSecretReadTargets,
  uncoveredSecretPaths,
} from "../src/tool/executor/secret-file-permission.ts";

test("secret file names and locations", () => {
  for (const path of [
    ".env",
    "/repo/.env",
    ".env.local",
    ".env.production",
    "config/prod.env",
    ".envrc",
    "certs/server.pem",
    "tls/server.key",
    "keystore.p12",
    "app.jks",
    "vault.kdbx",
    "/home/me/.ssh/id_ed25519",
    "id_rsa",
    "backup/id_rsa.old",
    "/home/me/.ssh/config",
    "/home/me/.aws/credentials",
    "/home/me/.aws/config",
    "/home/me/.gnupg/secring.gpg",
    "credentials.json",
    ".credentials.json",
    "secrets.yaml",
    ".secrets",
    ".netrc",
    ".git-credentials",
    ".pgpass",
    ".htpasswd",
    ".npmrc",
    ".pypirc",
    "/home/me/.docker/config.json",
    "/home/me/.kube/config",
    "/home/me/.config/gh/hosts.yml",
    "C:\\Users\\me\\.ssh\\id_rsa",
    ".ENV",
    "service-account.json",
    "keys/service_account-prod.json",
  ]) {
    assert.equal(isSecretFilePath(path), true, path);
  }
  for (const path of [
    ".env.example",
    ".env.local.sample",
    "prod.env.template",
    "server.key.example",
    "id_rsa.pub",
    "/home/me/.ssh/id_ed25519.pub".replace("/.ssh/", "/keys/"),
    "src/env.ts",
    "environment.md",
    "src/secrets.ts",
    "docs/credentials-guide.md".replace("credentials-guide", "guide"),
    "keys.ts",
    "README.md",
    ".",
    "..",
    "",
    "/home/me/.config/other/hosts.yml",
  ]) {
    assert.equal(isSecretFilePath(path), false, path);
  }
});

test("shell commands that name secret files", () => {
  assert.deepEqual(findSecretPathsInCommand("cat .env | head"), [".env"]);
  assert.deepEqual(findSecretPathsInCommand("cat ./.env"), ["./.env"]);
  assert.deepEqual(findSecretPathsInCommand("tail -n 5 foo/../.env"), ["foo/../.env"]);
  assert.deepEqual(findSecretPathsInCommand("grep KEY .env.local"), [".env.local"]);
  assert.deepEqual(findSecretPathsInCommand("less < .env"), [".env"]);
  assert.deepEqual(findSecretPathsInCommand("node --env-file=.env app.js"), [".env"]);
  assert.deepEqual(findSecretPathsInCommand('less "$HOME/.ssh/id_ed25519"'), ["$HOME/.ssh/id_ed25519"]);
  assert.deepEqual(findSecretPathsInCommand("echo $(cat .env)"), [".env"]);
  assert.deepEqual(findSecretPathsInCommand("cat .env.example"), []);
  assert.deepEqual(findSecretPathsInCommand("ls -la .env && stat .env"), []);
  assert.deepEqual(findSecretPathsInCommand("ls .env && cat .env"), [".env"]);
  assert.deepEqual(findSecretPathsInCommand("git status"), []);
});

async function makeProject(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-secret-")));
  await writeFile(join(root, ".env"), "API_KEY=sk-test-123\n");
  await writeFile(join(root, ".env.example"), "API_KEY=\n");
  await writeFile(join(root, "notes.md"), "API_KEY lives in .env\n");
  await mkdir(join(root, "foo"));
  await symlink(join(root, ".env"), join(root, "notes.txt"));
  return root;
}

function secretDeps(root: string) {
  return { fileSystemPort: new NodeFileSystemAdapter(), getWorkingDirectory: () => root };
}

test("path tricks and symbolic links resolve to the secret file", async () => {
  const root = await makeProject();
  try {
    const deps = secretDeps(root);
    for (const requested of [".env", "./.env", "foo/../.env", join(root, ".env"), "notes.txt"]) {
      const targets = await resolveSecretReadTargets(deps, "Read", { file_path: requested });
      assert.deepEqual(targets.paths, [join(root, ".env")], requested);
    }
    assert.deepEqual((await resolveSecretReadTargets(deps, "Read", { file_path: ".env.example" })).paths, []);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Grep", { pattern: "KEY", path: ".env" })).paths, [
      join(root, ".env"),
    ]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Grep", { pattern: "KEY", path: "." })).paths, []);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Glob", { pattern: ".env*" })).paths, []);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Bash", { command: "cat notes.txt | head" })).paths, [
      join(root, ".env"),
    ]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Bash", { command: "cat .env | head -1" })).paths, [
      join(root, ".env"),
    ]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Bash", { command: "cat notes.md" })).paths, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function decision(overrides: Partial<PermissionDecisionResult>): PermissionDecisionResult {
  return {
    decision: "allow",
    allowed: true,
    escalated: false,
    mode: "yolo",
    ruleId: "mode.yolo",
    riskLevel: "low",
    ...overrides,
  };
}

test("any allow or ask becomes the secret ask; a deny stays a deny", () => {
  for (const base of [
    decision({}),
    decision({ ruleId: "rule.project.allow", mode: "build" }),
    decision({ ruleId: "mode.plan.readOnly", mode: "plan" }),
    decision({ ruleId: "hook.PreToolUse.allow" }),
    decision({ decision: "ask", allowed: false, escalated: true, ruleId: "rule.project.ask" }),
  ]) {
    const result = applySecretReadPermission(base, ["/repo/.env"]);
    assert.equal(result.decision, "ask");
    assert.equal(result.ruleId, "secret.read");
    assert.equal(result.reason, SECRET_READ_REASON);
    assert.equal(result.alwaysAsk, true);
  }
  const denied = decision({ decision: "deny", allowed: false, ruleId: "rule.project.deny" });
  assert.equal(applySecretReadPermission(denied, ["/repo/.env"]), denied);
  const allowed = decision({});
  assert.equal(applySecretReadPermission(allowed, []), allowed);
});

test("a SecretRead rule covers exactly its file", () => {
  const rules: PermissionRuleset = {
    version: 1,
    allow: [
      { toolName: "SecretRead", ruleContent: "/repo/.env" },
      { toolName: "Read" },
    ],
  };
  assert.deepEqual(uncoveredSecretPaths({ paths: ["/repo/.env", "/repo/.env.local"] }, rules), [
    "/repo/.env.local",
  ]);
  assert.deepEqual(uncoveredSecretPaths({ paths: ["/repo/.env"] }, { version: 1, allow: [{ toolName: "Read" }] }), [
    "/repo/.env",
  ]);
});

test("the approval reviewer never answers a secret read", () => {
  const result = classifyApprovalReviewerHardLimit({
    toolName: "Read",
    input: { file_path: "notes.txt" },
    riskLevel: "low",
    optionsPolicy: "secret-read",
  });
  assert.deepEqual(result.limited && result.category, "credentials");
});

function executor(root: string, mode: CollaborationMode, rules: PermissionRuleset | null = null) {
  const registry = createToolRegistry();
  registry.register(readToolEntry);
  registry.register(grepToolEntry);
  registry.register(bashToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  let answer: "allow" | "deny" = "deny";
  const sessionStore = {
    getSession: async () => ({ projectID: "project" }),
    getProjectPermission: async () => rules,
    saveProjectPermission: async () => rules,
  };
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: answer, reason: answer === "deny" ? "Denied by the user" : "Approved once" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: sessionStore as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    mode,
  });
  return {
    requests,
    setAnswer(value: "allow" | "deny") {
      answer = value;
    },
    run: (name: string, input: unknown) => instance.execute({ id: `call_${requests.length}_${name}`, name, input }),
  };
}

test("Read of .env asks even in Full access and plan mode; .env.example does not", async () => {
  const root = await makeProject();
  try {
    for (const mode of ["yolo", "plan", "build"] as const) {
      const run = executor(root, mode);
      const denied = await run.run("Read", { file_path: "./.env" });
      assert.equal(denied.success, false, mode);
      assert.equal(run.requests.length, 1, mode);
      assert.equal(run.requests[0]!.optionsPolicy, "secret-read");
      assert.equal(run.requests[0]!.ruleId, "secret.read");
      assert.deepEqual(run.requests[0]!.suggestedPermissionUpdates, [
        { type: "addRules", behavior: "allow", rules: [{ toolName: "SecretRead", ruleContent: join(root, ".env") }] },
      ]);
      const example = await run.run("Read", { file_path: ".env.example" });
      assert.equal(example.success, true, mode);
      assert.equal(run.requests.length, 1, `${mode}: .env.example never asks`);
    }
    const allowOnce = executor(root, "yolo");
    allowOnce.setAnswer("allow");
    const read = await allowOnce.run("Read", { file_path: "notes.txt" });
    assert.equal(read.success, true);
    assert.equal(allowOnce.requests.length, 1, "a link to .env asks");
    assert.match(String(read.modelContent ?? JSON.stringify(read.output)), /sk-test-123/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a SecretRead rule for the file skips the ask; a broad Read allow rule does not", async () => {
  const root = await makeProject();
  try {
    const covered = executor(root, "build", {
      version: 1,
      allow: [{ toolName: "SecretRead", ruleContent: join(root, ".env") }],
    });
    assert.equal((await covered.run("Read", { file_path: ".env" })).success, true);
    assert.equal(covered.requests.length, 0);
    const broad = executor(root, "build", { version: 1, allow: [{ toolName: "Read" }] });
    assert.equal((await broad.run("Read", { file_path: ".env" })).success, false);
    assert.equal(broad.requests.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a project deny rule still denies without asking", async () => {
  const root = await makeProject();
  try {
    const run = executor(root, "build", { version: 1, deny: [{ toolName: "Read" }] });
    const result = await run.run("Read", { file_path: ".env" });
    assert.equal(result.success, false);
    assert.equal(run.requests.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder Grep leaves secret files out and says so", async () => {
  const root = await makeProject();
  try {
    const run = executor(root, "build");
    const result = await run.run("Grep", { pattern: "API_KEY", output_mode: "content" });
    assert.equal(result.success, true);
    assert.equal(run.requests.length, 0);
    const text = String(result.modelContent ?? "");
    assert.doesNotMatch(text, /sk-test-123/u);
    assert.match(text, /notes\.md/u);
    assert.match(text, /Left out \d+ files? that may contain secrets \(for example \.env\)/u);
    const direct = await run.run("Grep", { pattern: "API_KEY", path: ".env", output_mode: "content" });
    assert.equal(direct.success, false, "denied by the user");
    assert.equal(run.requests.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a read-only shell command on .env or a link to it asks with the secret prompt", async () => {
  const root = await makeProject();
  try {
    const run = executor(root, "yolo");
    const result = await run.run("Bash", { command: "cat .env | head -1" });
    assert.equal(result.success, false);
    assert.equal(run.requests.length, 1);
    assert.equal(run.requests[0]!.optionsPolicy, "secret-read");
    const build = executor(root, "build");
    await build.run("Bash", { command: "cat notes.txt" });
    assert.equal(build.requests[0]?.ruleId, "secret.read", "a link to .env asks with the secret prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

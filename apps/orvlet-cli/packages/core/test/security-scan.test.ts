// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-scan.test.ts
// security_scan (specs/security-scan.md): rules on positive and negative lines, placeholders, the
// ignore comment, redaction, the folder walk, the changes scope on a real repository, the advisory
// notice and the read permission.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { PermissionBrokerRequest, SecurityScanOutput, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { parseAddedLines, securityScanToolEntry } from "../src/tool/handlers/security-scan.ts";
import { scanText } from "../src/tool/security-scan/rules.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd, env: GIT_ENV })).stdout;

const rulesOf = (file: string, text: string) => scanText(file, text).map((finding) => finding.rule);

// Test fixtures are assembled at run time so this file itself holds no scannable secret.
const AWS = `AKIA${"ABCDEFGHIJKLMNOP"}`;
const GITHUB = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2"}`;

test("secret rules find tokens and literal assignments, and skip placeholders", () => {
  assert.deepEqual(rulesOf("a.ts", `const key = "${AWS}";`), ["secret.aws-access-key"]);
  assert.deepEqual(rulesOf("a.py", `token = "${GITHUB}"`), ["secret.github-token"]);
  assert.deepEqual(rulesOf("a.ts", 'const url = "postgres://admin:hunter22@db.local/app";'), ["secret.url-credentials"]);
  assert.deepEqual(rulesOf("a.ts", 'const dbPassword = "correct-horse-battery";'), ["secret.hardcoded-assignment"]);
  assert.deepEqual(rulesOf("config.yml", 'api_key: "9f8e7d6c5b4a3210"'), ["secret.hardcoded-assignment"]);
  assert.deepEqual(rulesOf("a.ts", 'const password = "changeme";'), []);
  assert.deepEqual(rulesOf("a.ts", 'const token = "${TOKEN}";'), []);
  assert.deepEqual(rulesOf("a.ts", "const token = process.env.TOKEN;"), []);
  assert.deepEqual(rulesOf("a.ts", `const key = "${AWS}"; // security-scan: ignore`), []);
  assert.deepEqual(rulesOf("key.txt", "-----BEGIN RSA PRIVATE KEY-----"), ["secret.private-key"]);
});

test("secret values are redacted in the snippet", () => {
  const [finding] = scanText("a.ts", `const key = "${AWS}";`);
  assert.equal(finding!.snippet, 'const key = "[redacted]";');
  const [assignment] = scanText("a.ts", 'const dbPassword = "correct-horse-battery";');
  assert.equal(assignment!.snippet, 'const dbPassword = "[redacted]";');
  assert.equal(assignment!.line, 1);
  assert.equal(assignment!.severity, "medium");
});

test("dangerous code rules, per language, with negatives", () => {
  assert.deepEqual(rulesOf("a.js", "eval(userInput);"), ["code.js-eval"]);
  assert.deepEqual(rulesOf("a.js", 'eval("1 + 1");'), []);
  assert.deepEqual(rulesOf("a.js", "const f = new Function(body);"), ["code.js-eval"]);
  assert.deepEqual(rulesOf("a.js", "obj.evaluate(x);"), []);
  assert.deepEqual(rulesOf("a.ts", "exec(`rm -rf ${dir}`);"), ["code.js-exec-interpolated"]);
  assert.deepEqual(rulesOf("a.ts", 'execSync("git " + args);'), ["code.js-exec-interpolated"]);
  assert.deepEqual(rulesOf("a.ts", 'execFile("git", ["status"]);'), []);
  assert.deepEqual(rulesOf("a.py", "result = eval(expr)"), ["code.py-eval"]);
  assert.deepEqual(rulesOf("a.py", "subprocess.run(cmd, shell=True)"), ["code.shell-true"]);
  assert.deepEqual(rulesOf("a.py", 'subprocess.run(["ls"], shell=False)'), []);
  assert.deepEqual(rulesOf("a.py", "os.system(command)"), ["code.os-system"]);
  assert.deepEqual(rulesOf("a.py", 'os.system("clear")'), []);
  assert.deepEqual(rulesOf("a.ts", 'db.query("SELECT * FROM users WHERE id = " + id);'), ["code.sql-string-building"]);
  assert.deepEqual(rulesOf("a.ts", "db.query(`SELECT * FROM users WHERE id = ${id}`);"), ["code.sql-string-building"]);
  assert.deepEqual(rulesOf("a.py", 'cur.execute(f"DELETE FROM t WHERE id = {x}")'), ["code.sql-string-building"]);
  assert.deepEqual(rulesOf("a.py", 'cur.execute("SELECT * FROM t WHERE id = %s" % x)'), ["code.sql-string-building"]);
  assert.deepEqual(rulesOf("a.go", 'q := fmt.Sprintf("UPDATE t SET a = %s", v)'), ["code.sql-string-building"]);
  assert.deepEqual(rulesOf("a.ts", 'db.query("SELECT * FROM users WHERE id = ?", [id]);'), []);
  assert.deepEqual(rulesOf("a.ts", "https.request({ rejectUnauthorized: false });"), ["code.tls-verification-disabled"]);
  assert.deepEqual(rulesOf("a.py", "requests.get(url, verify=False)"), ["code.tls-verification-disabled"]);
  assert.deepEqual(rulesOf("a.go", "tls.Config{InsecureSkipVerify: true}"), ["code.tls-verification-disabled"]);
  assert.deepEqual(rulesOf("run.sh", "curl -k https://example.invalid"), ["code.tls-verification-disabled"]);
  assert.deepEqual(rulesOf("a.ts", "res.sendFile(path.join(root, req.params.name));"), ["code.path-traversal-join"]);
  assert.deepEqual(rulesOf("a.py", "open(os.path.join(base, request.args['f']))"), ["code.path-traversal-join"]);
  assert.deepEqual(rulesOf("a.go", 'exec.Command("sh", "-c", "ls " + dir)'), ["code.go-shell-exec"]);
  // A rule does not apply to another language, and prose is not code.
  assert.deepEqual(rulesOf("notes.md", "eval(userInput) and shell=True"), []);
});

test("added lines of a unified=0 diff", () => {
  const added = parseAddedLines(["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1,0 +2,3 @@", "+a", "+b", "+c", "@@ -9 +12 @@", "-x", "+y", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@"].join("\n"));
  assert.deepEqual([...added.get("x.ts")!], [2, 3, 4, 12]);
  assert.equal(added.has("gone.ts"), false);
});

async function withProject(run: (root: string, context: () => ToolExecutionContext, exec: NodeExecutionAdapter) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-scan-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-scan-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const context = (): ToolExecutionContext => ({
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort: exec,
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  });
  try {
    await run(root, context, exec);
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

test("a workspace scan walks files, leaves out dependencies, secret files and binaries, and says advisories are skipped", async () => {
  await withProject(async (root, context) => {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "dep"), { recursive: true });
    await writeFile(join(root, "src", "db.ts"), 'export const run = (id: string) => db.query("SELECT * FROM t WHERE id = " + id);\n');
    await writeFile(join(root, "src", "keys.ts"), `\n\nexport const key = "${AWS}";\n`);
    await writeFile(join(root, "node_modules", "dep", "index.js"), "eval(input);\n");
    await writeFile(join(root, ".env"), `KEY=${AWS}\n`);
    await writeFile(join(root, "image.bin"), Buffer.from([0, 1, 2, 3, 0, 65]));
    const output = (await securityScanToolEntry.handler({}, context())) as SecurityScanOutput;
    assert.deepEqual(
      output.findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`),
      ["src/db.ts:1 code.sql-string-building", "src/keys.ts:3 secret.aws-access-key"],
    );
    assert.equal(output.secretFilesSkipped, 1);
    assert.equal(output.skippedFiles, 1);
    assert.equal(output.advisories, "skipped");
    const text = securityScanToolEntry.formatModelContent!(output) as string;
    assert.match(text, /^2 finding\(s\) in 2 scanned file\(s\): 2 high, 0 medium, 0 low\./u);
    assert.match(text, /Dependency advisories: skipped — no offline advisory data is bundled/u);
    assert.match(text, /Left out 1 file\(s\) that may contain secrets/u);
    assert.doesNotMatch(text, new RegExp(AWS, "u"), "the secret value is never shown");
    const limited = (await securityScanToolEntry.handler({ max_findings: 1 }, context())) as SecurityScanOutput;
    assert.equal(limited.findings.length, 1);
    assert.equal(limited.truncated, true);
  });
});

test("the changes scope scans only added lines and untracked files", async () => {
  await withProject(async (root, context) => {
    await git(root, "init", "-q", "-b", "main");
    await writeFile(join(root, "old.py"), "result = eval(expr)\nprint(1)\n");
    await git(root, "add", ".");
    await git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
    await writeFile(join(root, "old.py"), "result = eval(expr)\nprint(1)\nrequests.get(u, verify=False)\n");
    await writeFile(join(root, "new.ts"), "https.request({ rejectUnauthorized: false });\n");
    const output = (await securityScanToolEntry.handler({ scope: "changes" }, context())) as SecurityScanOutput;
    assert.deepEqual(
      output.findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`),
      ["new.ts:1 code.tls-verification-disabled", "old.py:3 code.tls-verification-disabled"],
    );
    assert.equal(output.scope, "changes");
    assert.match(securityScanToolEntry.formatModelContent!(output) as string, /\(added lines only\)/u);
  });
});

test("read permission without approval, in plan mode; naming a secret file asks", async () => {
  await withProject(async (root, _context, exec) => {
    await writeFile(join(root, "a.ts"), "export {};\n");
    await writeFile(join(root, ".env"), "A=b\n");
    const registry = createToolRegistry();
    registry.register(securityScanToolEntry);
    const requests: PermissionBrokerRequest[] = [];
    const executor = new ToolExecutorImpl({
      registry,
      permissionService: new PermissionService(),
      permissionBroker: {
        requestPermission: async (request) => {
          requests.push(request);
          return { decision: "deny", reason: "no" };
        },
      },
      emitEvent: async () => undefined,
      sessionId: "session" as SessionId,
      sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: exec,
      workingDirectory: root,
      workspaceRoot: root,
      mode: "plan",
    });
    const result = await executor.execute({ id: "call_1", name: "security_scan", input: {} });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(requests.length, 0);
    const secret = await executor.execute({ id: "call_2", name: "security_scan", input: { path: ".env" } });
    assert.equal(secret.success, false);
    assert.equal(requests[0]?.optionsPolicy, "secret-read");
  });
});

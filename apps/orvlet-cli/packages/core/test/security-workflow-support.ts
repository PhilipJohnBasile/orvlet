// Shared fixtures of the security workflow tests (specs/security-workflows.md): a real temporary Git
// repository, the real tool entries behind the real tool executor and permission service.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { securityBaselineToolEntry } from "../src/tool/handlers/security-baseline.ts";
import { securityCompareToolEntry } from "../src/tool/handlers/security-compare.ts";
import { securityExportToolEntry } from "../src/tool/handlers/security-export.ts";
import { securityFindingToolEntry } from "../src/tool/handlers/security-finding.ts";
import { securityHardeningToolEntry } from "../src/tool/handlers/security-hardening.ts";
import { securityReportToolEntry } from "../src/tool/handlers/security-report.ts";
import { securityReviewToolEntry } from "../src/tool/handlers/security-review.ts";
import { securityScanToolEntry } from "../src/tool/handlers/security-scan.ts";
import { securityTriageToolEntry } from "../src/tool/handlers/security-triage.ts";
import { securityValidateToolEntry } from "../src/tool/handlers/security-validate.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

const execFileAsync = promisify(execFile);

// Every test uses a throwaway home folder, so no seal key is created in the real one.
export const HOME = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-workflow-home-")));
process.env.HOME = HOME;

export const EVAL = "export const run = (input: string) => eval(input);\n";
export const SQL = 'export const q = (id: string) => db.query("SELECT * FROM t WHERE id = " + id);\n';
export const TLS = "https.request({ rejectUnauthorized: false });\n";

export const THREAT_MODEL = {
  version: 1,
  system: "Synthetic",
  assets: [{ id: "flag", description: "flag" }],
  entryPoints: [{ id: "http", file: "app/server.mjs", symbol: "handleRequest" }],
  threats: [
    {
      id: "T1",
      title: "Leak",
      entryPoint: "http",
      sink: { file: "app/server.mjs", symbol: "leak" },
      reproduction: { command: ["sh", "poc.sh"], reproducedWhen: { exitCode: 0, outputIncludes: "LEAKED" } },
    },
    {
      id: "T2",
      title: "Unproven injection",
      entryPoint: "http",
      reproduction: { command: ["sh", "missing-proof.sh"], reproducedWhen: { exitCode: 0, outputIncludes: "X" } },
    },
  ],
};

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd });
  return result.stdout.trim();
}

export type Mode = "yolo" | "build" | "plan";
export interface CallResult {
  success: boolean;
  output: unknown;
  error?: string;
  requests: PermissionBrokerRequest[];
}
export interface Repo {
  root: string;
  head: string;
  call: (name: string, input: Record<string, unknown>, options?: { mode?: Mode; allow?: boolean }) => Promise<CallResult>;
}

/** A repository with app/server.mjs, a reproducible threat T1 (poc.sh), src files and a committed threat model. */
export async function withRepository(runTest: (repo: Repo) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-workflow-repo-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-workflow-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const registry = createToolRegistry();
  for (const entry of [
    securityScanToolEntry,
    securityBaselineToolEntry,
    securityFindingToolEntry,
    securityValidateToolEntry,
    securityReviewToolEntry,
    securityTriageToolEntry,
    securityCompareToolEntry,
    securityReportToolEntry,
    securityHardeningToolEntry,
    securityExportToolEntry,
  ]) registry.register(entry);
  try {
    await mkdir(join(root, "app"));
    await mkdir(join(root, "src"));
    await mkdir(join(root, ".orvlet"));
    await writeFile(join(root, "app", "server.mjs"), "export function handleRequest() { return leak(); }\nfunction leak() { return 'LEAKED'; }\n");
    await writeFile(join(root, "poc.sh"), "grep -q LEAKED app/server.mjs && echo LEAKED\n");
    await writeFile(join(root, "src", "a.ts"), EVAL);
    await writeFile(join(root, "src", "c.ts"), "export const x = 1;\n");
    await writeFile(join(root, ".orvlet", "threat-model.json"), JSON.stringify(THREAT_MODEL));
    await git(root, "init", "-q");
    await git(root, "add", "app", "poc.sh", "src", ".orvlet/threat-model.json");
    await git(root, "commit", "-q", "-m", "init");
    const head = await git(root, "rev-parse", "HEAD");
    let calls = 0;
    await runTest({
      root,
      head,
      call: async (name, input, options = {}) => {
        const requests: PermissionBrokerRequest[] = [];
        const executor = new ToolExecutorImpl({
          registry,
          permissionService: new PermissionService(),
          permissionBroker: {
            requestPermission: async (request) => {
              requests.push(request);
              return options.allow ? { decision: "allow", reason: "test user approved" } : { decision: "deny", reason: "no" };
            },
          },
          emitEvent: async () => undefined,
          sessionId: "session" as SessionId,
          sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
          fileSystemPort: new NodeFileSystemAdapter(),
          executionPort: exec,
          workingDirectory: root,
          workspaceRoot: root,
          mode: options.mode ?? "yolo",
        });
        calls += 1;
        const result = await executor.execute({ id: `call_${calls}_${name}`, name, input });
        const error = (result as { error?: { message?: string } }).error?.message;
        return { success: result.success, output: result.output, ...(error ? { error } : {}), requests };
      },
    });
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Records a finding for T1 and reproduces it; returns its id. */
export async function reproducedFinding(repo: Repo): Promise<string> {
  const recorded = await repo.call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak", message: "leak() returns the flag" });
  if (!recorded.success) throw new Error(`record failed: ${JSON.stringify(recorded)}`);
  const id = (recorded.output as { findings: { id: string }[] }).findings[0]!.id;
  const validated = await repo.call("security_validate", { finding_id: id, mode: "reproduce" });
  if (!validated.success) throw new Error(`validate failed: ${JSON.stringify(validated)}`);
  return id;
}

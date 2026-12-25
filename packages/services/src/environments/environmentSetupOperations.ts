// Agent-prepared environment setup (specs/environment-setup-assistant.md, row 1934): inspect a
// repository that has no setup script, propose install and test commands, run them in a fresh Git
// worktree, and save the verified script to the project's environment file only after the user
// approved exactly that script. Owned by the window's Local Host; every request is validated here.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  EnvironmentSetupProposal,
  EnvironmentSetupStepResult,
  EnvironmentSetupVerification,
  EnvironmentWorkspaceRef,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { createFolderTrustSettingsAccess } from "#src/system/folderTrustSettings.js";
import { internalGitEnv } from "#src/debug-workbench/tasks/shadowWorktree.js";
import { runGuardedGit } from "#src/git/providers/gitCommandProvider.js";
import type { EnvironmentSetupOperations } from "./environment.js";
import { parseEnvironmentFile } from "./environmentFile.js";
import { EnvironmentProcessRunner } from "./environmentProcessRunner.js";
import { inspectProjectForSetup, setupScriptFor, testCommandFor } from "./environmentSetupInspect.js";
import {
  buildRunEnv,
  EnvironmentRequestError,
  environmentFilePath,
  loadEnvironmentFile,
  resolveLocalProject,
  type LocalProject,
} from "./environmentWorkspace.js";
import type { FolderTrustGate } from "./environmentService.js";

const INSTALL_TIMEOUT_MS = 15 * 60_000;
const TEST_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL_CHARS = 4_000;
const MAX_SCRIPT_CHARS = 8_000;
const MAX_COMMAND_CHARS = 2_000;
const MAX_KEPT_VERIFICATIONS = 10;

export interface CreateEnvironmentSetupOptions {
  folderTrust?: FolderTrustGate;
  runner?: EnvironmentProcessRunner;
  baseEnv?: NodeJS.ProcessEnv;
  /** Test seam: where fresh worktrees are created (default: the system temporary folder). */
  worktreeParent?: string;
}

interface StoredVerification {
  verification: EnvironmentSetupVerification;
  project: LocalProject;
  script: string;
  /** Content hash of the environment file when the check started ("" when it did not exist). */
  fileHash: string;
  saved: boolean;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new EnvironmentRequestError(`${label} is required.`);
  if (value.length > max || value.includes("\0")) throw new EnvironmentRequestError(`${label} is too long or contains a null character.`);
  return value;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const result = await runGuardedGit(cwd, ["-c", "core.quotepath=off", ...args], {
    trust: "internal-write",
    baseEnv: internalGitEnv(env),
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.abnormal) {
    const subcommand = args.find((arg) => !arg.startsWith("-")) ?? "command";
    throw new Error(`git ${subcommand} failed: ${result.stderr.trim().split("\n").slice(-2).join(" ") || `exit ${String(result.exitCode)}`}`);
  }
  return result.stdout.trim();
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

/** The new file content: a `[setup]` script (and a Test action) added to what the file already holds. */
export function environmentFileWithSetup(existing: string | null, script: string, testCommand: string | null, addTestAction: boolean): string {
  if (script.includes("'''")) throw new EnvironmentRequestError("The script contains ''' and cannot be saved safely.");
  const base = existing === null ? "version = 1\n" : existing.endsWith("\n") ? existing : `${existing}\n`;
  const parts = [base, `\n[setup]\nscript = '''\n${script.replace(/\n+$/u, "")}\n'''\n`];
  if (testCommand && addTestAction) parts.push(`\n[[actions]]\nname = "Test"\ncommand = ${JSON.stringify(testCommand)}\nicon = "test"\n`);
  return parts.join("");
}

export function createEnvironmentSetupOperations(options: CreateEnvironmentSetupOptions = {}): EnvironmentSetupOperations {
  const log = createServiceLogger("environment-setup");
  const folderTrust = options.folderTrust ?? createFolderTrustSettingsAccess();
  const runner = options.runner ?? new EnvironmentProcessRunner();
  const baseEnv = options.baseEnv ?? process.env;
  const store = new Map<string, StoredVerification>();

  async function isTrusted(project: LocalProject): Promise<boolean> {
    try {
      return await folderTrust.isAutomationAllowed({
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      });
    } catch {
      return false; // fail closed
    }
  }

  async function repositoryOf(project: LocalProject): Promise<{ top: string; prefix: string } | null> {
    try {
      const top = await git(project.root, ["rev-parse", "--show-toplevel"], baseEnv);
      const prefix = await git(project.root, ["rev-parse", "--show-prefix"], baseEnv);
      return { top, prefix };
    } catch {
      return null;
    }
  }

  async function runStep(job: StoredVerification, step: EnvironmentSetupStepResult, cwd: string, worktreePath: string, timeoutMs: number): Promise<boolean> {
    step.status = "running";
    const run = runner.start({
      kind: "setup",
      targetId: `verify:${job.verification.verificationId}:${step.name}`,
      name: `Setup check: ${step.name}`,
      command: step.command,
      cwd,
      workspaceKey: job.project.workspaceKey,
      workspacePath: job.project.workspacePath,
      ...(job.project.workspaceIdentity ? { workspaceIdentity: job.project.workspaceIdentity } : {}),
      env: await buildRunEnv({ kind: "setup", projectRoot: job.project.root, definition: null, worktreePath, baseEnv }),
      timeoutMs,
    });
    const done = await runner.waitForExit(run.runId);
    const output = runner.getOutput(run.runId);
    step.outputTail = tail(output.chunks.map((chunk) => chunk.text).join(""));
    step.exitCode = done?.exitCode ?? null;
    const timedOut = done?.status === "failed" && /time limit/iu.test(done.error ?? "");
    step.status = done?.status === "succeeded" ? "succeeded" : timedOut ? "timed-out" : "failed";
    return step.status === "succeeded";
  }

  async function verify(job: StoredVerification): Promise<void> {
    const { verification: state, project } = job;
    const parent = options.worktreeParent ?? tmpdir();
    const worktreePath = join(parent, `orvlet-setup-${randomUUID()}`);
    let top: string | undefined;
    let added = false;
    let outcome: "passed" | "failed" = "failed";
    try {
      const repository = await repositoryOf(project);
      if (!repository) throw new Error("The project is not a Git repository, so there is no fresh worktree to check in.");
      top = repository.top;
      state.commit = await git(top, ["rev-parse", "HEAD"], baseEnv);
      await mkdir(parent, { recursive: true });
      await git(top, ["worktree", "add", "--detach", "--quiet", "--", worktreePath, "HEAD"], baseEnv);
      added = true;
      const cwd = repository.prefix ? join(worktreePath, repository.prefix) : worktreePath;
      const [install, test] = state.steps;
      const installed = await runStep(job, install!, cwd, worktreePath, INSTALL_TIMEOUT_MS);
      if (test) {
        if (installed) await runStep(job, test, cwd, worktreePath, TEST_TIMEOUT_MS);
        else test.status = "skipped";
      }
      outcome = state.steps.every((step) => step.status === "succeeded") ? "passed" : "failed";
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      for (const step of state.steps) if (step.status === "pending" || step.status === "running") step.status = "skipped";
    } finally {
      if (added && top) await git(top, ["worktree", "remove", "--force", "--", worktreePath], baseEnv).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      if (top) await git(top, ["worktree", "prune"], baseEnv).catch(() => undefined);
      // The result becomes final only once the fresh worktree is gone.
      state.worktreeRemoved = true;
      state.endedAt = Date.now();
      state.status = outcome;
      log.info(undefined, "Setup check finished", { verificationId: state.verificationId, status: state.status });
    }
  }

  return {
    async proposeSetup(ref: EnvironmentWorkspaceRef): Promise<EnvironmentSetupProposal> {
      const project = await resolveLocalProject(ref);
      const [file, repository] = await Promise.all([loadEnvironmentFile(project.root), repositoryOf(project)]);
      const base = {
        workspaceKey: project.workspaceKey,
        gitRepository: repository !== null,
        hasEnvironmentFile: file.status !== "missing",
        hasSetupScript: false,
        detections: [],
        script: "",
        testCommand: null,
        notes: [] as string[],
      };
      if (file.status === "invalid") return { ...base, notes: ["The environment file is invalid; fix it before a setup script can be added."] };
      if (file.status === "ok" && file.definition.setup) {
        return { ...base, hasSetupScript: true, notes: ["This project already has a setup script; nothing is proposed."] };
      }
      const detections = await inspectProjectForSetup(project.root);
      const notes: string[] = [];
      if (detections.length === 0) notes.push("No package manager was recognised at the top of the project folder, so no commands are proposed.");
      if (!repository) notes.push("The project is not a Git repository, so the commands cannot be checked in a fresh worktree.");
      return {
        ...base,
        detections,
        script: setupScriptFor(detections),
        testCommand: testCommandFor(detections),
        notes,
      };
    },

    async startSetupVerification(params) {
      const project = await resolveLocalProject(params);
      const script = requireText(params.script, "The setup script", MAX_SCRIPT_CHARS);
      const testCommand = params.testCommand ? requireText(params.testCommand, "The test command", MAX_COMMAND_CHARS) : null;
      if (!(await isTrusted(project))) throw new EnvironmentRequestError("Trust this folder before running its setup commands.");
      const file = await loadEnvironmentFile(project.root);
      if (file.status === "invalid") throw new EnvironmentRequestError("The environment file is invalid; fix it first.");
      if (file.status === "ok" && file.definition.setup) throw new EnvironmentRequestError("This project already has a setup script.");
      const verification: EnvironmentSetupVerification = {
        verificationId: randomUUID(),
        workspaceKey: project.workspaceKey,
        status: "running",
        scriptSha256: sha256(script),
        testCommand,
        steps: [
          { name: "Install", command: script, status: "pending", exitCode: null, outputTail: "" },
          ...(testCommand ? [{ name: "Test" as const, command: testCommand, status: "pending" as const, exitCode: null, outputTail: "" }] : []),
        ],
        worktreeRemoved: false,
        startedAt: Date.now(),
      };
      const job: StoredVerification = { verification, project, script, fileHash: file.status === "ok" ? file.contentHash : "", saved: false };
      store.set(verification.verificationId, job);
      while (store.size > MAX_KEPT_VERIFICATIONS) store.delete(store.keys().next().value as string);
      void verify(job);
      return structuredClone(verification);
    },

    async getSetupVerification({ verificationId }) {
      const job = store.get(verificationId);
      return job ? structuredClone(job.verification) : null;
    },

    async saveVerifiedSetup(params) {
      if (params.approved !== true) throw new EnvironmentRequestError("Saving needs the user's approval of the verified script.");
      const job = store.get(params.verificationId);
      if (!job) throw new EnvironmentRequestError("That check is no longer available. Run it again.");
      const project = await resolveLocalProject(params);
      if (project.workspaceKey !== job.verification.workspaceKey) throw new EnvironmentRequestError("That check belongs to another project.");
      if (job.verification.status !== "passed") throw new EnvironmentRequestError("Only a script that passed its check in a fresh worktree can be saved.");
      if (job.saved) throw new EnvironmentRequestError("That script was already saved.");
      if (sha256(job.script) !== job.verification.scriptSha256) throw new EnvironmentRequestError("The script does not match the one that was checked.");
      const file = await loadEnvironmentFile(project.root);
      const currentHash = file.status === "ok" ? file.contentHash : file.status === "missing" ? "" : "invalid";
      if (currentHash !== job.fileHash) throw new EnvironmentRequestError("The environment file changed since the check. Run the check again.");
      if (file.status === "ok" && file.definition.setup) throw new EnvironmentRequestError("This project already has a setup script.");
      const path = environmentFilePath(project.root);
      let existing: string | null = null;
      if (file.status === "ok") existing = await readFile(path, "utf8");
      const hasTestAction = file.status === "ok" && file.definition.actions.some((action) => action.id === "test");
      const content = environmentFileWithSetup(existing, job.script, job.verification.testCommand, !hasTestAction);
      const parsed = parseEnvironmentFile(content);
      if (!parsed.ok || parsed.definition.setup?.script.trim() !== job.script.trim()) {
        throw new EnvironmentRequestError("The environment file would not be valid with this script; nothing was written.");
      }
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      try {
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      job.saved = true;
      log.info(undefined, "Verified setup script saved", { workspaceKey: project.workspaceKey });
      const saved = await loadEnvironmentFile(project.root);
      return {
        filePath: path,
        contentHash: saved.status === "ok" || saved.status === "invalid" ? saved.contentHash : "",
        scriptSha256: job.verification.scriptSha256,
        addedTestAction: Boolean(job.verification.testCommand && !hasTestAction),
      };
    },
  };
}

/** Adds the setup assistant operations to the environment service so `IEnvironmentService` is one channel. */
export function withEnvironmentSetupOperations<T extends object>(service: T, options: CreateEnvironmentSetupOptions = {}): T & EnvironmentSetupOperations {
  return Object.assign(service, createEnvironmentSetupOperations(options));
}

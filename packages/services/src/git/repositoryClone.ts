/**
 * Clone a repository with the user's own Git (specs/repository-clone-and-discovery.md). Jobs live
 * in this Host's memory only; the dialog polls their status. No credential is asked for, stored or
 * logged: the URL may not carry one, and Git's own credential helper and SSH agent do the rest.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  isSshRefusal,
  parseCloneProgressLine,
  resolveGhqClonePath,
  sshCloneUrlToHttps,
  redactCloneOutputLine,
  validateCloneUrl,
  type ClonePhase,
  type CloneRepositoryRequest,
  type CloneRepositoryStart,
  type CloneStatus,
} from "@orvlet/shared";
import { prepareGuardedGit } from "./providers/gitCommandProvider.js";
import { createGitEnvironmentProvider, type GitEnvironmentProvider } from "./providers/gitEnvironmentProvider.js";

const MAX_RUNNING_CLONES = 4;
const FINISHED_JOB_RETENTION_MS = 10 * 60 * 1000;
const STDERR_TAIL_LINES = 20;
const CANCEL_KILL_GRACE_MS = 3_000;

export interface RepositoryCloneService {
  cloneRepository(request: CloneRepositoryRequest): Promise<CloneRepositoryStart>;
  getCloneStatus(params: { cloneId: string }): Promise<CloneStatus | null>;
  cancelClone(params: { cloneId: string }): Promise<void>;
  disposeAll(): void;
}

interface CloneJob {
  status: CloneStatus;
  child: ChildProcess | null;
  createdDestination: boolean;
  stderrTail: string[];
  finishedAt: number | null;
  cancelRequested: boolean;
  /** Set once an unsuccessful end is being recorded; the folder is removed before the state turns terminal. */
  settling: boolean;
}

export interface RepositoryCloneServiceOptions {
  environmentProvider?: GitEnvironmentProvider;
  /**
   * Tests only: accept an absolute local path as the source and allow Git's `file` protocol. Never
   * set by the Local Host, settings or RPC (spec: "Tests only").
   */
  allowFileProtocolForTesting?: boolean;
  /** Tests only: maps the HTTPS fallback URL to a local source (needs allowFileProtocolForTesting). */
  httpsFallbackSourceForTesting?: (httpsUrl: string) => string;
  /** Tests only: maps a validated remote URL to a local bare repo path (needs allowFileProtocolForTesting). */
  cloneSourceForTesting?: (url: string) => string;
}

export type CloneDestinationCheck = { ok: true; destination: string; parentExists: true } | { ok: false; reason: string };

/** The destination must be absolute, not option-looking, with an existing parent and no non-empty folder at the target. */
export async function checkCloneDestination(
  destination: string,
  options?: { allowMissingAncestorsUnder?: string },
): Promise<CloneDestinationCheck> {
  const trimmed = destination.trim();
  if (!trimmed) return { ok: false, reason: "Choose a destination folder." };
  if (trimmed.startsWith("-")) return { ok: false, reason: "The destination cannot start with “-”." };
  if (!isAbsolute(trimmed)) return { ok: false, reason: "The destination must be an absolute path." };
  if ([...trimmed].some((char) => (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f")) {
    return { ok: false, reason: "The destination contains control characters." };
  }
  const normalized = resolve(trimmed);
  if (options?.allowMissingAncestorsUnder) {
    const root = resolve(options.allowMissingAncestorsUnder);
    const rel = relative(root, normalized);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, reason: "The resolved destination escapes the clone root." };
    }
    try {
      const rootInfo = await stat(root);
      if (!rootInfo.isDirectory()) return { ok: false, reason: "The clone root is not a folder." };
    } catch {
      return { ok: false, reason: "The clone root folder does not exist." };
    }
  } else {
    try {
      const parent = await stat(dirname(normalized));
      if (!parent.isDirectory()) return { ok: false, reason: "The destination's parent is not a folder." };
    } catch {
      return { ok: false, reason: "The destination's parent folder does not exist." };
    }
  }
  try {
    const target = await stat(normalized);
    if (!target.isDirectory()) return { ok: false, reason: "A file with that name already exists." };
    const entries = await readdir(normalized);
    if (entries.length > 0) return { ok: false, reason: "The destination folder is not empty." };
  } catch {
    // Missing target: Git creates it.
  }
  return { ok: true, destination: normalized, parentExists: true };
}

function buildCloneEnv(base: NodeJS.ProcessEnv, allowFile: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_ALLOW_PROTOCOL: allowFile ? "https:ssh:file" : "https:ssh",
    GIT_TERMINAL_PROMPT: "0",
  };
  if (!base.GIT_SSH_COMMAND && !base.GIT_SSH) {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  return env;
}

export function buildCloneArgs(url: string, destination: string, allowFile: boolean): string[] {
  return [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "protocol.ssh.allow=always",
    ...(allowFile ? ["-c", "protocol.file.allow=always"] : []),
    "-c",
    "core.fsmonitor=false",
    "clone",
    "--progress",
    "--no-recurse-submodules",
    "--",
    url,
    destination,
  ];
}

export function createRepositoryCloneService(options: RepositoryCloneServiceOptions = {}): RepositoryCloneService {
  const environment = options.environmentProvider ?? createGitEnvironmentProvider();
  const allowFile = options.allowFileProtocolForTesting === true;
  const jobs = new Map<string, CloneJob>();

  function pruneFinished(now: number): void {
    for (const [id, job] of jobs) {
      if (job.finishedAt !== null && now - job.finishedAt > FINISHED_JOB_RETENTION_MS) jobs.delete(id);
    }
  }

  async function removeCreatedDestination(job: CloneJob): Promise<void> {
    if (!job.createdDestination) return;
    await rm(job.status.destination, { recursive: true, force: true }).catch(() => undefined);
  }

  function finish(job: CloneJob, state: CloneStatus["state"], error?: string): void {
    if (job.finishedAt !== null) return;
    job.finishedAt = Date.now();
    job.child = null;
    job.status = {
      ...job.status,
      state,
      ...(state === "succeeded" ? { phase: "done" as ClonePhase, percent: 100 } : {}),
      ...(error ? { error } : {}),
    };
  }

  /**
   * Record a failed or cancelled clone only after the folder it created is gone, so a status poll
   * never reports a terminal state while that folder still exists.
   */
  async function finishAfterCleanup(job: CloneJob, state: "failed" | "cancelled", error?: string): Promise<void> {
    if (job.finishedAt !== null || job.settling) return;
    job.settling = true;
    job.child = null;
    await removeCreatedDestination(job);
    finish(job, state, error);
  }

  return {
    async cloneRepository(request) {
      pruneFinished(Date.now());
      const running = [...jobs.values()].filter((job) => job.status.state === "running").length;
      if (running >= MAX_RUNNING_CLONES) {
        return { ok: false, reason: "Four clones are already running. Wait for one to finish." };
      }
      let url = request.url.trim();
      const layout = request.layout ?? "flat";
      const isLocalTestSource = allowFile && isAbsolute(url) && !url.startsWith("-");
      if (!isLocalTestSource) {
        const validation = validateCloneUrl(url);
        if (!validation.ok) return { ok: false, reason: validation.reason };
        url = validation.url;
      }
      let targetDestination = request.destination;
      let allowMissingAncestorsUnder: string | undefined;
      if (layout === "ghq") {
        const ghq = resolveGhqClonePath(request.destination, url);
        if (!ghq.ok) return { ok: false, reason: ghq.reason };
        targetDestination = ghq.destination;
        allowMissingAncestorsUnder = request.destination.trim();
      }
      const destinationCheck = await checkCloneDestination(
        targetDestination,
        allowMissingAncestorsUnder ? { allowMissingAncestorsUnder } : undefined,
      );
      if (!destinationCheck.ok) return { ok: false, reason: destinationCheck.reason };
      const destination = destinationCheck.destination;
      if ([...jobs.values()].some((job) => job.status.state === "running" && job.status.destination === destination)) {
        return { ok: false, reason: "A clone into that folder is already running." };
      }
      const gitBinary = await environment.resolveGitBinary();
      if (!gitBinary) return { ok: false, reason: "Git is not installed or not on PATH." };

      let createdDestination = false;
      try {
        await stat(destination);
      } catch {
        await mkdir(destination, { recursive: layout === "ghq" });
        createdDestination = true;
      }

      const cloneId = randomUUID();
      const job: CloneJob = {
        status: { cloneId, state: "running", phase: "starting", percent: null, destination },
        child: null,
        createdDestination,
        stderrTail: [],
        finishedAt: null,
        cancelRequested: false,
        settling: false,
      };
      jobs.set(cloneId, job);

      const httpsUrl = request.allowHttpsFallback === true ? sshCloneUrlToHttps(url) : null;
      let fellBack = false;

      // A user action (specs/git-hardening.md): the user's credential helper and SSH setup apply. Git
      // runs inside the new, empty destination with discovery stopped at its parent, so a repository
      // that happens to enclose the destination contributes no configuration.
      const launchAttempt = async (attemptUrl: string): Promise<void> => {
        let launch: { file: string; args: string[]; env: NodeJS.ProcessEnv; verify: () => Promise<void> };
        try {
          const base = environment.createCommandEnv();
          launch = await prepareGuardedGit(destination, buildCloneArgs(attemptUrl, destination, allowFile), {
            trust: "user-action",
            baseEnv: base,
            env: { ...buildCloneEnv(base, allowFile), GIT_CEILING_DIRECTORIES: dirname(destination) },
            gitBinary,
          });
          await launch.verify();
        } catch (error) {
          await finishAfterCleanup(job, "failed", `Could not run Git: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        const child = spawn(launch.file, launch.args, {
          cwd: destination,
          env: launch.env,
          stdio: ["ignore", "ignore", "pipe"],
        });
        job.child = child;
        let pending = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          pending += chunk;
          const parts = pending.split(/[\r\n]/);
          pending = parts.pop() ?? "";
          for (const part of parts) {
            const line = part.trim();
            if (!line) continue;
            const progress = parseCloneProgressLine(line);
            if (progress) {
              job.status = { ...job.status, phase: progress.phase, percent: progress.percent };
              continue;
            }
            job.stderrTail.push(redactCloneOutputLine(line));
            if (job.stderrTail.length > STDERR_TAIL_LINES) job.stderrTail.shift();
          }
        });
        child.once("error", (error) => {
          void finishAfterCleanup(job, "failed", `Could not run Git: ${error.message}`);
        });
        child.once("close", (code, signal) => {
          if (job.settling) return;
          if (job.cancelRequested) {
            void finishAfterCleanup(job, "cancelled");
            return;
          }
          if (code === 0) {
            finish(job, "succeeded");
            return;
          }
          // One visible fallback, only when the user allowed it and the server refused our SSH key or host.
          if (httpsUrl && !fellBack && isSshRefusal(job.stderrTail.join("\n"))) {
            fellBack = true;
            job.child = null;
            job.stderrTail = [];
            job.status = { ...job.status, phase: "starting", percent: null, fellBackToHttps: true };
            void (async () => {
              await rm(destination, { recursive: true, force: true }).catch(() => undefined);
              await mkdir(destination).catch(() => undefined);
              if (job.cancelRequested) {
                await finishAfterCleanup(job, "cancelled");
                return;
              }
              await launchAttempt(allowFile && options.httpsFallbackSourceForTesting ? options.httpsFallbackSourceForTesting(httpsUrl) : httpsUrl);
            })();
            return;
          }
          const detail = job.stderrTail.filter((line) => /fatal|error|denied|not found|could not/i.test(line));
          const message =
            (detail.length > 0 ? detail : job.stderrTail).slice(-3).join("\n") ||
            (signal ? `Git was stopped (${signal}).` : `Git exited with status ${code}.`);
          void finishAfterCleanup(job, "failed", message);
        });
      };
      await launchAttempt(allowFile && options.cloneSourceForTesting ? options.cloneSourceForTesting(url) : url);
      return { ok: true, cloneId, destination };
    },

    async getCloneStatus({ cloneId }) {
      return jobs.get(cloneId)?.status ?? null;
    },

    async cancelClone({ cloneId }) {
      const job = jobs.get(cloneId);
      if (!job || job.status.state !== "running") return;
      job.cancelRequested = true;
      if (!job.child) return;
      const child = job.child;
      child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, CANCEL_KILL_GRACE_MS);
      timer.unref();
    },

    disposeAll() {
      for (const job of jobs.values()) {
        if (job.status.state === "running" && job.child) {
          job.cancelRequested = true;
          job.child.kill("SIGTERM");
        }
      }
    },
  };
}

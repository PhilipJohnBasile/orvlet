// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One commit per finished plan step, only when the step provably owns the change
// (specs/auto-commit.md, "Plan steps"). Opt-in per local project. When a todo step becomes
// in_progress the Host records HEAD and the uncommitted paths with their content hashes (a work
// window); when it becomes completed it commits exactly the paths that changed inside the window,
// adopts commits made during it, and otherwise skips with a reason and the path list.
import { lstat, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AutoCommitOutcome } from "@orvlet/shared";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { runCommitChecks } from "./autoCommitChecks.js";
import type { AutoCommitStore } from "./autoCommitService.js";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { CheckSandboxProvider } from "./verifyCommand.js";
import { isLocal, statusPaths, stepKeys, workspaceKeyOf } from "./planStepTypes.js";
import type { FinishedPlanStep, PlanStepInput, PlanStepStatus, PlanStepTarget, StepFlags } from "./planStepTypes.js";
import { stepCommitSubject } from "./planStepSubject.js";
export { stepCommitSubject } from "./planStepSubject.js";
export type { FinishedPlanStep, PlanStepInput, PlanStepStatus, PlanStepTarget } from "./planStepTypes.js";

const MAX_FILES = 200;
const MAX_BASELINE_PATHS = 200;
const MAX_ADOPTED = 50;
const MAX_REMEMBERED_SESSIONS = 200;

interface Baseline {
  head: string;
  root: string;
  scope: string;
  /** Uncommitted path (repository-relative) to the hash of its working-tree content ("deleted" when absent). */
  dirty: Map<string, string>;
}

interface StepWindow {
  key: string;
  workspaceKey: string;
  target: PlanStepTarget;
  title: string;
  /** Another window of this workspace was open at any time while this one was (sticky). */
  shared: boolean;
  baseline: Promise<Baseline | null>;
}

export interface PlanStepCommitOptions {
  store: AutoCommitStore;
  /** Called for each finished step of a project that turned on plan-step reviews; never throws into the engine. */
  onStepFinished?: (step: FinishedPlanStep) => void;
  sandbox?: CheckSandboxProvider;
  git?: GitCommandProvider;
  now?: () => number;
  log?: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
}

export function createPlanStepCommitEngine(options: PlanStepCommitOptions) {
  const git = options.git ?? createGitCommandProvider();
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  /** The last statuses seen per session, by step key. */
  const known = new Map<string, Map<string, PlanStepStatus>>();
  /** Open windows by workspace, then step key (`<sessionId>\0<step key>`). */
  const windows = new Map<string, Map<string, StepWindow>>();
  /** Paths committed by step commits, per session, until the turn commit drains them. */
  const committed = new Map<string, Set<string>>();
  const queues = new Map<string, Promise<unknown>>();

  const run = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
    await git.run({
      cwd,
      args,
      trust: "internal-write",
      timeoutMs: 60_000,
      maxOutputBytes: 16 * 1024 * 1024,
      ...(env ? { env } : {}),
    });
  const ok = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => {
    const result = await run(cwd, args, env);
    if (result.exitCode !== 0 || result.timedOut) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
    return result.stdout;
  };

  const pending = new Map<string, number>();
  /** Baselines being taken outside the queue, so `idle` can wait for them. */
  const capturing = new Set<Promise<unknown>>();
  function enqueue<T>(workspaceKey: string, task: () => Promise<T>): Promise<T> {
    pending.set(workspaceKey, (pending.get(workspaceKey) ?? 0) + 1);
    const next = (queues.get(workspaceKey) ?? Promise.resolve()).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      const left = (pending.get(workspaceKey) ?? 1) - 1;
      if (left <= 0) pending.delete(workspaceKey);
      else pending.set(workspaceKey, left);
    });
    queues.set(workspaceKey, tail);
    return next;
  }

  /** Uncommitted paths (inside the project folder) and the hash of each one's working-tree content. */
  async function readDirty(root: string, scope: string): Promise<Map<string, string> | null> {
    const status = await run(root, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"]);
    if (status.exitCode !== 0) return null;
    const dirty = new Map<string, string>(statusPaths(status.stdout, scope).map((path) => [path, ""]));
    if (dirty.size > MAX_BASELINE_PATHS) return null;
    for (const path of dirty.keys()) {
      const full = join(root, path);
      const info = await lstat(full).catch(() => null);
      if (!info) {
        dirty.set(path, "deleted");
      } else if (info.isDirectory()) {
        dirty.set(path, "directory");
      } else {
        dirty.set(path, (await ok(root, ["hash-object", "--no-filters", "--", `${path}`])).trim());
      }
    }
    return dirty;
  }

  async function captureBaseline(target: PlanStepTarget): Promise<Baseline | null> {
    try {
      const inside = await run(target.workspacePath, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return null;
      const root = (await ok(target.workspacePath, ["rev-parse", "--show-toplevel"])).trim();
      const scope = (await ok(target.workspacePath, ["rev-parse", "--show-prefix"])).trim();
      const head = await run(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      if (head.exitCode !== 0) return null;
      const dirty = await readDirty(root, scope);
      return dirty ? { head: head.stdout.trim(), root, scope, dirty } : null;
    } catch (error) {
      log("warn", "plan step baseline failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  async function recentSubjects(root: string): Promise<string[]> {
    const result = await run(root, ["log", "-20", "--no-merges", "--format=%s"]);
    return result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  }

  async function settleStep(window: StepWindow, flags: StepFlags): Promise<void> {
    const workspace = {
      workspacePath: window.target.workspacePath,
      ...(window.target.workspaceIdentity ? { workspaceIdentity: window.target.workspaceIdentity } : {}),
    };
    const outcome = async (
      status: AutoCommitOutcome["status"],
      message: string,
      files: string[] = [],
      commitId?: string,
      checks?: AutoCommitOutcome["checks"],
    ) =>
      await options.store.record(workspace, {
        at: now(),
        taskId: window.target.sessionId,
        status,
        message,
        step: window.title.slice(0, 500),
        files: files.slice(0, MAX_FILES),
        ...(commitId ? { commitId } : {}),
        ...(checks && checks.length > 0 ? { checks } : {}),
      });
    const baseline = await window.baseline;
    const notify = (step: FinishedPlanStep) => {
      if (!flags.review) return;
      try {
        options.onStepFinished?.(step);
      } catch (error) {
        log("warn", "plan step review hook failed", { error: error instanceof Error ? error.message : String(error) });
      }
    };
    if (!baseline) {
      notify({ target: window.target, title: window.title, scope: null, reason: "The step was not seen starting, so its changes cannot be attributed." });
      if (!flags.commit) return;
      // Without a recorded window nothing can be attributed to this step: keep the path list only.
      const root = await run(workspace.workspacePath, ["rev-parse", "--show-toplevel"]);
      const dirty = root.exitCode === 0 ? await readDirty(root.stdout.trim(), "").catch(() => null) : null;
      await outcome("skipped", "The step was not seen starting, so its changes cannot be attributed; nothing was committed.", dirty ? [...dirty.keys()] : []);
      return;
    }
    const { root, scope } = baseline;
    const current = await readDirty(root, scope);
    if (!current) {
      await outcome("skipped", "The uncommitted paths could not be read; nothing was committed.");
      return;
    }
    const head = (await ok(root, ["rev-parse", "--verify", "HEAD"])).trim();
    // Commits made during the window (HEAD moved forward from the baseline).
    const adopted: Array<{ id: string; subject: string; paths: Set<string> }> = [];
    let historyRewritten = false;
    if (head !== baseline.head) {
      const forward = await run(root, ["merge-base", "--is-ancestor", baseline.head, head]);
      if (forward.exitCode === 0) {
        const listed = (await ok(root, ["rev-list", "--reverse", `--max-count=${MAX_ADOPTED}`, `${baseline.head}..${head}`])).split("\n").filter(Boolean);
        for (const id of listed) {
          const subject = (await ok(root, ["show", "-s", "--format=%s", id])).trim();
          const names = (await ok(root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", "--root", id])).split("\0").filter(Boolean);
          adopted.push({ id, subject, paths: new Set(names) });
        }
      } else {
        historyRewritten = true;
      }
    }
    const adoptedPaths = new Set(adopted.flatMap((commit) => [...commit.paths]));
    // Paths changed inside the window, and earlier uncommitted paths that changed again.
    const delta: string[] = [];
    for (const path of current.keys()) if (!baseline.dirty.has(path)) delta.push(path);
    const changedAgain: string[] = [];
    for (const [path, before] of baseline.dirty) {
      const after = current.get(path);
      if (after === undefined ? !adoptedPaths.has(path) : after !== before) changedAgain.push(path);
    }
    const sharedBy = window.shared;
    const pathList = [...new Set([...delta, ...changedAgain])].sort();
    notify(
      window.shared
        ? { target: window.target, title: window.title, scope: null, reason: "Another task was working in this project while the step ran, so the changes cannot be attributed to this step." }
        : historyRewritten
          ? { target: window.target, title: window.title, scope: null, reason: "The branch no longer continues from where the step started." }
          : {
              target: window.target,
              title: window.title,
              scope: { root, prefix: scope, baselineHead: baseline.head, paths: [...new Set([...pathList, ...adoptedPaths])].sort() },
            },
    );
    if (!flags.commit) return;
    const adoptedMessage = adopted.length === 0 ? "" : `Adopted ${adopted.length} commit${adopted.length === 1 ? "" : "s"} made during the step: ${adopted[adopted.length - 1]!.subject}`;
    const rememberCommitted = (paths: readonly string[]) => {
      const set = committed.get(window.target.sessionId) ?? new Set<string>();
      for (const path of paths) set.add(path);
      for (const commit of adopted) for (const path of commit.paths) set.add(path);
      committed.delete(window.target.sessionId);
      committed.set(window.target.sessionId, set);
      while (committed.size > MAX_REMEMBERED_SESSIONS) committed.delete(committed.keys().next().value!);
    };
    const finishWithoutCommit = async (reason: string) => {
      if (adopted.length > 0 && !sharedBy) {
        rememberCommitted([]);
        const suffix = pathList.length > 0 ? ` ${reason} Not committed: ${pathList.length} path${pathList.length === 1 ? "" : "s"}.` : "";
        await outcome("committed", `${adoptedMessage}.${suffix}`.slice(0, 4000), pathList, adopted[adopted.length - 1]!.id);
        return;
      }
      await outcome("skipped", `${reason} Nothing was committed.`, pathList);
    };
    if (historyRewritten) {
      await finishWithoutCommit("The branch no longer continues from where the step started.");
      return;
    }
    if (delta.length === 0 && adopted.length === 0 && changedAgain.length === 0) {
      await outcome("skipped", "The step changed nothing; nothing was committed.");
      return;
    }
    if (sharedBy) {
      await outcome("skipped", "Another task was working in this project while the step ran, so the changes cannot be attributed to this step; nothing was committed.", pathList);
      return;
    }
    if (changedAgain.length > 0) {
      await finishWithoutCommit("Uncommitted changes that were there when the step started changed again, so the step cannot be proven to own its change.");
      return;
    }
    if (delta.length === 0) {
      await finishWithoutCommit("");
      return;
    }
    if (delta.length > MAX_FILES) {
      await finishWithoutCommit(`More than ${MAX_FILES} paths changed.`);
      return;
    }
    const gitDir = (await ok(root, ["rev-parse", "--absolute-git-dir"])).trim();
    const branchRef = await run(root, ["symbolic-ref", "--quiet", "HEAD"]);
    if (branchRef.exitCode !== 0) {
      await finishWithoutCommit("HEAD is detached.");
      return;
    }
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
      if (await stat(join(gitDir, marker)).then(() => true, () => false)) {
        await finishWithoutCommit("A merge, rebase or cherry-pick is in progress.");
        return;
      }
    }
    const { settings } = await options.store.get(workspace);
    const { checks, failure } = await runCommitChecks(settings, workspace, workspace.workspacePath, options.sandbox);
    if (failure) {
      await outcome("verification-failed", failure, delta, undefined, checks);
      return;
    }
    const index = join(gitDir, `orvlet-plan-step-index-${now()}-${Math.floor(Math.random() * 1e6)}`);
    const messageFile = `${index}.msg`;
    try {
      const subject = stepCommitSubject(window.title, await recentSubjects(root));
      const env = { GIT_INDEX_FILE: index };
      // The commit is built in a temporary index from HEAD, so what the user staged is never part of it.
      await ok(root, ["read-tree", head], env);
      await ok(root, ["add", "-A", "--", ...delta.map((path) => `:(literal)${path}`)], env);
      const tree = (await ok(root, ["write-tree"], env)).trim();
      const headTree = (await ok(root, ["rev-parse", `${head}^{tree}`])).trim();
      if (tree === headTree) {
        await finishWithoutCommit("The step's paths already match HEAD.");
        return;
      }
      await atomicWriteText(messageFile, `${subject}\n`);
      const commit = (await ok(root, ["commit-tree", tree, "-p", head, "-F", messageFile])).trim();
      await ok(root, ["update-ref", "-m", "orvlet: automatic commit after a plan step", branchRef.stdout.trim(), commit, head]);
      // Only these paths move in the user's index; anything else the user staged stays staged.
      await ok(root, ["reset", "-q", "--", ...delta.map((path) => `:(literal)${path}`)]);
      rememberCommitted(delta);
      log("info", "plan step commit", { files: delta.length, adopted: adopted.length });
      await outcome("committed", adopted.length > 0 ? `${subject} (also adopted ${adopted.length} commit${adopted.length === 1 ? "" : "s"} made during the step)` : subject, delta, commit, checks);
    } catch (error) {
      await outcome("failed", `The commit failed: ${error instanceof Error ? error.message : String(error)}`, delta);
    } finally {
      await rm(index, { force: true });
      await rm(messageFile, { force: true });
    }
  }

  function closeWindow(workspaceKey: string, key: string): StepWindow | undefined {
    const map = windows.get(workspaceKey);
    const window = map?.get(key);
    if (map && window) {
      map.delete(key);
      if (map.size === 0) windows.delete(workspaceKey);
    }
    return window;
  }

  const engine = {
    /**
     * A task wrote its plan. Statuses are compared with the last ones seen for the session: a step
     * that became in_progress opens a window; one that became completed settles it. Never throws.
     */
    planUpdated(target: PlanStepTarget, steps: readonly PlanStepInput[]): void {
      try {
        if (!isLocal(target)) return;
        const workspaceKey = workspaceKeyOf(target);
        const keys = stepKeys(steps);
        const before = known.get(target.sessionId);
        const after = new Map<string, PlanStepStatus>(keys.map((key, position) => [key, steps[position]!.status]));
        known.delete(target.sessionId);
        known.set(target.sessionId, after);
        while (known.size > MAX_REMEMBERED_SESSIONS) known.delete(known.keys().next().value!);
        if (!before) {
          // First plan seen for this session: remember it; steps already in_progress get no window
          // (their start was not observed) and steps already completed are history.
          if (!steps.some((step) => step.status === "in_progress")) return;
        }
        const opening: Array<{ key: string; title: string }> = [];
        const settling: StepWindow[] = [];
        const noBaseline: Array<{ title: string }> = [];
        for (const [position, step] of steps.entries()) {
          const key = keys[position]!;
          const windowKey = `${target.sessionId}\u0000${key}`;
          const previous = before?.get(key);
          if (step.status === "in_progress") {
            if (previous !== "in_progress") opening.push({ key: windowKey, title: step.title });
          } else if (step.status === "completed") {
            if (previous === "in_progress") {
              const closed = closeWindow(workspaceKey, windowKey);
              if (closed) settling.push(closed);
            } else if (previous === "pending") {
              noBaseline.push({ title: step.title });
            }
          } else {
            // Demoted or reopened: the window is dropped.
            closeWindow(workspaceKey, windowKey);
          }
        }
        // Steps that vanished from the plan lose their windows.
        for (const key of before?.keys() ?? []) {
          if (!after.has(key)) closeWindow(workspaceKey, `${target.sessionId}\u0000${key}`);
        }
        const needsSettings = opening.length > 0 || settling.length > 0 || noBaseline.length > 0;
        if (!needsSettings) return;
        const workspace = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };
        // Opened synchronously, so a window cannot be missed by one that closes right after.
        const opened: StepWindow[] = [];
        const enabled = options.store.get(workspace).then(
          (state): StepFlags => ({ commit: state.settings.commitPlanSteps === true, review: state.settings.reviewPlanSteps === true }),
          (): StepFlags => ({ commit: false, review: false }),
        );
        for (const entry of opening) {
          const map = windows.get(workspaceKey) ?? new Map<string, StepWindow>();
          windows.set(workspaceKey, map);
          const window: StepWindow = {
            key: entry.key,
            workspaceKey,
            target,
            title: entry.title,
            shared: map.size > 0,
            baseline: Promise.resolve(null),
          };
          for (const other of map.values()) other.shared = true;
          map.set(entry.key, window);
          opened.push(window);
        }
        for (const window of settling) {
          void enqueue(workspaceKey, async () => {
            const flags = await enabled;
            if (!flags.commit && !flags.review) return;
            await settleStep(window, flags);
          }).catch((error: unknown) => log("warn", "plan step commit failed", { error: String(error) }));
        }
        for (const window of opened) {
          // With nothing queued the baseline is taken at once, so edits that follow the plan write are
          // not missed; otherwise it waits its turn behind the commits that move HEAD. A baseline is
          // needed when either plan-step commits or plan-step reviews are on.
          const wanted = enabled.then((flags) => flags.commit || flags.review);
          const taken = (pending.has(workspaceKey)
            ? enqueue(workspaceKey, async () => ((await wanted) ? await captureBaseline(target) : null))
            : Promise.all([wanted, captureBaseline(target)]).then(([on, baseline]) => (on ? baseline : null))
          ).catch(() => null);
          window.baseline = taken;
          capturing.add(taken);
          void taken.then(() => capturing.delete(taken));
        }
        for (const entry of noBaseline) {
          const window: StepWindow = { key: "", workspaceKey, target, title: entry.title, shared: false, baseline: Promise.resolve(null) };
          void enqueue(workspaceKey, async () => {
            const flags = await enabled;
            if (!flags.commit && !flags.review) return;
            await settleStep(window, flags);
          }).catch((error: unknown) => log("warn", "plan step commit failed", { error: String(error) }));
        }
      } catch (error) {
        log("warn", "plan step observation failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
    /** Resolves when the queued work of the workspace has finished (tests, turn commits). */
    async idle(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<void> {
      await Promise.all([queues.get(workspaceKeyOf(workspace)) ?? Promise.resolve(), ...capturing]);
    },
    /** The paths the session's step commits (and adopted commits) took, drained by the turn commit. */
    async drainCommittedPaths(target: PlanStepTarget): Promise<string[]> {
      await engine.idle(target);
      const set = committed.get(target.sessionId);
      committed.delete(target.sessionId);
      return set ? [...set] : [];
    },
    /** The session was deleted: forget what was known about its plan. */
    forgetSession(sessionId: string): void {
      known.delete(sessionId);
      committed.delete(sessionId);
    },
  };
  return engine;
}
export type PlanStepCommitEngine = ReturnType<typeof createPlanStepCommitEngine>;

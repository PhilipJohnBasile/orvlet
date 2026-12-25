// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the fixture repository.
// One scenario gets one private temporary Git repository with the scenario's files committed, so
// every Git signal has a known start; the repository is removed afterwards whether or not the
// scenario passed. Every Git process runs through the hardened helper at `internal-write`
// (specs/git-hardening.md), so no user configuration, hook, filter or driver touches the fixture.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SkillScenario } from "./scenario.js";

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const FIXTURE_COMMIT_MESSAGE = "Scenario fixture";
/** Prefix of the private directory one scenario owns. */
export const SCENARIO_WORKSPACE_PREFIX = "orvlet-skill-scenario-";

async function git(cwd: string, args: readonly string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const result = await runHardenedGit(cwd, args, {
      trust: "internal-write",
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_BUFFER,
    });
    if (result.exitCode === 0 && !result.abnormal) return { ok: true, out: result.stdout.trim() };
    return { ok: false, out: result.stderr.trim() || `git exited with code ${String(result.exitCode)}.` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, out: message.split("\n")[0] ?? message };
  }
}

/** Resolves a workspace-relative path, or `null` when it would leave the workspace. */
export function resolveInsideWorkspace(root: string, relativePath: string): string | null {
  if (isAbsolute(relativePath)) return null;
  const absolute = resolve(root, relativePath);
  const back = relative(root, absolute);
  if (back.length === 0 || back === ".." || back.startsWith(`..${"/"}`) || isAbsolute(back)) return null;
  return absolute;
}

export interface ScenarioWorkspace {
  path: string;
  /** Commits the fixture itself created; a commit beyond this count is the agent's work. */
  fixtureCommits: number;
  dispose(): Promise<void>;
}

/** Creates the scenario's repository: Git init, fixture files, one fixture commit. */
export async function prepareScenarioWorkspace(
  scenario: SkillScenario,
  options: { baseDirectory?: string } = {},
): Promise<ScenarioWorkspace> {
  const base = options.baseDirectory ?? tmpdir();
  const path = await mkdtemp(join(base, SCENARIO_WORKSPACE_PREFIX));
  const dispose = async (): Promise<void> => {
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    const init = await git(path, ["init", "-q"]);
    if (!init.ok) throw new Error(`Git init failed: ${init.out}`);
    await git(path, ["config", "user.email", "scenario@example.invalid"]);
    await git(path, ["config", "user.name", "Scenario Fixture"]);
    for (const [relativePath, content] of Object.entries(scenario.workspace.files)) {
      const target = resolveInsideWorkspace(path, relativePath);
      if (!target) throw new Error(`${relativePath} leaves the scenario workspace.`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    let fixtureCommits = 0;
    if (scenario.workspace.commit) {
      const staged = await git(path, ["add", "-A"]);
      if (!staged.ok) throw new Error(`Git add failed: ${staged.out}`);
      const committed = await git(path, ["commit", "-q", "-m", FIXTURE_COMMIT_MESSAGE]);
      if (!committed.ok) throw new Error(`Git commit failed: ${committed.out}`);
      fixtureCommits = 1;
    }
    return { path, fixtureCommits, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export interface WorkspaceFileSignal {
  path: string;
  exists: boolean;
  content: string | null;
  /** A path that would leave the workspace is refused, exactly like a failing assertion. */
  refused?: boolean;
}

export interface WorkspaceSignals {
  files: WorkspaceFileSignal[];
  git: {
    probed: boolean;
    detail?: string;
    branch?: string;
    status: string[];
    commitCount?: number;
    messages: string[];
  };
}

/** Reads the files and Git state the expectations are checked against. */
export async function probeWorkspace(
  workspace: ScenarioWorkspace,
  scenario: SkillScenario,
): Promise<WorkspaceSignals> {
  const files: WorkspaceFileSignal[] = [];
  for (const expectation of scenario.expect.files ?? []) {
    const target = resolveInsideWorkspace(workspace.path, expectation.path);
    if (!target) {
      files.push({ path: expectation.path, exists: false, content: null, refused: true });
      continue;
    }
    try {
      const content = await readFile(target, "utf8");
      files.push({ path: expectation.path, exists: true, content });
    } catch {
      files.push({ path: expectation.path, exists: false, content: null });
    }
  }
  const branch = await git(workspace.path, ["branch", "--show-current"]);
  if (!branch.ok) {
    return {
      files,
      git: { probed: false, detail: branch.out, status: [], messages: [] },
    };
  }
  const status = await git(workspace.path, ["status", "--porcelain"]);
  const count = await git(workspace.path, ["rev-list", "--count", "HEAD"]);
  const messages = await git(workspace.path, ["log", "--format=%s", "-n", "200"]);
  if (!status.ok || !count.ok || !messages.ok) {
    return {
      files,
      git: {
        probed: false,
        detail: [status.out, count.out, messages.out].filter(Boolean).join("; "),
        status: [],
        messages: [],
      },
    };
  }
  return {
    files,
    git: {
      probed: true,
      branch: branch.out,
      status: status.out === "" ? [] : status.out.split("\n"),
      commitCount: Number(count.out),
      messages: messages.out === "" ? [] : messages.out.split("\n"),
    },
  };
}

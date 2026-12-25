// Coverage audit of prompt experiments (specs/trace-evaluation-experiments.md, "Audit before
// comparison"): each case's assertions run on a fresh worktree of its pinned fixture before any
// agent starts. An assertion that already passes there cannot tell a finished task from no work.
// Assertions run in file order, as after an agent run; the worktree is always removed.
import { join } from "node:path";
import type { EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import type { CoverageProbe } from "@orvlet/shared/evaluation-experiment-audit";
import { runAssertion } from "./assertions.js";
import { createEvaluationWorktree, removeEvaluationWorktree, resolveFixtureCommit } from "./git.js";

export async function probeCasesOnUnchangedFixture(options: {
  projectRoot: string;
  cases: readonly EvaluationCaseEntry[];
  /** A private folder outside Orvlet storage for the probe worktrees. */
  worktreeRoot: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<CoverageProbe[]> {
  const env = options.env ?? process.env;
  const probes: CoverageProbe[] = [];
  for (const [index, entry] of options.cases.entries()) {
    if (options.signal?.aborted) break;
    const fixture = await resolveFixtureCommit(options.projectRoot, entry.fixture ?? "HEAD");
    if ("error" in fixture) {
      probes.push({ caseName: entry.name, assertions: [], error: fixture.error });
      continue;
    }
    const worktree = join(options.worktreeRoot, `coverage-${index + 1}`);
    try {
      await createEvaluationWorktree(options.projectRoot, worktree, fixture.commit);
      const assertions: CoverageProbe["assertions"] = [];
      for (const assertion of entry.assertions) {
        const outcome = await runAssertion({
          assertion,
          worktree,
          projectRoot: options.projectRoot,
          fixtureCommit: fixture.commit,
          env,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        assertions.push({ description: outcome.description, passedUnchanged: outcome.passed, ...(outcome.detail ? { detail: outcome.detail.slice(-400) } : {}) });
      }
      probes.push({ caseName: entry.name, assertions });
    } catch (error) {
      probes.push({ caseName: entry.name, assertions: [], error: error instanceof Error ? error.message : String(error) });
    } finally {
      await removeEvaluationWorktree(options.projectRoot, worktree);
    }
  }
  return probes;
}

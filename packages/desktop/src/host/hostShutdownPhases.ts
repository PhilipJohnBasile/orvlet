export interface HostShutdownPhase {
  name: string;
  run: () => Promise<void>;
  timeoutMs?: number;
}

export interface HostShutdownResult {
  exitCode: 0 | 1;
  failedPhases: string[];
  timedOutPhases: string[];
}

export interface HostShutdownPhaseOptions {
  phaseTimeoutMs: number;
  log: (message: string, details: Record<string, unknown>) => void;
}

export async function runHostShutdownPhases(
  phases: readonly HostShutdownPhase[],
  options: HostShutdownPhaseOptions,
): Promise<HostShutdownResult> {
  const failedPhases: string[] = [];
  const timedOutPhases: string[] = [];

  for (const phase of phases) {
    const startedAt = Date.now();
    const timeoutMs = Math.max(phase.timeoutMs ?? options.phaseTimeoutMs, 0);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const operation = phase.run().then(
      () => ({ kind: "completed" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    const deadline = new Promise<{ kind: "timed-out" }>((resolve) => {
      timeout = setTimeout(() => resolve({ kind: "timed-out" }), timeoutMs);
    });
    const result = await Promise.race([operation, deadline]);
    if (timeout) {
      clearTimeout(timeout);
    }

    if (result.kind === "timed-out") {
      timedOutPhases.push(phase.name);
      options.log("host shutdown phase timed out", {
        elapsedMs: Date.now() - startedAt,
        phase: phase.name,
        timeoutMs,
      });
      continue;
    }
    if (result.kind === "failed") {
      failedPhases.push(phase.name);
      options.log("host shutdown phase failed", {
        elapsedMs: Date.now() - startedAt,
        error: result.error,
        phase: phase.name,
      });
    }
  }

  return {
    exitCode: failedPhases.length > 0 || timedOutPhases.length > 0 ? 1 : 0,
    failedPhases,
    timedOutPhases,
  };
}

/**
 * Runs independent shutdown phase lanes concurrently via `Promise.allSettled` so a hung remote
 * disconnect lane cannot starve local CLI graceful cleanup in a sibling lane.
 */
export async function runHostShutdownPhasesParallel(
  phaseGroups: readonly (readonly HostShutdownPhase[])[],
  options: HostShutdownPhaseOptions,
): Promise<HostShutdownResult> {
  const settled = await Promise.allSettled(
    phaseGroups
      .filter((group) => group.length > 0)
      .map((group) => runHostShutdownPhases(group, options)),
  );
  const failedPhases: string[] = [];
  const timedOutPhases: string[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      failedPhases.push(...outcome.value.failedPhases);
      timedOutPhases.push(...outcome.value.timedOutPhases);
    } else {
      failedPhases.push("shutdown-lane");
      options.log("host shutdown lane rejected unexpectedly", { error: outcome.reason });
    }
  }
  return {
    exitCode: failedPhases.length > 0 || timedOutPhases.length > 0 ? 1 : 0,
    failedPhases,
    timedOutPhases,
  };
}

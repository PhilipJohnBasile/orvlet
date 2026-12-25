// Managed dev servers: start/stop/restart through the environment process runner and detect the
// listening URL from output or an explicit port (specs/project-environments.md, "Dev servers").
import type { DevServerCandidate, EnvironmentRunSnapshot } from "@orvlet/shared";
import type { EnvironmentProcessRunner } from "#src/environments/environmentProcessRunner.js";
import { extractListeningUrl, probeLocalPort } from "./devServerUrl.js";

const PORT_POLL_INTERVAL_MS = 1_000;
const PORT_POLL_LIMIT_MS = 120_000;
const URL_SCAN_TAIL_CHARS = 512;

export interface StartDevServerInput {
  candidate: DevServerCandidate;
  cwd: string;
  env: NodeJS.ProcessEnv;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Poll this port on 127.0.0.1 when no URL appears in the output. */
  pollPort?: number;
}

export class DevServerManager {
  constructor(
    private readonly runner: EnvironmentProcessRunner,
    private readonly probe: (port: number) => Promise<boolean> = (port) => probeLocalPort(port),
    private readonly timing = { intervalMs: PORT_POLL_INTERVAL_MS, limitMs: PORT_POLL_LIMIT_MS },
  ) {}

  start(input: StartDevServerInput): EnvironmentRunSnapshot {
    const existing = this.runner.findActive(input.workspaceKey, "server", input.candidate.id);
    if (existing) return existing;
    let tail = "";
    let runId = "";
    let urlFound = false;
    const run = this.runner.start({
      kind: "server",
      targetId: input.candidate.id,
      name: input.candidate.name,
      command: input.candidate.command,
      cwd: input.cwd,
      env: input.env,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      onOutput: (text, snapshot) => {
        if (urlFound) return;
        tail = (tail + text).slice(-URL_SCAN_TAIL_CHARS * 4);
        const url = extractListeningUrl(tail);
        if (url) {
          urlFound = true;
          this.runner.setUrl(snapshot.runId, url);
        } else {
          tail = tail.slice(-URL_SCAN_TAIL_CHARS);
        }
      },
    });
    runId = run.runId;
    if (run.status === "running" && input.pollPort !== undefined) {
      void this.pollPort(runId, input.pollPort, () => urlFound, () => {
        urlFound = true;
      });
    }
    return run;
  }

  async stop(workspaceKey: string, candidateId: string): Promise<EnvironmentRunSnapshot | null> {
    const active = this.runner.findActive(workspaceKey, "server", candidateId);
    if (!active) return null;
    this.runner.cancel(active.runId);
    return this.runner.waitForExit(active.runId, 10_000);
  }

  async restart(input: StartDevServerInput): Promise<EnvironmentRunSnapshot> {
    await this.stop(input.workspaceKey, input.candidate.id);
    return this.start(input);
  }

  /** URL of a running server in the workspace, preferring environment-declared servers. */
  findRunningUrl(workspaceKey: string): string | null {
    const running = this.runner
      .list(workspaceKey)
      .filter((run) => run.kind === "server" && run.status === "running" && run.url);
    const preferred = running.find((run) => run.targetId.startsWith("env:")) ?? running[0];
    return preferred?.url ?? null;
  }

  private async pollPort(
    runId: string,
    port: number,
    isFound: () => boolean,
    markFound: () => void,
  ): Promise<void> {
    const deadline = Date.now() + this.timing.limitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.timing.intervalMs));
      const run = this.runner.get(runId);
      if (!run || run.status !== "running" || isFound()) return;
      if (await this.probe(port)) {
        if (isFound()) return;
        markFound();
        this.runner.setUrl(runId, `http://localhost:${port}/`);
        return;
      }
    }
  }
}

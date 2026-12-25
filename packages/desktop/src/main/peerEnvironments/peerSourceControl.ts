// This machine's side of routed pull-request access (specs/peer-environments.md, "Source-control routing"):
// verifies the GitHub CLI credential and runs one permitted pull-request read or action with it. The
// credential never leaves this machine: only the command's result does. Electron-free; the process runner
// is injected so tests never touch a real account.
import type { SourceControlAnswer, SourceControlRequest, SourceControlShareLevel } from "@orvlet/shared/peer-environments";

export interface GhRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type GhRunner = (args: string[], options: { stdin?: string; timeoutMs: number }) => Promise<GhRunResult>;

const OUTAGE_PATTERN = /error connecting|timeout|timed out|dial tcp|no such host|network is unreachable|could not resolve/iu;

export function createGhSourceControl(deps: {
  run: GhRunner;
  now: () => number;
  level: () => SourceControlShareLevel;
}) {
  let verifiedAt: number | null = null;
  return {
    level: deps.level,
    /** A fresh check when possible; otherwise the last verification, with `reachable: false` in an outage. */
    async verify(): Promise<{ verifiedAt: number | null; reachable: boolean }> {
      const result = await deps.run(["auth", "status"], { timeoutMs: 8000 }).catch(
        (): GhRunResult => ({ exitCode: null, stdout: "", stderr: "could not run gh", timedOut: false }),
      );
      if (result.exitCode === 0) {
        verifiedAt = deps.now();
        return { verifiedAt, reachable: true };
      }
      const outage = result.timedOut || OUTAGE_PATTERN.test(result.stderr);
      // Not signed in is not an outage: the credential is not verified at all.
      if (!outage) verifiedAt = null;
      return { verifiedAt, reachable: false };
    },
    async run(request: SourceControlRequest): Promise<SourceControlAnswer> {
      const level = deps.level();
      if (level === "off") {
        return { outcome: "refused", message: "The other environment does not share its source-control access." };
      }
      if (request.op === "pr-view") {
        const result = await deps.run(
          ["pr", "view", String(request.number), "--repo", request.repository, "--json", "number,title,state,url,reviewDecision,isDraft,headRefName"],
          { timeoutMs: 20_000 },
        );
        if (result.exitCode === 0) return { outcome: "done", output: result.stdout.slice(0, 20_000) };
        return { outcome: result.timedOut ? "uncertain" : "failed", message: "The pull request could not be read." };
      }
      if (level !== "act") {
        return { outcome: "refused", message: "Both environments must choose Read and act to take an action." };
      }
      if (request.op === "pr-comment") {
        const result = await deps.run(["pr", "comment", String(request.number), "--repo", request.repository, "--body-file", "-"], {
          stdin: request.body,
          timeoutMs: 30_000,
        });
        if (result.exitCode === 0) return { outcome: "done" };
        // A timeout may have posted the comment: the outcome is unknown and must not be retried automatically.
        return { outcome: result.timedOut ? "uncertain" : "failed", message: result.timedOut ? "The comment may or may not have been posted." : "The comment could not be posted." };
      }
      return { outcome: "refused", message: "That source-control action is not supported." };
    },
  };
}

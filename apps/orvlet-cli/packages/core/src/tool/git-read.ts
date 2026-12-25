// Read-only Git commands for tools that inspect the repository (ResolveConflicts and security_scan,
// specs/merge-conflicts.md and specs/security-scan.md). Only the commands those tools name run here:
// argv mode, no shell, hardened at `read` (specs/git-hardening.md: no fsmonitor, hook, filter,
// textconv, external diff or signing program of the repository, no inherited GIT_* variables), and
// the command sandbox in read-only mode without network when the sandbox is enforced.
import type { ExecutionResult, TraceContext } from "@orvlet/contracts";
import { hardenedEnvOverlay, prepareHardenedGit } from "@orvlet/shared/node/hardened-git";
import { resolveBashSandboxEnforcement, resolveCommandSandboxState } from "./handlers/bash-command-sandbox.js";
import type { ToolExecutionContext } from "./types.js";

const GIT_TIMEOUT_MS = 20_000;

export type ReadOnlyGitResult =
  | { ok: true; stdout: string; exitCode: number }
  | { ok: false; message: string };

/**
 * Runs hardened `git -c core.quotepath=false <args>` in the workspace root. `okExitCodes`
 * lists the exit codes that still carry a usable answer (merge-file exits with the conflict count).
 */
export async function runReadOnlyGit(
  context: ToolExecutionContext,
  args: readonly string[],
  options: { maxBytes?: number; okExitCodes?: (code: number) => boolean; toolName: string },
): Promise<ReadOnlyGitResult> {
  const port = context.executionPort;
  if (!port) return { ok: false, message: "Git cannot run in this session (no execution port)." };
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  let result: ExecutionResult;
  try {
    const sandboxState = await resolveCommandSandboxState(context);
    const enforcement = resolveBashSandboxEnforcement({}, context, sandboxState);
    const prepared = await prepareHardenedGit(context.workspaceRoot, ["-c", "core.quotepath=false", ...args], { trust: "read" });
    await prepared.verify();
    result = await port.run(
      {
        command: { mode: "argv", file: prepared.file, args: prepared.args },
        cwd: context.workspaceRoot,
        timeoutMs: GIT_TIMEOUT_MS,
        env: hardenedEnvOverlay(prepared),
        outputLimit: { maxInlineBytes: maxBytes, maxBufferBytes: maxBytes, persistOutput: "none" },
        sandbox: {
          enabled: true,
          // Always under the private-state guard: this Git is Orvlet's own, not the user's choice.
          privateStateGuard: true,
          ...(enforcement ? { enforcement: { ...enforcement, mode: "read-only" as const, network: "off" as const } } : {}),
        },
        trace: {
          traceId: context.traceId,
          spanId: context.spanId,
          sessionId: context.sessionId,
          attributes: { toolCallId: context.toolCallId, toolName: `${options.toolName}:git` },
        } as unknown as TraceContext,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  if (result.status === "timed_out") return { ok: false, message: "Git timed out." };
  if (result.status === "spawn_error") return { ok: false, message: "Git is not available." };
  const code = result.exitCode ?? -1;
  const accepted = options.okExitCodes ? options.okExitCodes(code) : code === 0;
  if (!accepted) {
    return { ok: false, message: (result.stderr.text || result.stdout.text).trim().slice(0, 500) || `git exited with ${code}` };
  }
  if (result.stdout.truncated) return { ok: false, message: "The Git output was too large." };
  return { ok: true, stdout: result.stdout.text, exitCode: code };
}

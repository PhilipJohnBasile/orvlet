// The writes of security_export create (specs/security-workflows.md): `gh` for GitHub issues and a
// private draft advisory, a handoff file for Linear and Jira. Runs only after the user approved the
// call; the arguments are an array (no shell) and the body goes through stdin.

import { SECURITY_EXPORTS_PAYLOAD_DIR, type ExecutionResult, type SecurityExportPayload, type TraceContext } from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";
import { sha256Hex, writeWorkspaceText } from "./common.js";

const GH_TIMEOUT_MS = 60_000;
const LINK = /https:\/\/[^\s"']+/u;

export interface CreatedItem {
  title: string;
  link?: string;
  handoffFile?: string;
}

async function runGh(context: ToolExecutionContext, args: string[], stdin: string): Promise<{ ok: true; stdout: string } | { ok: false; message: string }> {
  const port = context.executionPort;
  if (!port) return { ok: false, message: "No execution port in this session." };
  let result: ExecutionResult;
  try {
    result = await port.run(
      {
        command: { mode: "argv", file: "gh", args },
        cwd: context.workspaceRoot,
        stdin,
        env: { set: { GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" } },
        timeoutMs: GH_TIMEOUT_MS,
        outputLimit: { maxInlineBytes: 64 * 1024, maxBufferBytes: 64 * 1024, persistOutput: "none" },
        sandbox: { enabled: true, privateStateGuard: true },
        trace: {
          traceId: context.traceId,
          spanId: context.spanId,
          sessionId: context.sessionId,
          attributes: { toolCallId: context.toolCallId, toolName: "security_export:gh" },
        } as unknown as TraceContext,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  if (result.status === "timed_out") return { ok: false, message: "gh timed out." };
  if (result.status === "spawn_error") return { ok: false, message: "The GitHub CLI (gh) is not available on this computer." };
  if ((result.exitCode ?? -1) !== 0) {
    const text = (result.stderr.text || result.stdout.text).trim().split(/\r?\n/u)[0] ?? "";
    return { ok: false, message: `gh failed (exit ${result.exitCode ?? "unknown"}): ${text.slice(0, 300)}` };
  }
  return { ok: true, stdout: result.stdout.text };
}

/** Creates one approved payload; returns what was created or why not. */
export async function createPayload(context: ToolExecutionContext, payload: SecurityExportPayload, index: number): Promise<CreatedItem | { error: string }> {
  if (payload.destination === "github") {
    const made = await runGh(context, ["issue", "create", "--repo", payload.target, "--title", payload.title, "--body-file", "-"], payload.body);
    if (!made.ok) return { error: made.message };
    const link = LINK.exec(made.stdout)?.[0];
    return { title: payload.title, ...(link ? { link } : {}) };
  }
  if (payload.destination === "github_advisory") {
    const made = await runGh(context, ["api", "--method", "POST", `repos/${payload.target}/security-advisories`, "--input", "-"], payload.body);
    if (!made.ok) return { error: made.message };
    let link: string | undefined;
    try {
      const url = (JSON.parse(made.stdout) as { html_url?: unknown }).html_url;
      if (typeof url === "string" && url.startsWith("https://")) link = url;
    } catch {
      link = LINK.exec(made.stdout)?.[0];
    }
    return { title: payload.title, ...(link ? { link } : {}) };
  }
  // Linear and Jira: no client and no credentials in Orvlet. The approved payload becomes a file the
  // agent hands to the user's own connected tool, which asks on its own.
  const file = `${SECURITY_EXPORTS_PAYLOAD_DIR}/${sha256Hex(JSON.stringify(payload)).slice(0, 12)}-${payload.destination}-${index + 1}.json`;
  const written = await writeWorkspaceText(context, file, `${JSON.stringify({ destination: payload.destination, target: payload.target, title: payload.title, body: payload.body, findingIds: payload.findingIds }, null, 2)}\n`);
  if ("error" in written) return { error: written.error };
  return { title: payload.title, handoffFile: written.shown };
}

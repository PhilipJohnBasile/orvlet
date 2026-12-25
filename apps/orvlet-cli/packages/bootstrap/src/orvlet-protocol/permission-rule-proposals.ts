// `permissions/rules/propose` (specs/tool-approvals.md, "Suggested rules from your history";
// ledger row 1645): reads this workspace's local transcripts on the machine that runs it, finds the
// tool calls that ran after an approval prompt, and returns proposed exact-command allow rules for
// repeated read-only shell commands plus environment notes for the approval reviewer (the project's
// repository from its Git config, hosts the user let WebFetch open, routine read-only commands).
// Nothing is saved here; the Settings dialog saves only what the user accepts.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessagePart, SessionId } from "@orvlet/contracts";
import { proposePermissionRules, proposeReviewerEnvironmentNotes, type ApprovedToolCallRecord } from "@orvlet/core";
import {
  orvletPermissionRulesProposeParamsSchema,
  type OrvletPermissionRulesProposeResult,
} from "@orvlet/shared";
import { projectIdFromDirectory } from "../app/paths.js";
import { ProtocolRequestError, parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const MAX_SESSIONS = 200;
const MAX_CALLS = 5_000;

/** Remote URLs of the workspace's Git config, without credentials. */
export async function readRepositoryRemotes(workspacePath: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(join(workspacePath, ".git", "config"), "utf8");
  } catch {
    return [];
  }
  const remotes: string[] = [];
  for (const match of text.matchAll(/^\s*url\s*=\s*(.+?)\s*$/gmu)) {
    const raw = match[1]!;
    try {
      const url = new URL(raw);
      url.username = "";
      url.password = "";
      remotes.push(url.toString().replace(/\/$/u, ""));
    } catch {
      // scp-like `git@host:owner/repo.git`: no password can be in it; drop a user name.
      remotes.push(raw.replace(/^[^@\s]+@/u, ""));
    }
  }
  return [...new Set(remotes)];
}

function isApprovedToolPart(part: MessagePart): part is Extract<MessagePart, { type: "tool" }> {
  return (
    part.type === "tool" &&
    part.state.status === "completed" &&
    (part.state.metadata as { approvedAfterPrompt?: unknown } | undefined)?.approvedAfterPrompt === true
  );
}

export async function proposeProjectPermissionRulesOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPermissionRulesProposeResult> {
  const params = parseParams(orvletPermissionRulesProposeParamsSchema, rawParams);
  const store = context.deps.sessionStore;
  if (!store) throw new ProtocolRequestError(-32003, "Suggestions need the agent's session store");
  const workspacePath = params.workspace.workspacePath;
  const identity = params.workspace.workspaceIdentity?.trim();
  // A remote workspace is matched by its identity, a local one by its folder (never a path alone).
  const sessions = await store.listSessions({
    ...(identity ? { workspaceID: identity as never } : { directory: workspacePath }),
    includeArchived: true,
    limit: MAX_SESSIONS,
  });
  const records: ApprovedToolCallRecord[] = [];
  const hosts = new Map<string, number>();
  for (const session of sessions) {
    if (records.length >= MAX_CALLS) break;
    const messages = await store.messages({ sessionID: session.id as SessionId });
    for (const message of messages) {
      for (const part of message.parts) {
        if (!isApprovedToolPart(part) || records.length >= MAX_CALLS) continue;
        records.push({ toolName: part.tool, input: part.state.input });
        if (part.tool === "WebFetch" && typeof part.state.input.url === "string") {
          try {
            const host = new URL(part.state.input.url).hostname;
            hosts.set(host, (hosts.get(host) ?? 0) + 1);
          } catch {
            // Not a URL: nothing to note.
          }
        }
      }
    }
  }
  const ruleset = await store.getProjectPermission(projectIdFromDirectory(workspacePath));
  const existingAllow = Array.isArray(ruleset?.allow) ? ruleset.allow : [];
  const proposals = proposePermissionRules(records, existingAllow);
  const notes = proposeReviewerEnvironmentNotes({
    repositories: identity ? [] : await readRepositoryRemotes(workspacePath),
    approvedHosts: [...hosts.entries()].map(([host, count]) => ({ host, count })),
    readOnlyCommands: proposals.rules.map((rule) => ({ command: rule.ruleContent, count: rule.count })),
  });
  return {
    rules: proposals.rules,
    notProposed: proposals.notProposed.slice(0, 50),
    notes,
    scannedSessions: sessions.length,
    scannedCalls: proposals.scanned,
  };
}

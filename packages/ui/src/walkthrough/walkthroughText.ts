// Text and Markdown of a task walkthrough (specs/task-walkthrough.md, "Presentation", "Export").
// Status is always words, never color alone. Markdown strings pass the conversation export's
// redaction; commands are fenced longer than any backtick run inside.
import {
  unverifiedWalkthroughClaims,
  WALKTHROUGH_TAG_LABELS,
  type CodeMapPacketUse,
  type TaskWalkthrough,
  type WalkthroughCheck,
  type WalkthroughClaimVerdict,
  type WalkthroughCommand,
} from "@orvlet/shared";
import { fenced, redactExportText } from "@/lib/conversationExport.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";

export const CLAIM_VERDICT_LABELS: Readonly<Record<WalkthroughClaimVerdict, string>> = {
  verified: "Verified",
  contradicted: "Last run failed",
  "no-evidence": "No evidence",
};

export function commandStatusText(
  command: Pick<WalkthroughCommand, "status" | "exitCode" | "piped" | "outcome">,
): string {
  if (command.piped) {
    const exit = command.exitCode === undefined ? "pipe" : `pipe exit ${command.exitCode}`;
    if (command.outcome === "passed") return `${exit}, output shows success`;
    if (command.outcome === "failed") return `${exit}, output shows failures`;
    return `${exit}, result hidden by the pipe`;
  }
  switch (command.status) {
    case "passed":
      return "exit 0";
    case "failed":
      return command.exitCode === undefined ? "failed" : `exit ${command.exitCode}`;
    case "interrupted":
      return "interrupted";
    case "running":
      return "running";
    case "background":
      return "in background";
  }
}

export function checkText(check: WalkthroughCheck): string {
  const label = WALKTHROUGH_TAG_LABELS[check.tag];
  if (check.last === "not-run") return `${label}: not run`;
  if (check.last === "unknown") return `${label}: result unknown (exit code hidden by a pipe)`;
  const runs = check.runs === 1 ? "1 run" : `${check.runs} runs`;
  return `${label}: ${check.last === "passed" ? "passed" : "failed"} (last of ${runs})`;
}

/** Checks that ran, for the chips of the collapsed card. */
export function checkChips(
  walkthrough: Pick<TaskWalkthrough, "checks">,
): Array<{ key: string; text: string; failed: boolean }> {
  return walkthrough.checks
    .filter((check) => check.last !== "not-run")
    .map((check) => ({
      key: check.tag,
      text: `${WALKTHROUGH_TAG_LABELS[check.tag]} ${check.last === "unknown" ? "result unknown" : check.last}`,
      failed: check.last === "failed",
    }));
}

/** Compact summary of recorded activity; omit empty categories. */
export function walkthroughSummary(walkthrough: TaskWalkthrough): string {
  const parts: string[] = [];
  const changes = walkthrough.changes;
  if (changes?.fileCount)
    parts.push(`${changes.fileCount} ${changes.fileCount === 1 ? "file" : "files"} changed`);
  const commands = walkthrough.commands.length;
  if (commands) parts.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  const unverified = unverifiedWalkthroughClaims(walkthrough).length;
  if (unverified > 0)
    parts.push(`${unverified} ${unverified === 1 ? "claim" : "claims"} to review`);
  if (parts.length === 0 && walkthrough.screenshots.length) parts.push("Screenshot recorded");
  if (parts.length === 0 && walkthrough.toolCallCount)
    parts.push(
      `${walkthrough.toolCallCount} tool ${walkthrough.toolCallCount === 1 ? "call" : "calls"}`,
    );
  return parts.join(" · ") || "No recorded activity";
}

function cell(text: string): string {
  return redactExportText(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function walkthroughToMarkdown(
  walkthrough: TaskWalkthrough,
  options: { title: string; workspacePath: string; exportedAt: Date },
): string {
  const lines: string[] = [
    `# Walkthrough: ${cell(options.title)}`,
    "",
    `_${walkthrough.scope === "task" ? "Whole task" : "Last turn"}, built from recorded tool events on ${options.exportedAt.toISOString()}${
      walkthrough.inProgress ? " while the turn was still running" : ""
    }. Credentials and home-folder paths are redacted; screenshots are not included._`,
    "",
    "## Changed files",
    "",
  ];
  if (walkthrough.changes) {
    lines.push("| File | Added | Removed |", "| --- | ---: | ---: |");
    for (const file of walkthrough.changes.files) {
      lines.push(
        `| ${cell(toWorkspaceRelativePath(options.workspacePath, file.path))} | +${file.added} | −${file.removed} |`,
      );
    }
  } else {
    lines.push("No file changes were recorded.");
  }
  lines.push("", "## Commands", "");
  if (walkthrough.commands.length === 0) lines.push("No commands were run.");
  for (const command of walkthrough.commands) {
    const tags = command.tags.map((tag) => WALKTHROUGH_TAG_LABELS[tag]).join(", ");
    lines.push(
      `${command.index}. ${commandStatusText(command)}${tags ? ` · ${tags}` : ""}`,
      "",
      fenced(redactExportText(command.command), "sh"),
      "",
    );
  }
  lines.push("## Checks", "");
  for (const check of walkthrough.checks) lines.push(`- ${checkText(check)}`);
  lines.push("", "## Claims in the final answer", "");
  if (walkthrough.claims.length === 0) lines.push("No check claims were found.");
  for (const claim of walkthrough.claims) {
    lines.push(
      `- **${CLAIM_VERDICT_LABELS[claim.verdict]}** (${WALKTHROUGH_TAG_LABELS[claim.tag]}): ${cell(claim.sentence)}`,
    );
  }
  if (walkthrough.codeMapUse) {
    lines.push("", "## Code map packets", "");
    for (const line of codeMapUseLines(walkthrough.codeMapUse)) lines.push(`- ${cell(line)}`);
    for (const path of walkthrough.codeMapUse.files.unusedPaths) lines.push(`- Not used: ${cell(path)}`);
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

export function walkthroughFileName(title: string, date: Date): string {
  const slug =
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60)
      .replace(/-+$/g, "") || "task";
  return `${slug}-walkthrough-${date.toISOString().slice(0, 10)}.md`;
}

/** Row 1713: the walkthrough's code map packet lines ("Files: 6 offered, 2 used, 4 unused"). */
export function codeMapUseLines(use: CodeMapPacketUse): string[] {
  const count = (value: number) => value.toLocaleString("en-US");
  const lines = [
    `${count(use.packets)} ${use.packets === 1 ? "packet" : "packets"}, ${count(use.packetTokens)} tokens`,
    `Files: ${count(use.files.offered)} offered, ${count(use.files.used)} used, ${count(use.files.unused)} unused`,
    `Symbols: ${count(use.symbols.offered)} offered, ${count(use.symbols.used)} used, ${count(use.symbols.unused)} unused`,
  ];
  if (use.unusedExcerptTokens > 0) lines.push(`About ${count(use.unusedExcerptTokens)} tokens of excerpts were not used`);
  if (use.outsidePacketFiles > 0) lines.push(`${count(use.outsidePacketFiles)} other ${use.outsidePacketFiles === 1 ? "file was" : "files were"} read or edited after a packet`);
  if (use.unreadablePackets > 0) lines.push(`${count(use.unreadablePackets)} ${use.unreadablePackets === 1 ? "packet" : "packets"} could not be read from the transcript`);
  return lines;
}

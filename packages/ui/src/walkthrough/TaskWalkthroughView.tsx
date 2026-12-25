// The body of a task walkthrough (specs/task-walkthrough.md): changed files, commands with exit
// codes and tags, checks, claims with verdicts and the final browser screenshot. Shared by the
// end-of-turn card, the task-menu dialog and the attempt compare view.
import {
  WALKTHROUGH_TAG_LABELS,
  type CodeMapPacketUse,
  type TaskWalkthrough,
  type WalkthroughClaim,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { cn } from "@/components/lib/utils.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";
import {
  CLAIM_VERDICT_LABELS,
  checkText,
  codeMapUseLines,
  commandStatusText,
} from "@/walkthrough/walkthroughText.js";

function SectionTitle({ children }: { children: string }) {
  return <h3 className="text-ui-sm font-medium text-foreground-subtle">{children}</h3>;
}

function claimVariant(claim: WalkthroughClaim): "secondary" | "destructive" | "outline" {
  if (claim.verdict === "verified") return "secondary";
  return claim.verdict === "contradicted" ? "destructive" : "outline";
}

/** Row 1713: what the CodeMap packets of this view offered and what the agent then read or edited. */
function CodeMapUseSection({ use }: { use: CodeMapPacketUse }) {
  const lines = codeMapUseLines(use);
  return (
    <section className="flex flex-col gap-1" data-testid="task-walkthrough-code-map-use">
      <SectionTitle>Code map packets</SectionTitle>
      <ul className="flex flex-col gap-0.5">
        {lines.map((line) => (
          <li key={line} className="text-ui-sm text-foreground">
            {line}
          </li>
        ))}
      </ul>
      {use.files.unusedPaths.length > 0 ? (
        <details className="text-ui-sm">
          <summary className="cursor-pointer text-foreground-subtle">Offered but not used</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {use.files.unusedPaths.map((path) => (
              <li key={path} className="truncate font-mono text-ui-sm text-foreground" title={path}>
                {path}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export function TaskWalkthroughView({
  walkthrough,
  workspacePath,
  compact = false,
}: {
  walkthrough: TaskWalkthrough;
  workspacePath: string;
  compact?: boolean;
}) {
  const changes = walkthrough.changes;
  const screenshot = compact ? undefined : walkthrough.screenshots[0];
  const checks = walkthrough.checks.filter((check) => check.last !== "not-run");
  const noEvidence = walkthrough.claims.some((claim) => claim.verdict === "no-evidence");
  const empty =
    !changes?.files.length &&
    walkthrough.commands.length === 0 &&
    checks.length === 0 &&
    walkthrough.claims.length === 0 &&
    !walkthrough.codeMapUse &&
    !screenshot;
  return (
    <div className="flex flex-col gap-3 text-ui-base" data-testid="task-walkthrough-view">
      {walkthrough.inProgress ? (
        <p className="text-ui-sm text-foreground-subtle">
          The turn is still running; this shows what is recorded so far.
        </p>
      ) : null}
      {empty ? (
        <p className="text-ui-sm text-foreground-subtle">
          {walkthrough.toolCallCount
            ? "Tool activity is recorded in the conversation."
            : "No activity was recorded for this view."}
        </p>
      ) : null}
      {changes?.files.length ? (
        <section className="flex flex-col gap-1">
          <SectionTitle>Changed files</SectionTitle>
          <ul className="flex flex-col gap-0.5">
            {changes.files.map((file) => (
              <li key={file.path} className="flex min-w-0 items-center gap-2" title={file.path}>
                <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground">
                  {toWorkspaceRelativePath(workspacePath, file.path)}
                </span>
                <span className="shrink-0 tabular-nums text-ui-sm">
                  <span className="text-diff-added">+{file.added}</span>{" "}
                  <span className="text-diff-removed">−{file.removed}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {walkthrough.commands.length > 0 ? (
        <section className="flex flex-col gap-1">
          <SectionTitle>{`Commands (${walkthrough.commands.length})`}</SectionTitle>
          <ol className="flex flex-col gap-1" data-testid="task-walkthrough-commands">
            {walkthrough.commands.map((command) => (
              <li
                key={command.index}
                className="flex min-w-0 flex-wrap items-start gap-2"
                data-status={command.status}
                aria-label={`${command.command}, ${commandStatusText(command)}${
                  command.tags.length
                    ? `, ${command.tags.map((tag) => WALKTHROUGH_TAG_LABELS[tag]).join(", ")}`
                    : ""
                }`}
              >
                <code
                  className={cn(
                    "min-w-0 flex-1 truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-sm text-foreground",
                    compact && "whitespace-nowrap",
                  )}
                  title={
                    command.description
                      ? `${command.description}\n${command.command}`
                      : command.command
                  }
                >
                  {command.command}
                </code>
                <span
                  className={cn(
                    "shrink-0 text-ui-sm tabular-nums",
                    command.outcome === "failed" ||
                      (command.outcome === undefined && command.status === "failed")
                      ? "text-destructive"
                      : "text-foreground-subtle",
                  )}
                >
                  {commandStatusText(command)}
                </span>
                {command.tags.map((tag) => (
                  <Badge key={tag} variant="outline" className="shrink-0">
                    {WALKTHROUGH_TAG_LABELS[tag]}
                  </Badge>
                ))}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {checks.length > 0 ? (
        <section className="flex flex-col gap-1">
          <SectionTitle>Checks</SectionTitle>
          <ul className="flex flex-wrap gap-x-4 gap-y-0.5 text-ui-sm text-foreground">
            {checks.map((check) => (
              <li key={check.tag} className={cn(check.last === "failed" && "text-destructive")}>
                {checkText(check)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {walkthrough.claims.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionTitle>Reported checks</SectionTitle>
          {noEvidence ? (
            <p className="text-ui-sm text-foreground-subtle">
              {walkthrough.scope === "last-turn"
                ? "No check recorded means no matching check result was recorded in this reply. Earlier replies and checks run elsewhere are not included."
                : "No check recorded means no matching check result was recorded in this task. Checks run elsewhere are not included."}
            </p>
          ) : null}
          <ul className="flex flex-col gap-1" data-testid="task-walkthrough-claims">
            {walkthrough.claims.map((claim, index) => (
              <li
                key={`${claim.tag}:${index}`}
                className="flex min-w-0 flex-wrap items-start gap-2"
                data-verdict={claim.verdict}
              >
                <Badge variant={claimVariant(claim)} className="shrink-0">
                  {claim.verdict === "no-evidence"
                    ? "No check recorded"
                    : CLAIM_VERDICT_LABELS[claim.verdict]}
                </Badge>
                <span className="min-w-0 flex-1 break-words text-ui-sm text-foreground">
                  <span className="text-foreground-subtle">
                    {WALKTHROUGH_TAG_LABELS[claim.tag]}:{" "}
                  </span>
                  {claim.sentence}
                  {claim.commandIndex !== undefined ? (
                    <span className="text-foreground-subtle">{` (command ${walkthrough.commands.findIndex((command) => command.index === claim.commandIndex) + 1})`}</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {walkthrough.codeMapUse ? <CodeMapUseSection use={walkthrough.codeMapUse} /> : null}
      {screenshot ? (
        <section className="flex flex-col gap-1">
          <SectionTitle>Final browser screenshot</SectionTitle>
          {screenshot.data ? (
            <img
              src={`data:${screenshot.mimeType};base64,${screenshot.data}`}
              alt="The browser page at the end of the turn"
              className="max-h-80 w-fit max-w-full rounded-lg border border-border object-contain"
            />
          ) : (
            <p className="text-ui-sm text-foreground-subtle">
              The screenshot is too large to show here.
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}

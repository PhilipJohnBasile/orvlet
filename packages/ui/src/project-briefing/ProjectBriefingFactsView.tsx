// The facts of a Catch me up briefing (specs/project-briefing.md, "Facts"): commits, branches and
// worktrees, changed documentation, source/documentation excerpts, watched pull requests and tasks.
// Project text is rendered as plain text; it is never interpreted as instructions or HTML.
import type { ProjectBriefingFacts } from "@orvlet/shared/project-briefing";
import { describeBriefingSince } from "@orvlet/shared/project-briefing";

function day(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function Section({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return (
    <section className="space-y-1" data-testid={testId}>
      <h3 className="text-ui-base font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function More({ count, noun }: { count: number; noun: string }) {
  return count > 0 ? <li className="text-foreground-subtle">…and {count} more {noun}</li> : null;
}

export function ProjectBriefingFactsView({ facts }: { facts: ProjectBriefingFacts }) {
  const git = facts.git;
  return (
    <div className="space-y-3 text-ui-sm" data-testid="project-briefing-facts">
      <p className="text-foreground-subtle" data-testid="project-briefing-since">
        {describeBriefingSince(facts)}
      </p>
      <Section title="Commits" testId="project-briefing-commits">
        {!git.available ? (
          <p className="text-foreground-subtle">{git.reason}</p>
        ) : (
          <ul className="space-y-0.5">
            {git.branch ? <li className="text-foreground-subtle">Current branch: <code className="font-mono">{git.branch}</code></li> : null}
            {git.commits.length === 0 ? <li className="text-foreground-subtle">No commits in this period.</li> : null}
            {git.commits.map((commit) => (
              <li key={commit.hash} className="min-w-0 truncate">
                <code className="font-mono text-foreground-subtle">{commit.hash.slice(0, 9)}</code> {commit.subject}{" "}
                <span className="text-foreground-subtle">
                  ({commit.author}, {day(commit.time)})
                </span>
              </li>
            ))}
            <More count={git.commitsOmitted} noun="commits" />
          </ul>
        )}
      </Section>
      {git.available ? (
        <Section title="Branches and worktrees" testId="project-briefing-branches">
          <ul className="space-y-0.5">
            {git.branches.length === 0 ? <li className="text-foreground-subtle">No branch moved in this period.</li> : null}
            {git.branches.map((branch) => (
              <li key={branch.name} className="min-w-0 truncate">
                <code className="font-mono">{branch.name}</code>
                {branch.current ? " (current)" : ""}: {branch.subject} <span className="text-foreground-subtle">({day(branch.time)})</span>
              </li>
            ))}
            <More count={git.branchesOmitted} noun="branches" />
            {git.worktrees.map((worktree) => (
              <li key={worktree.path} className="min-w-0 truncate text-foreground-subtle">
                Worktree <code className="font-mono">{worktree.path}</code>
                {worktree.branch ? ` on ${worktree.branch}` : " (detached)"}
              </li>
            ))}
            <More count={git.worktreesOmitted} noun="worktrees" />
          </ul>
        </Section>
      ) : null}
      {git.available ? (
        <Section title="Changed documentation" testId="project-briefing-docs">
          <ul className="space-y-0.5">
            {git.docs.length === 0 ? <li className="text-foreground-subtle">No documentation changed.</li> : null}
            {git.docs.map((doc) => (
              <li key={doc.path} className="min-w-0 truncate">
                <code className="font-mono">{doc.path}</code>{" "}
                <span className="text-foreground-subtle">
                  ({doc.commits} commit{doc.commits === 1 ? "" : "s"})
                </span>
              </li>
            ))}
            <More count={git.docsOmitted} noun="documents" />
            {git.errors.map((error) => (
              <li key={error} className="text-warning">
                Not read: {error}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {git.available && ((git.sourceExcerpts?.length ?? 0) > 0 || (git.sourceExcerptsOmitted ?? 0) > 0) ? (
        <Section title="Source files and local documentation" testId="project-briefing-sources">
          <ul className="space-y-2">
            {git.sourceExcerpts?.map((excerpt) => (
              <li key={`${excerpt.commitHash}:${excerpt.path}`} className="min-w-0 space-y-1">
                <p>
                  <code className="font-mono">{excerpt.path}</code>{" "}
                  <span className="text-foreground-subtle">({excerpt.kind}, {excerpt.commitHash.slice(0, 9)}{excerpt.truncated ? ", excerpt shortened" : ""}{excerpt.redactions ? `, ${excerpt.redactions} redacted` : ""})</span>
                </p>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2 font-mono text-ui-xs">{excerpt.text}</pre>
              </li>
            ))}
            <More count={git.sourceExcerptsOmitted ?? 0} noun="source/documentation excerpts" />
          </ul>
        </Section>
      ) : null}
      <Section title="Watched pull requests" testId="project-briefing-prs">
        {!facts.pullRequests.available ? (
          <p className="text-foreground-subtle">{facts.pullRequests.reason}</p>
        ) : facts.pullRequests.items.length === 0 ? (
          <p className="text-foreground-subtle">No pull request is watched in this project.</p>
        ) : (
          <ul className="space-y-0.5">
            {facts.pullRequests.items.map((pr) => (
              <li key={pr.number} className="min-w-0">
                #{pr.number} {pr.title}{" "}
                <span className="text-foreground-subtle">
                  ({[pr.state, pr.isDraft ? "draft" : "", pr.status !== "unknown" ? pr.status : "", pr.reviewDecision ? `review: ${pr.reviewDecision.toLowerCase()}` : ""].filter(Boolean).join(", ")})
                </span>
                {pr.error ? <span className="text-warning"> Could not be read now: {pr.error}</span> : null}
                {pr.diffError ? <p className="text-warning">Diff not read: {pr.diffError}</p> : null}
                {pr.diff ? (
                  <div className="mt-2 space-y-1">
                    <p className="text-foreground-subtle">Open pull request diff{pr.diff.truncated ? " (excerpt shortened)" : ""}{pr.diff.redactions ? `; ${pr.diff.redactions} redacted` : ""}</p>
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2 font-mono text-ui-xs">{pr.diff.text}</pre>
                  </div>
                ) : null}
              </li>
            ))}
            <More count={facts.pullRequests.itemsOmitted ?? 0} noun="watched pull requests" />
          </ul>
        )}
      </Section>
      <Section title="Tasks" testId="project-briefing-tasks">
        <ul className="space-y-1">
          {facts.tasks.length === 0 ? <li className="text-foreground-subtle">No task of this project changed in this period.</li> : null}
          {facts.tasks.map((task) => (
            <li key={task.taskId} className="min-w-0">
              <span className="font-medium text-foreground">{task.title || "Untitled task"}</span>{" "}
              <span className="text-foreground-subtle">({day(task.updatedAt)})</span>
              {task.excerpt ? <p className="line-clamp-2 text-foreground-subtle">{task.excerpt}</p> : null}
            </li>
          ))}
          <More count={facts.tasksOmitted} noun="tasks" />
        </ul>
      </Section>
    </div>
  );
}

// `/codesearch <pattern>`, `/comments` (specs/review-feedback.md) and `/feedback <path>`
// (specs/element-feedback.md): desktop app commands that open
// side-pane tabs of the open task; nothing is sent to the model. A CLI or custom command of the
// same name wins.
import { useCallback, useMemo } from "react";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { REVIEW_COMMENTS_TAB_TITLE } from "@/review/reviewCommentsOpener.js";
import { resolveFeedbackPath } from "@/lib/elementFeedback.js";
import { requestCodeReviewCommand } from "@/lib/changeReviewCommand.js";

export const DESIGN_CANVAS_TAB_TITLE = "Design canvas";

const CODESEARCH_RE = /^\/codesearch(?:\s+([\s\S]*))?$/i;
const COMMENTS_RE = /^\/comments\s*$/i;
const DESIGN_RE = /^\/design\s*$/i;
const FEEDBACK_RE = /^\/feedback(?:\s+([\s\S]*))?$/i;
const CODE_REVIEW_RE = /^\/code-review\s*$/i;

export type ReviewSlashCommand =
  | { name: "codesearch"; query: string }
  | { name: "comments" }
  | { name: "feedback"; path: string }
  | { name: "design" }
  | { name: "code-review" };

export function parseReviewSlashCommand(text: string): ReviewSlashCommand | null {
  const trimmed = text.trim();
  const search = CODESEARCH_RE.exec(trimmed);
  if (search) return { name: "codesearch", query: (search[1] ?? "").trim() };
  if (DESIGN_RE.test(trimmed)) return { name: "design" };
  if (CODE_REVIEW_RE.test(trimmed)) return { name: "code-review" };
  const feedback = FEEDBACK_RE.exec(trimmed);
  if (feedback) return { name: "feedback", path: (feedback[1] ?? "").trim() };
  return COMMENTS_RE.test(trimmed) ? { name: "comments" } : null;
}

export function useReviewSlashCommands(input: {
  sessionId: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
  /** `workspaceIdentity?.trim() || workspacePath`, for `/code-review` (specs/change-review.md). */
  workspaceKey?: string | null;
}): {
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null;
} {
  const { sessionId, cliSlashCommandNames, workspaceKey = null } = input;
  const opener = useArtifactOpener();
  const available = Boolean(opener?.available);

  const openComments = useCallback(() => {
    if (sessionId) opener?.open({ kind: "review-comments", title: REVIEW_COMMENTS_TAB_TITLE }, { taskId: sessionId });
  }, [opener, sessionId]);

  // Design canvas (specs/design-canvas.md): one tab per task.
  const openDesign = useCallback(() => {
    if (sessionId) opener?.open({ kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE }, { taskId: sessionId });
  }, [opener, sessionId]);

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      const parsed = parseReviewSlashCommand(text);
      if (!parsed || cliSlashCommandNames.has(parsed.name)) return null;
      const name = `/${parsed.name}`;
      if (attachments > 0) {
        toast(`${name} does not take attachments.`);
        return "blocked";
      }
      if (!sessionId || !available) {
        toast(`${name} needs an open task.`);
        return "blocked";
      }
      if (parsed.name === "code-review") {
        // The Review pane of this project reviews its changes; the findings card follows.
        if (!workspaceKey || !requestCodeReviewCommand(workspaceKey)) {
          toast("Open this project's window to review its changes.");
          return "blocked";
        }
        return "sent";
      }
      if (parsed.name === "comments") {
        openComments();
        return "sent";
      }
      if (parsed.name === "design") {
        openDesign();
        return "sent";
      }
      if (parsed.name === "feedback") {
        if (!parsed.path) {
          toast("Type the path of a file in this project after /feedback.");
          return "blocked";
        }
        const path = opener?.workspacePath ? resolveFeedbackPath(opener.workspacePath, parsed.path) : null;
        if (!path) {
          toast("/feedback needs a file inside this project.");
          return "blocked";
        }
        const title = `Feedback: ${path.split("/").pop() ?? path}`;
        opener?.open({ kind: "element-feedback", path, title: title.slice(0, 60) }, { taskId: sessionId });
        return "sent";
      }
      if (!parsed.query) {
        toast("Type what to search for after /codesearch.");
        return "blocked";
      }
      opener?.open(
        { kind: "code-search", query: parsed.query, title: `Search: ${parsed.query.slice(0, 40)}` },
        { taskId: sessionId },
      );
      return "sent";
    },
    [available, cliSlashCommandNames, openComments, openDesign, opener, sessionId, workspaceKey],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    if (!sessionId || !available) return [];
    const commands: AppSlashCommand[] = [];
    if (!cliSlashCommandNames.has("codesearch")) {
      commands.push({
        value: "codesearch",
        description: "Search the code in this project and comment on result lines",
        keywords: ["codesearch", "search", "grep", "find", "code", "comment"],
        insertText: "/codesearch ",
        run: () => {},
      });
    }
    if (!cliSlashCommandNames.has("code-review") && workspaceKey) {
      commands.push({
        value: "code-review",
        description: "Review this project's changes in the Review pane: findings by file, walk through, apply fixes",
        keywords: ["code-review", "review", "findings", "fix", "diff", "changes"],
        run: () => {
          if (!requestCodeReviewCommand(workspaceKey)) toast("Open this project's window to review its changes.");
        },
      });
    }
    if (!cliSlashCommandNames.has("comments")) {
      commands.push({
        value: "comments",
        description: "Show this task's review comments",
        keywords: ["comments", "review", "feedback"],
        run: openComments,
      });
    }
    if (!cliSlashCommandNames.has("feedback")) {
      commands.push({
        value: "feedback",
        description: "Comment on text, cells, slide objects or image regions of a file",
        keywords: ["feedback", "comment", "cell", "slide", "image", "region", "document"],
        insertText: "/feedback ",
        run: () => {},
      });
    }
    if (!cliSlashCommandNames.has("design")) {
      commands.push({
        value: "design",
        description: "Open the design canvas: prototypes, slide decks, motion, movies and audio of this task",
        keywords: ["design", "canvas", "prototype", "slides", "deck", "mockup", "motion", "animation", "movie", "video", "audio", "soundtrack"],
        run: openDesign,
      });
    }
    return commands;
  }, [available, cliSlashCommandNames, openComments, openDesign, sessionId, workspaceKey]);

  return useMemo(() => ({ appCommands, handleCommandText }), [appCommands, handleCommandText]);
}

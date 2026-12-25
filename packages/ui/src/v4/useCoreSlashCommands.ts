// Local command admission shared by suggestions and composer submit (specs/core-slash-commands.md).
import { useCallback, useMemo } from "react";
import { parseLocalInspectionSlashCommand, type GitChangeSourceId } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { requestCopyPicker } from "./copyPickerRequests.js";
import { requestPublishConversation } from "@/publishing/publishRequests.js";
import { requestProjectAuthoring, isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { requestMeetingNotes } from "@/lib/meetingNotes.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";

export type LocalComposerCommandResult =
  | "handled"
  | "mention"
  /** Open the model picker; `filter` (from `/model <text>`) seeds its search field. */
  | { kind: "model"; filter?: string }
  | "blocked"
  /** The composer clears the command text, then runs this (`/new`, `/presets`). */
  | { kind: "new" | "local"; run: () => void }
  | null;

function parseDesktopCoreCommand(text: string) {
  const inspection = parseLocalInspectionSlashCommand(text);
  if (inspection) return inspection;
  const match = /^\/(model|new|share|copy|meetings|meeting-notes|align-transcript)(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase() as "model" | "new" | "share" | "copy" | "meetings" | "meeting-notes" | "align-transcript";
  const argument = match[2]?.trim();
  // `/model <text>` is a picker search (row 2233), not a selection; other commands take none.
  if (name === "model") return { name, filter: argument || undefined };
  return { name, error: argument ? `Usage: /${name}` : undefined };
}

export function useCoreSlashCommands(input: {
  cliSlashCommandNames: ReadonlySet<string>;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string | null;
  openContext: () => void;
  openGitReview?: (source?: GitChangeSourceId) => void;
  /** `/align-transcript` (specs/local-transcript-alignment.md); absent where Main cannot run it. */
  alignTranscript?: () => void;
}) {
  const {
    cliSlashCommandNames,
    openContext,
    openGitReview,
    alignTranscript,
    workspacePath,
    workspaceIdentity,
    sessionId,
  } = input;
  const isLocalCommand = useCallback(
    (text: string) => {
      const command = parseDesktopCoreCommand(text);
      if (command?.name === "align-transcript" && !alignTranscript) return false;
      return Boolean(command && !cliSlashCommandNames.has(command.name));
    },
    [alignTranscript, cliSlashCommandNames],
  );
  const handleCommandText = useCallback(
    (text: string): LocalComposerCommandResult => {
      const command = parseDesktopCoreCommand(text);
      if (!command || cliSlashCommandNames.has(command.name)) return null;
      if (command.name === "align-transcript" && !alignTranscript) return null;
      if (command.error) {
        toast(command.error);
        return "blocked";
      }
      if (command.name === "mention") return "mention";
      // specs/publishing.md: /share only opens the Publish dialog for this task.
      if (command.name === "share") {
        if (!sessionId || !requestPublishConversation(sessionId)) {
          toast("Send a first message, then use /share to publish this task.");
          return "blocked";
        }
        return "handled";
      }
      // specs/conversation-actions.md "Copy picker": /copy opens the picker on the latest reply.
      if (command.name === "copy") {
        if (!sessionId || !requestCopyPicker(sessionId)) {
          toast("Send a first message, then use /copy to copy part of a reply.");
          return "blocked";
        }
        return "handled";
      }
      // specs/meeting-notes.md: the pane showing this local task runs the flow.
      if (command.name === "meetings") {
        if (!isLocalAuthoringTarget({ workspaceIdentity }) || !requestProjectAuthoring({ kind: "meetings", target: { workspacePath, workspaceIdentity } })) {
          toast("Meetings are available in a local project on this Mac.");
          return "blocked";
        }
        return "handled";
      }
      if (command.name === "meeting-notes") {
        if (!sessionId || !requestMeetingNotes(sessionId)) {
          toast("Meeting notes are made in an open local task on this Mac. Send a first message, then use /meeting-notes.");
          return "blocked";
        }
        return "handled";
      }
      // specs/local-transcript-alignment.md: Main runs the whole flow; nothing is sent to the task.
      if (command.name === "align-transcript") {
        alignTranscript?.();
        return "handled";
      }
      if (command.name === "model") return { kind: "model", filter: command.filter };
      if (command.name === "new") {
        if (!sessionId) {
          toast("You are already composing a new task. Your draft is kept.");
          return "blocked";
        }
        return {
          kind: "new",
          run: () => {
            if (
              !requestStartSuggestedTask({
                workspacePath,
                workspaceIdentity,
                prompt: "",
                submit: false,
              })
            )
              toast("New task navigation is not available in this pane.");
          },
        };
      }
      if (command.name === "diff") {
        if (!openGitReview) {
          toast("Git review is not available in this pane.");
          return "blocked";
        }
        openGitReview(command.source);
      } else {
        openContext();
      }
      return "handled";
    },
    [
      alignTranscript,
      cliSlashCommandNames,
      openContext,
      openGitReview,
      workspacePath,
      workspaceIdentity,
      sessionId,
    ],
  );
  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      [
        {
          value: "status",
          description: "Show the current context usage breakdown",
          keywords: ["status", "context", "tokens"],
          run: () => {
            handleCommandText("/status");
          },
        },
        {
          value: "diff",
          description: "Inspect changes in this workspace",
          keywords: ["diff", "git", "changes", "review"],
          run: () => {
            handleCommandText("/diff");
          },
        },
        {
          value: "model",
          description: "Choose a model for this task (add text to search)",
          keywords: ["model", "provider", "search"],
          insertText: "/model ",
          run: () => {},
        },
        {
          value: "new",
          description: "Open an empty new task",
          keywords: ["new", "task"],
          // Keep admission in the composer so it clears only the old command before navigation.
          insertText: "/new",
          run: () => {},
        },
        {
          value: "share",
          description: "Publish this conversation to a secret gist or a folder you own",
          keywords: ["share", "publish", "gist", "link"],
          run: () => {
            handleCommandText("/share");
          },
        },
        {
          value: "copy",
          description: "Copy the latest reply, one code block or one quote, with or without formatting",
          keywords: ["copy", "clipboard", "code", "quote", "reply"],
          run: () => {
            handleCommandText("/copy");
          },
        },
        {
          value: "meetings",
          description: "Record a meeting, review private notes and plan next steps",
          keywords: ["meeting", "record", "notes", "transcript"],
          run: () => { handleCommandText("/meetings"); },
        },
        {
          value: "meeting-notes",
          description: "Transcribe a meeting recording on this Mac and write notes with action items",
          keywords: ["meeting", "notes", "transcribe", "recording", "audio"],
          run: () => {
            handleCommandText("/meeting-notes");
          },
        },
        ...(alignTranscript
          ? [
              {
                value: "align-transcript",
                description:
                  "Align a transcript to its recording on this Mac and save word timings (SRT, WebVTT, TSV or JSON)",
                keywords: ["align", "transcript", "subtitles", "timings", "srt", "audio"],
                run: () => {
                  handleCommandText("/align-transcript");
                },
              },
            ]
          : []),
        {
          value: "mention",
          description: "Choose a reference for the next prompt",
          keywords: ["mention", "file", "reference"],
          insertText: "@",
          run: () => {},
        },
      ].filter((command) => !cliSlashCommandNames.has(command.value)),
    [cliSlashCommandNames, handleCommandText],
  );
  return useMemo(
    () => ({ appCommands, handleCommandText, isLocalCommand }),
    [appCommands, handleCommandText, isLocalCommand],
  );
}

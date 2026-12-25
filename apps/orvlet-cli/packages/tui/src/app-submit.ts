import type { SessionEvent, TurnId } from "@orvlet/contracts";
import type { ModelSelection } from "@orvlet/shared";
import type React from "react";
import type {
  DraftAttachment,
  Message,
  QueuedInput,
  SelectionState,
  SlashSelectionState,
  TranscriptPart,
  SubmitValueOptions,
} from "./app-model.js";
import { toPromptInput } from "./app-input.js";
import { upsertQueuedInput } from "./app-queued-inputs.js";
import {
  finalizeStreamProjectedMessages,
  projectedTranscriptHasResponse,
} from "./app-transcript-stream.js";
import { appendSystemErrorMessage } from "./app-transcript-errors.js";
import { formatFileDiffDisplay } from "./app-tool-diff-display.js";
import { buildToolTranscriptProjection } from "./app-tool-transcript.js";
import { imagesFromToolResultDisplay } from "./app-tool-images.js";
import {
  compactCommandFromText,
  createLocalCompactTimelineMessage,
  failLatestStartedCompactTimeline,
  upsertCompactTimelineMessage,
} from "./app-compact-timeline.js";
import type {
  TuiOptions,
  TuiRequestPermission,
  TuiRestoredTranscriptPart,
  TuiSubmitPromptResult,
} from "./types.js";

const LOCAL_USER_MESSAGE_ID_PREFIX = "local-user";

let localUserMessageSequence = 0;

export function appendAgentResult(
  current: Message[],
  result: TuiSubmitPromptResult,
  options: { workspaceDirectory?: string } = {},
): Message[] {
  // resume Only retained before returning content/role, resulting in sustainable reasoning/tool
  // part The original rendering is lost; here it is restored to TUI Structured parts, Continue to reuse real-time flow components.
  const restored = result.restoredMessages
    ? result.restoredMessages.map((message) =>
        restoreTranscriptMessage(message, options.workspaceDirectory),
      )
    : result.resetSessionProjection
      ? []
      : current;
  const finalized = finalizeStreamProjectedMessages(restored);
  if (!result.restoredMessages && projectedTranscriptHasResponse(finalized, result.response)) {
    return finalized;
  }
  if (result.response.trim().length === 0) {
    // streaming and steering paths can complete with no additional final text;
    // rendering a placeholder makes the transcript show a reply the agent never sent.
    return finalized;
  }
  return [
    ...finalized,
    {
      content: result.response,
      role: "agent",
    },
  ];
}

function restoreTranscriptMessage(
  message: NonNullable<TuiSubmitPromptResult["restoredMessages"]>[number],
  workspaceDirectory: string | undefined,
): Message {
  const parts = (message.parts ?? [])
    .map((part) => restoreTranscriptPart(part, workspaceDirectory))
    .filter((part): part is TranscriptPart => Boolean(part));
  const images = (message.parts ?? []).flatMap((part) =>
    part.type === "tool" ? imagesFromToolResultDisplay(part.resultDisplay) : [],
  );

  return {
    ...(message.id ? { id: message.id } : {}),
    content: message.content,
    ...(parts.length > 0 ? { parts } : {}),
    ...(images.length > 0 ? { images } : {}),
    role: message.role,
  };
}

function restoreTranscriptPart(
  part: TuiRestoredTranscriptPart,
  workspaceDirectory: string | undefined,
): TranscriptPart | undefined {
  if (part.type === "text") {
    return part.text.trim().length > 0 ? { text: part.text, type: "text" } : undefined;
  }

  if (part.type === "thought") {
    return part.text.trim().length > 0
      ? {
          contentCharCount: part.text.length,
          status: "thought",
          text: part.text,
          type: "thought",
        }
      : undefined;
  }

  const projection = buildToolTranscriptProjection(part.toolName, part.input, workspaceDirectory);
  const resultDisplay =
    part.resultDisplay?.kind === "file_diff"
      ? formatFileDiffDisplay(part.resultDisplay as Record<string, unknown>)
      : undefined;
  return {
    detailLines: projection.detailLines,
    ...(projection.revealDetailLines ? { revealDetailLines: projection.revealDetailLines } : {}),
    ...(part.error ? { error: part.error } : {}),
    ...(part.output ? { output: part.output } : {}),
    ...(resultDisplay ? { resultDisplay } : {}),
    status: part.status,
    title: projection.title ?? part.title,
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    type: "tool",
  };
}

/** The command of a one-line `!command` message (not `!!`, which is private and queues), or undefined. */
export function shellCommandDuringTurn(text: string): string | undefined {
  const trimmed = text.trim();
  if (!/^!(?!!)\S/u.test(trimmed) || /[\r\n]/u.test(trimmed)) return undefined;
  return trimmed.slice(1).trim();
}

export async function submitDuringActiveTurn(input: {
  activeTurnId?: TurnId;
  applyResult: (result: TuiSubmitPromptResult, preserveTurnState?: boolean) => void;
  applySessionEvent: (event: SessionEvent) => void;
  draftAttachments: DraftAttachment[];
  hasQueuedInputs?: boolean;
  options: TuiOptions;
  requestPermission: TuiRequestPermission;
  messageInsertIndex: number;
  setDraftValue: (value: string) => void;
  setLastError: (message: string | undefined) => void;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setQueuedInputs: React.Dispatch<React.SetStateAction<QueuedInput[]>>;
  setStatus: (status: string) => void;
  signal?: AbortSignal;
  text: string;
  modelSelection?: ModelSelection;
}): Promise<void> {
  if (!input.options.sendInput) {
    input.setStatus("Agent is still responding.");
    return;
  }
  // `!command` runs alongside the turn instead of waiting in the queue (row 1852), unless input is already
  // queued: then it waits behind that input and runs in order when the turn completes (row 1848).
  const shellCommand =
    input.draftAttachments.length === 0 && !input.hasQueuedInputs ? shellCommandDuringTurn(input.text) : undefined;
  if (shellCommand && input.options.runShellDuringTurn) {
    input.setDraftValue("");
    input.setStatus("Running the command alongside the turn...");
    try {
      const ran = await input.options.runShellDuringTurn(shellCommand, { signal: input.signal });
      if (ran.status === "ran" || ran.status === "failed") {
        input.setMessages((current) =>
          insertLocalUserMessageAt(
            current,
            createLocalUserMessage(redactSensitivePromptForTranscript(input.text.trim())),
            input.messageInsertIndex,
          ),
        );
        input.setStatus(
          ran.status === "ran"
            ? "Command finished. Its output joins the conversation at the turn's next step."
            : "Command did not run. The reason joins the conversation at the turn's next step.",
        );
        return;
      }
      if (ran.status === "not_run") {
        input.setDraftValue(input.text);
        input.setStatus(ran.reason);
        return;
      }
      // The turn ended first: send the message the normal way.
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      input.setDraftValue(input.text);
      input.setLastError(message);
      input.setMessages((current) => appendSystemErrorMessage(current, message));
      input.setStatus(`Command not run: ${message}.`);
      return;
    }
  }
  input.setDraftValue("");
  const compactCommand =
    input.draftAttachments.length === 0 ? compactCommandFromText(input.text) : undefined;
  const localUserMessage = createLocalUserMessage(redactSensitivePromptForTranscript(input.text));
  try {
    input.setStatus("Queueing input...");
    const result = await input.options.sendInput(
      toPromptInput(input.text, input.draftAttachments, input.modelSelection),
      {
        abortSignal: input.signal,
        delivery: "auto",
        expectedTurnId: input.activeTurnId,
        onEvent: input.applySessionEvent,
        requestPermission: input.requestPermission,
      },
    );
    if (result.kind === "started_turn" || result.kind === "command_result") {
      if (!compactCommand) {
        input.setMessages((current) =>
          insertLocalUserMessageAt(current, localUserMessage, input.messageInsertIndex),
        );
      }
      input.applyResult(
        compactCommand ? { ...result.result, response: "" } : result.result,
        result.kind === "command_result",
      );
      return;
    }
    if (result.kind !== "queued") {
      input.setDraftValue(input.text);
    } else {
      // The entry line has not yet been runtime Inject the model to the bottom and add it directly to transcript
      // It will be mixed with the current output response; first put it in the string zone above the input box.
      input.setQueuedInputs((current) =>
        upsertQueuedInput(current, {
          id: result.pendingInputId,
          text: localUserMessage.content,
        }),
      );
    }
    input.setStatus(
      result.kind === "queued"
        ? result.queueLength > 1
          ? `Input queued (${result.queueLength} pending).`
          : "Input queued."
        : `Input not queued: ${result.reason}.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.setLastError(message);
    input.setDraftValue(input.text);
    input.setMessages((current) => appendSystemErrorMessage(current, message));
    input.setStatus(`Input not queued: ${message}.`);
  }
}

export async function submitIdleTurn(input: {
  applyResult: (result: TuiSubmitPromptResult) => void;
  applySessionEvent: (event: SessionEvent) => void;
  draftAttachments: DraftAttachment[];
  options: TuiOptions;
  requestPermission: TuiRequestPermission;
  setBusy: (value: boolean) => void;
  setDraftAttachments: React.Dispatch<React.SetStateAction<DraftAttachment[]>>;
  setDraftValue: (value: string) => void;
  setLastError: (message: string | undefined) => void;
  setLiveModelText: (value: string) => void;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setSelection: React.Dispatch<React.SetStateAction<SelectionState | undefined>>;
  setSlashSelection: React.Dispatch<React.SetStateAction<SlashSelectionState | undefined>>;
  setStatus: (status: string) => void;
  setStatusDetails: React.Dispatch<React.SetStateAction<string[]>>;
  submitOptions?: SubmitValueOptions;
  text: string;
  modelSelection?: ModelSelection;
  turnRef: React.MutableRefObject<AbortController | undefined>;
}): Promise<void> {
  const promptInput = toPromptInput(input.text, input.draftAttachments, input.modelSelection);
  const compactCommand =
    input.draftAttachments.length === 0 ? compactCommandFromText(input.text) : undefined;
  const abortController = new AbortController();
  input.turnRef.current = abortController;
  input.setDraftValue("");
  input.setDraftAttachments([]);
  input.setBusy(true);
  input.setLastError(undefined);
  input.setStatus("Thinking...");
  input.setStatusDetails([]);
  input.setLiveModelText("");
  if (!input.submitOptions?.preserveSelection) input.setSelection(undefined);
  input.setSlashSelection(undefined);
  if (compactCommand) {
    // `/compact` to control the command, TUI before rendering it user row;
    // app The side is special compaction A cross-bar, which leads to a lack of semanticity between the two ends. This is a direct line timeline row.
    input.setMessages((current) =>
      upsertCompactTimelineMessage(
        current,
        createLocalCompactTimelineMessage({
          command: compactCommand,
          status: "started",
        }),
      ),
    );
  } else {
    const images = input.draftAttachments.flatMap((attachment) =>
      attachment.type === "image"
        ? [{ dataUrl: attachment.dataUrl, label: `image #${attachment.id}` }]
        : [],
    );
    input.setMessages((current) => [
      ...current,
      {
        content: redactSensitivePromptForTranscript(input.text),
        ...(images.length > 0 ? { images } : {}),
        role: "user",
      },
    ]);
  }

  try {
    const result = await input.options.submitPrompt(promptInput, {
      abortSignal: abortController.signal,
      onEvent: input.applySessionEvent,
      requestPermission: input.requestPermission,
    });
    input.applyResult(compactCommand ? { ...result, response: "" } : result);
  } catch (error) {
    if (abortController.signal.aborted) {
      input.setLastError(undefined);
      input.setStatus(input.submitOptions?.abortStatus ?? "Operation cancelled.");
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    input.setLastError(message);
    input.setStatus("Turn failed.");
    input.setMessages((current) =>
      compactCommand
        ? failLatestStartedCompactTimeline(current, message)
        : appendSystemErrorMessage(current, message),
    );
  } finally {
    input.setBusy(false);
    if (input.turnRef.current === abortController) {
      input.turnRef.current = undefined;
    }
  }
}

function createLocalUserMessage(content: string): Message & { id: string } {
  localUserMessageSequence += 1;
  return {
    content,
    id: `${LOCAL_USER_MESSAGE_ID_PREFIX}-${localUserMessageSequence}`,
    role: "user",
  };
}

// /login is no longer a built-in command, but people may still paste a key after it out of habit.
// Keep any argument out of the transcript, matching how command history drops /login entirely.
function redactSensitivePromptForTranscript(text: string): string {
  const trimmed = text.trim();
  if (/^\/mcp\s+wizard-secret\b/iu.test(trimmed)) return "/mcp wizard-secret <redacted>";
  return /^\/login\s+\S/iu.test(trimmed) ? "/login <redacted>" : text;
}

function insertLocalUserMessageAt(
  messages: Message[],
  message: Message & { id: string },
  index: number,
): Message[] {
  const insertionIndex = Math.max(0, Math.min(messages.length, Math.floor(index)));
  return [...messages.slice(0, insertionIndex), message, ...messages.slice(insertionIndex)];
}

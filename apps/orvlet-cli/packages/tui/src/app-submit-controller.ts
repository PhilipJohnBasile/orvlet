import React from "react";
import type { ModelSelection } from "@orvlet/shared";
import { localComposerCommand } from "./app-local-commands.js";
import { handleSecretsCommand } from "./app-secret-display.js";
import { handleTaskStopCommand } from "./app-task-stop.js";
import { MCP_ADD_COMMAND, mcpAddPermissionRequest, planMcpAdd } from "./app-mcp-add-wizard.js";
import type { SessionEvent, TurnId } from "@orvlet/contracts";
import { submitDuringActiveTurn, submitIdleTurn } from "./app-submit.js";
import type {
  DraftAttachment,
  Message,
  QueuedInput,
  SelectionState,
  SubmitValueOptions,
  SlashSelectionState,
} from "./app-model.js";
import type { TuiOptions, TuiRequestPermission, TuiSubmitPromptResult } from "./types.js";

export function useSubmitValue(input: {
  activeTurnId?: TurnId;
  applyResult: (result: TuiSubmitPromptResult, preserveTurnState?: boolean) => void;
  applySessionEvent: (event: SessionEvent) => void;
  busy: boolean;
  draftAttachmentsRef: React.MutableRefObject<DraftAttachment[]>;
  /** Input is already waiting in the queue: a one-line !command waits behind it instead of running ahead (row 1848). */
  hasQueuedInputs?: boolean;
  emptyPromptStatus: string;
  messageInsertIndex: number;
  options: TuiOptions;
  requestPermission: TuiRequestPermission;
  resolveSubmittedText: (submittedValue: string) => string;
  resolveSubmittedModel?: (submittedValue: string) => ModelSelection | undefined;
  setBusy: (value: boolean) => void;
  setDraftAttachments: React.Dispatch<React.SetStateAction<DraftAttachment[]>>;
  setDraftValue: (value: string) => void;
  setLastError: (message: string | undefined) => void;
  setLiveModelText: (value: string) => void;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setQueuedInputs: React.Dispatch<React.SetStateAction<QueuedInput[]>>;
  setSelection: React.Dispatch<React.SetStateAction<SelectionState | undefined>>;
  setSlashSelection: React.Dispatch<React.SetStateAction<SlashSelectionState | undefined>>;
  setStatus: (status: string) => void;
  setStatusDetails: React.Dispatch<React.SetStateAction<string[]>>;
  turnRef: React.MutableRefObject<AbortController | undefined>;
}): (submittedValue: string, options?: SubmitValueOptions) => Promise<void> {
  const localCommandRef = React.useRef<AbortController | undefined>(undefined);
  // The latest submit function: a dictation that ends later is sent with the state of that moment
  // (a turn may have started or finished while the user spoke).
  const latestSubmitRef = React.useRef<((value: string, options?: SubmitValueOptions) => Promise<void>) | undefined>(undefined);
  React.useEffect(() => () => localCommandRef.current?.abort(), []);
  const submit = React.useCallback(
    async (submittedValue: string, options: SubmitValueOptions = {}) => {
      const text = input.resolveSubmittedText(submittedValue).trim();
      const modelSelection = input.resolveSubmittedModel?.(submittedValue);
      if (!text) {
        input.setStatus(input.emptyPromptStatus);
        return;
      }

      // New input (including /new or /resume) invalidates an older local report.
      localCommandRef.current?.abort();
      localCommandRef.current = undefined;
      const taskStop = handleTaskStopCommand({ text,
        sessionId: input.options.getMainSessionId?.(), controller: input.turnRef.current,
        hasAttachments: input.draftAttachmentsRef.current.length > 0 });
      if (taskStop) {
        input.setStatus(taskStop);
        input.setSlashSelection(undefined);
        if (input.draftAttachmentsRef.current.length === 0) input.setDraftValue("");
        return;
      }
      if (/^\/tasks(?:\s|$)/iu.test(text) && (input.busy || input.draftAttachmentsRef.current.length > 0)) {
        input.setStatus(input.busy
          ? "Wait for the current turn to finish before managing tasks, or use /tasks stop. Your draft is kept."
          : "Task commands do not take attachments. Your draft is kept.");
        return;
      }
      if (
        /^\/(?:model|new|clear)(?:\s|$)/iu.test(text) &&
        (input.busy || input.draftAttachmentsRef.current.length > 0)
      ) {
        input.setStatus(
          input.busy
            ? "Wait for the current turn to finish before changing models or starting a new session. Your draft is kept."
            : "Model and new-session commands do not take attachments. Your draft is kept.",
        );
        return;
      }
      // Voice input (specs/cli-voice.md): /voice dictates into the draft, /voice send sends like typing.
      const voiceCommand = /^\/voice(?:\s+(on|off|allow|send))?$/iu.exec(text);
      if (voiceCommand) {
        input.setSlashSelection(undefined);
        const voice = input.options.voice;
        if (!voice) {
          input.setStatus("Voice input is not available in this client.");
          return;
        }
        const action = voiceCommand[1]?.toLowerCase();
        input.setDraftValue("");
        if (action === "on" || action === "off" || action === "allow") {
          input.setStatus(await voice.command(action));
          return;
        }
        const controller = new AbortController();
        localCommandRef.current = controller;
        // The task this dictation belongs to (specs/cli-voice.md, "Intended task").
        const sessionAtStart = input.options.getMainSessionId?.();
        input.setStatus("Listening… (stops after a pause; sending anything else cancels)");
        const dictated = await voice.dictate({
          signal: controller.signal,
          onPartial: (partial) => {
            if (!controller.signal.aborted) input.setStatus(`Listening… ${partial}`);
          },
        });
        if (localCommandRef.current === controller) localCommandRef.current = undefined;
        if (controller.signal.aborted) return;
        if ("message" in dictated) {
          input.setStatus(dictated.message);
          return;
        }
        if (action !== "send") {
          input.setDraftValue(dictated.text);
          input.setStatus("Dictated. Edit the text or press Enter to send it.");
          return;
        }
        // Another task became the active one while the user spoke: nothing is sent to either.
        if (input.options.getMainSessionId?.() !== sessionAtStart) {
          input.setDraftValue(dictated.text);
          input.setStatus("The task changed while you were speaking, so the dictated text was not sent. It is in the draft.");
          return;
        }
        // Sent exactly like typed text: a prompt when idle, a steering message during a turn.
        await latestSubmitRef.current?.(dictated.text, options);
        return;
      }
      // `/secrets show|hide` (specs/secret-display-masking.md): local, never sent to the model.
      const secrets = handleSecretsCommand(text);
      if (secrets) {
        input.setDraftValue("");
        input.setSlashSelection(undefined);
        input.setStatus(secrets.status);
        // Re-render the transcript so every tool row picks up the new state.
        if (secrets.changed) input.setMessages((current) => [...current]);
        return;
      }
      if (MCP_ADD_COMMAND.test(text)) {
        input.setDraftValue("");
        input.setSlashSelection(undefined);
        const add = input.options.addMcpServer;
        if (!add) {
          input.setStatus("Adding MCP servers is not available in this client. Use `orvlet mcp add`.");
          return;
        }
        try {
          const answered = await input.requestPermission(mcpAddPermissionRequest());
          const answers = (answered.modifiedInput as { answers?: Record<string, string> } | undefined)?.answers;
          const plan = answered.decision === "modify" && answers ? planMcpAdd(answers) : ({ ok: false, message: "MCP setup cancelled; nothing was added." } as const);
          const result = plan.ok ? await add(plan.argv) : { ok: false, message: plan.message };
          input.setMessages((current) => [...current, { role: "system", content: result.message }]);
          input.setStatus(result.ok ? "MCP server added. Restart the session to use it." : "MCP server not added.");
        } catch (error) {
          input.setStatus(error instanceof Error ? error.message : "MCP setup failed.");
        }
        return;
      }
      const localCommand = localComposerCommand(text, input.draftAttachmentsRef.current);
      if (localCommand) {
        input.setSlashSelection(undefined);
        if (localCommand.error) {
          input.setStatus(localCommand.error);
          return;
        }
        if (localCommand.name === "mention") {
          if (!input.options.listWorkspacePathSuggestions) {
            input.setStatus("Workspace references are not available in this client.");
            return;
          }
          input.setDraftValue(localCommand.replacement);
          input.setStatus("Choose a workspace reference. Draft attachments are kept.");
          return;
        }
        const controller = new AbortController();
        localCommandRef.current = controller;
        input.setDraftValue(localCommand.replacement);
        try {
          const result = await input.options.submitPrompt(localCommand.commandText, {
            abortSignal: controller.signal,
          });
          if (controller.signal.aborted) return;
          // A local report must not finalize streaming parts or reset the active turn's projection.
          input.setMessages((current) => [
            ...current,
            { role: "system", content: result.response },
          ]);
        } catch (error) {
          if (!controller.signal.aborted)
            input.setStatus(error instanceof Error ? error.message : "Local inspection failed.");
        } finally {
          if (localCommandRef.current === controller) localCommandRef.current = undefined;
        }
        return;
      }

      if (input.busy) {
        await submitDuringActiveTurn({
          activeTurnId: input.activeTurnId,
          applyResult: input.applyResult,
          applySessionEvent: input.applySessionEvent,
          draftAttachments: input.draftAttachmentsRef.current,
          hasQueuedInputs: input.hasQueuedInputs === true,
          messageInsertIndex: input.messageInsertIndex,
          options: input.options,
          requestPermission: input.requestPermission,
          setDraftValue: input.setDraftValue,
          setLastError: input.setLastError,
          setMessages: input.setMessages,
          setQueuedInputs: input.setQueuedInputs,
          setStatus: input.setStatus,
          signal: input.turnRef.current?.signal,
          text,
          modelSelection,
        });
        return;
      }

      await submitIdleTurn({
        applyResult: input.applyResult,
        applySessionEvent: input.applySessionEvent,
        draftAttachments: input.draftAttachmentsRef.current,
        options: input.options,
        requestPermission: input.requestPermission,
        setBusy: input.setBusy,
        setDraftAttachments: input.setDraftAttachments,
        setDraftValue: input.setDraftValue,
        setLastError: input.setLastError,
        setLiveModelText: input.setLiveModelText,
        setMessages: input.setMessages,
        setSelection: input.setSelection,
        setSlashSelection: input.setSlashSelection,
        setStatus: input.setStatus,
        setStatusDetails: input.setStatusDetails,
        submitOptions: options,
        text,
        modelSelection,
        turnRef: input.turnRef,
      });
    },
    [input],
  );
  latestSubmitRef.current = submit;
  return submit;
}

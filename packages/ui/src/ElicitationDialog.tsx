/* eslint-disable max-lines */
import { resolveElicitationOptionPreview } from "@/lib/elicitationOptionPreview.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { OrvletElicitationQuestion, OrvletElicitationRequest } from "@orvlet/shared";
import type { InteractionAutoResolution } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildA2uiActionResponse,
  correlateA2uiActionResponse,
  createA2uiPendingActions,
  registerA2uiActionCall,
} from "@orvlet/shared/a2ui";
import { A2uiSurfaceBlock } from "@/a2ui/A2uiSurfaceBlock.js";
import { A2uiActionResponderContext, type A2uiActionResponseRequest } from "@/a2ui/A2uiParts.js";
import { CheckIcon, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Info } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { Textarea } from "@/components/ui/textarea.js";
import { InteractionRequestOriginBadge } from "@/InteractionRequestOriginBadge.js";
import { BlockedKindStatusBadge } from "@/BlockedKindStatusBadge.js";
import { isImeComposingKeyEvent } from "@/lib/imeComposition.js";
import type { ElicitationAnswerAttachment, ElicitationFormDraft } from "@/store/orvletSessionStoreTypes.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { toast } from "@/components/ui/toast.js";
import { fileAttachmentSizeProblem } from "@/lib/fileAttachmentGuard.js";
import {
  MAX_ELICITATION_ATTACHMENTS,
  appendAttachmentPaths,
  elicitationAttachmentSubmitBlocker,
  fileToBase64,
} from "@/lib/elicitationAttachments.js";
import { useOrvletIntl } from "./i18n/IntlProvider.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { usePlanApprovalFocusReturn } from "@/hooks/usePlanApprovalFocusReturn.js";

interface ElicitationDialogProps {
  request: OrvletElicitationRequest;
  autoResolution?: InteractionAutoResolution;
  onRespond: (
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => void;
  /** Normal AskUserQuestion first suspends the source; on failure it returns false, allowing the next operation to be re-examined. */
  onFirstInteraction?: (
    source: ElicitationAutoResolutionSnoozeSource,
  ) => boolean | void | Promise<boolean | void>;
  initialFormDraft?: ElicitationFormDraft;
  onFormDraftChange?: (requestId: string, draft: ElicitationFormDraft) => void;
  /** External question protocols may offer choices without accepting custom answers or files. */
  offeredAnswersOnly?: boolean;
  /** A local dismissal can hide the panel without resolving the owner's pending request. */
  onDismiss?: () => void;
}

type ElicitationAutoResolutionSnoozeSource = "panelHover" | "answer" | "navigation" | "countdown";

const ELICITATION_FINAL_MINUTE_MS = 60_000;
const PLAN_APPROVAL_APPROVE_VALUE = "approve";
const PLAN_APPROVAL_FRESH_CONTEXT_VALUE = "implement_fresh_context";

function getElicitationCountdownSeconds(
  autoResolution: InteractionAutoResolution | undefined,
  now: number,
): number | null {
  if (!autoResolution || autoResolution.state === "snoozed") return null;
  const remainingMs = autoResolution.deadlineAt - now;
  if (remainingMs <= 0 || remainingMs >= ELICITATION_FINAL_MINUTE_MS) return null;
  return Math.max(1, Math.floor(remainingMs / 1_000));
}

function getElicitationCountdownRefreshDelay(
  autoResolution: InteractionAutoResolution | undefined,
  now: number,
): number | null {
  if (!autoResolution || autoResolution.state === "snoozed") return null;
  const remainingMs = autoResolution.deadlineAt - now;
  if (remainingMs <= 0) return null;
  if (remainingMs >= ELICITATION_FINAL_MINUTE_MS) {
    return remainingMs - (ELICITATION_FINAL_MINUTE_MS - 1);
  }
  const seconds = Math.max(1, Math.floor(remainingMs / 1_000));
  if (seconds <= 1) return remainingMs;
  return Math.max(1, remainingMs - (seconds * 1_000 - 1));
}

function useElicitationCountdownSeconds(autoResolution: InteractionAutoResolution | undefined) {
  const [clockNow, setClockNow] = useState(Date.now);

  useEffect(() => {
    if (!autoResolution || autoResolution.state === "snoozed") return;
    let timeoutId: number | undefined;
    const schedule = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      const now = Date.now();
      setClockNow(now);
      if (document.visibilityState === "hidden") return;
      const delay = getElicitationCountdownRefreshDelay(autoResolution, now);
      if (delay !== null) {
        timeoutId = window.setTimeout(schedule, delay);
      }
    };
    schedule();
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [
    autoResolution?.state,
    autoResolution?.startedAt,
    autoResolution?.state === "snoozed" ? autoResolution.snoozedAt : autoResolution?.deadlineAt,
  ]);

  return getElicitationCountdownSeconds(autoResolution, clockNow);
}

interface NormalizedElicitationQuestion extends OrvletElicitationQuestion {
  key: string;
}

interface AnswerDraft {
  selectedValues: string[];
  customAnswer: string;
  /** Row 3142: files attached to the free-text answer, kept per question. */
  attachments?: ElicitationAnswerAttachment[];
}

type DraftState = Record<string, AnswerDraft>;

type ElicitationCustomInputKeyAction =
  | "advance"
  | "submit"
  | "previous"
  | "dismiss"
  | "previousOption"
  | "nextOption";

function resolveElicitationCustomInputKeyAction(event: {
  key: string;
  advanceKind?: "next" | "submit";
  ctrlKey?: boolean;
  metaKey?: boolean;
  compositionActive?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
  isPlanApproval?: boolean;
  hasPreviousQuestion?: boolean;
}): ElicitationCustomInputKeyAction | null {
  // Custom responses use automatically switchable text boxes; for ordinary AskUserQuestion, Enter follows the current topic.
  // advance/submit wording, ExitPlanMode approval boundary; bare Enter can submit directly.
  // Chinese IME Enter confirms the candidate composition, so the agent cannot be submitted by mistake.
  if (isImeComposingKeyEvent(event)) {
    return null;
  }

  // Reason: the input box is also the final option; handling only Enter/Escape prevents the upper key from leaving after input.
  // Navigation reuses the options' focus index, and checks it after IME composition to avoid jumping when selecting candidate words.
  if (event.key === "ArrowUp") return "previousOption";
  if (event.key === "ArrowDown") return "nextOption";

  if (event.key === "Enter") {
    if (event.ctrlKey || event.metaKey || event.isPlanApproval) {
      return "submit";
    }
    return event.advanceKind === "submit" ? "submit" : "advance";
  }

  if (event.key === "Escape") {
    if (!event.isPlanApproval && event.hasPreviousQuestion) {
      return "previous";
    }
    return "dismiss";
  }

  return null;
}

function normalizeElicitationQuestions(
  request: OrvletElicitationRequest,
): NormalizedElicitationQuestion[] {
  const sourceQuestions =
    request.questions && request.questions.length > 0
      ? request.questions
      : [
          {
            question: request.message,
            header: request.header ?? request.message,
            options: request.options,
            ...(request.multiSelect ? { multiSelect: true } : {}),
          },
        ];

  return sourceQuestions.map((question, index) => ({
    key: `${index}:${question.question}`,
    question: question.question,
    header: question.header,
    options: question.options.map((option) => ({
      value: option.value,
      label: option.label || option.value,
      description: option.description,
      ...(option.preview ? { preview: option.preview } : {}),
    })),
    ...(question.multiSelect ? { multiSelect: true } : {}),
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const A2UI_QUESTION_SURFACE_MAX_CHARS = 64 * 1024;

/**
 * The A2UI messages an AskUserQuestion carries (row 2514). The elicitation event's `schema` is the
 * tool input, so the surface arrives with the question and is bounded again at the renderer.
 */
function readA2uiQuestionSurface(request: OrvletElicitationRequest): string | null {
  if (!isRecord(request.schema) || request.schema.toolName !== "AskUserQuestion") return null;
  const source = request.schema.a2ui;
  return typeof source === "string" && source.length > 0 && source.length <= A2UI_QUESTION_SURFACE_MAX_CHARS
    ? source
    : null;
}

function isPlanApprovalElicitationRequest(request: OrvletElicitationRequest): boolean {
  const schema = request.schema;
  return (
    isRecord(schema) && schema.interaction === "plan_approval" && schema.toolName === "ExitPlanMode"
  );
}

function createInitialElicitationDrafts(
  questions: readonly NormalizedElicitationQuestion[],
  request: OrvletElicitationRequest,
): DraftState {
  return Object.fromEntries(
    questions.map((question, index) => {
      const draftValues =
        request.answerDrafts?.[`answer_${index}`] ?? request.answerDrafts?.[String(index)] ?? [];
      const optionValues = new Set(question.options.map((option) => option.value));
      const selectedValues = draftValues.filter((value) => optionValues.has(value));
      const customAnswer = draftValues.filter((value) => !optionValues.has(value)).join(", ");
      return [question.key, { selectedValues, customAnswer }];
    }),
  );
}

function normalizeInitialQuestionIndex(
  request: OrvletElicitationRequest,
  questions: readonly NormalizedElicitationQuestion[],
) {
  if (questions.length === 0) {
    return 0;
  }
  const index = request.currentQuestionIndex;
  if (typeof index !== "number" || !Number.isInteger(index)) {
    return 0;
  }
  return Math.max(0, Math.min(index, questions.length - 1));
}

function getQuestionOptionCount(question: NormalizedElicitationQuestion | undefined, offeredAnswersOnly = false) {
  if (!question) {
    return 0;
  }
  return question.options.length + (offeredAnswersOnly && question.options.length > 0 ? 0 : 1);
}

function getPreferredActiveOptionIndex(
  question: NormalizedElicitationQuestion | undefined,
  drafts: DraftState,
) {
  if (!question) {
    return 0;
  }
  const draft = drafts[question.key];
  const selectedValue = draft?.selectedValues[0];
  if (selectedValue) {
    const selectedIndex = question.options.findIndex((option) => option.value === selectedValue);
    if (selectedIndex >= 0) {
      return selectedIndex;
    }
  }
  if (draft?.customAnswer.trim()) {
    return question.options.length;
  }
  // Do not pre-select any option, avoid users focusing the keyboard ( bg-hover)misunderstood"selected".
  // Users must navigate or click through the direction key to focus on the option, focusing on the back point to continue/Submission will be automatically replaced.
  return -1;
}

function getQuestionAnswers(question: NormalizedElicitationQuestion, drafts: DraftState): string[] {
  const draft = drafts[question.key] ?? {
    selectedValues: [],
    customAnswer: "",
  };
  const customAnswer = appendAttachmentPaths(draft.customAnswer.trim(), draft.attachments).trim();
  return [...draft.selectedValues, ...(customAnswer ? [customAnswer] : [])];
}

function buildElicitationResponseContent(
  questions: readonly NormalizedElicitationQuestion[],
  drafts: DraftState,
): Record<string, unknown> {
  // AskUserQuestion It is optional to clarify, not to fill in the form. only submit the user’s real answer,
  // Avoid false preferences with empty string; partial or empty answers by Agent Use the best judgment to continue.
  const answers = Object.fromEntries(
    questions.flatMap((question) => {
      const questionAnswers = getQuestionAnswers(question, drafts);
      return questionAnswers.length > 0 ? [[question.question, questionAnswers.join(", ")]] : [];
    }),
  );
  const content: Record<string, unknown> = { answers };

  questions.forEach((question, index) => {
    const questionAnswers = getQuestionAnswers(question, drafts);
    if (questionAnswers.length > 0) {
      content[`answer_${index}`] = question.multiSelect ? questionAnswers : questionAnswers[0];
    }
  });

  // Compatible with the old version agent to read { answer } The path.
  const onlyQuestion = questions.length === 1 ? questions[0] : undefined;
  if (onlyQuestion) {
    const questionAnswers = getQuestionAnswers(onlyQuestion, drafts);
    if (questionAnswers.length > 0) {
      content.answer = onlyQuestion.multiSelect ? questionAnswers : questionAnswers[0];
    }
  }

  return content;
}

function updateElicitationDraftsForOption(
  drafts: DraftState,
  question: NormalizedElicitationQuestion,
  optionValue: string,
): DraftState {
  const currentDraft = drafts[question.key] ?? {
    selectedValues: [],
    customAnswer: "",
  };
  const nextDraft = question.multiSelect
    ? {
        ...currentDraft,
        selectedValues: currentDraft.selectedValues.includes(optionValue)
          ? currentDraft.selectedValues.filter((value) => value !== optionValue)
          : [...currentDraft.selectedValues, optionValue],
      }
    : { ...currentDraft, selectedValues: [optionValue], customAnswer: "" };
  return {
    ...drafts,
    [question.key]: nextDraft,
  };
}

function getElicitationQuestionAdvanceKind(
  questions: readonly NormalizedElicitationQuestion[],
  questionIndex: number,
): "next" | "submit" {
  return questionIndex >= questions.length - 1 ? "submit" : "next";
}

export function ElicitationDialog(props: ElicitationDialogProps) {
  // Normal AskUserQuestion The first operation will be autoResolution Updated from time to time
  // snoozed, The project is rebuilt request Objects, but business requestId No change. if you request/questions
  // Recall, local questionIndex and drafts It will be dissolved and jumped back to the first topic.
  // using key Connect the local form instance to the agreement identity: the same request keeps progress and the new request is fully initiated.
  return <ElicitationDialogContent key={props.request.requestId} {...props} />;
}

function ElicitationDialogContent({
  request,
  autoResolution,
  onRespond,
  onFirstInteraction,
  initialFormDraft,
  onFormDraftChange,
  offeredAnswersOnly = false,
  onDismiss,
}: ElicitationDialogProps) {
  const { intl } = useOrvletIntl();
  const questions = useMemo(() => normalizeElicitationQuestions(request), [request]);
  const [questionIndex, setQuestionIndex] = useState(
    () => initialFormDraft?.questionIndex ?? normalizeInitialQuestionIndex(request, questions),
  );
  const [activeOptionIndex, setActiveOptionIndex] = useState(() =>
    isPlanApprovalElicitationRequest(request) ? 0 : -1,
  );
  const [drafts, setDrafts] = useState<DraftState>(
    () => initialFormDraft?.drafts ?? createInitialElicitationDrafts(questions, request),
  );
  const [isQuestionExpanded, setIsQuestionExpanded] = useState(false);
  const [isDialogExpanded, setIsDialogExpanded] = useState(true);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const customInputRef = useRef<HTMLTextAreaElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const customInputCompositionActiveRef = useRef(false);
  const firstInteractionReportedRef = useRef(false);
  const countdownSeconds = useElicitationCountdownSeconds(autoResolution);
  // Plan approval and questions: answer keys wait for the arming delay (specs/tool-approvals.md,
  // "Keyboard arming after focus changes"). Clicks are immediate.
  const { armed: keysArmed, keysState } = useApprovalKeyboardArming(cardRef, request.requestId);

  useEffect(() => {
    onFormDraftChange?.(request.requestId, { questionIndex, drafts });
  }, [drafts, onFormDraftChange, questionIndex, request.requestId]);

  const reportFirstInteraction = useCallback(
    (source: ElicitationAutoResolutionSnoozeSource) => {
      if (firstInteractionReportedRef.current) return;
      firstInteractionReportedRef.current = true;
      let request: boolean | void | Promise<boolean | void>;
      try {
        request = onFirstInteraction?.(source);
      } catch {
        firstInteractionReportedRef.current = false;
        return;
      }
      void Promise.resolve(request)
        .then((accepted) => {
          if (accepted === false) firstInteractionReportedRef.current = false;
        })
        .catch(() => {
          firstInteractionReportedRef.current = false;
        });
    },
    [onFirstInteraction],
  );

  useEffect(() => {
    setIsQuestionExpanded(false);
  }, [questionIndex]);

  const currentQuestion = questions[questionIndex];
  const currentDraft = currentQuestion
    ? (drafts[currentQuestion.key] ?? { selectedValues: [], customAnswer: "" })
    : undefined;
  const isPlanApproval = isPlanApprovalElicitationRequest(request);
  usePlanApprovalFocusReturn(cardRef, isPlanApproval);
  // Row 3142: this dialog is the custom-answer surface. The shared question contract has no
  // allowCustom/freeText flag, and a normal AskUserQuestion keeps accepting a custom answer even
  // when it lists options; genuine choice-only MCP/ACP forms are rendered separately by
  // renderMcpElicitationInteraction. Plan approval is an approval, so it takes no answer files.
  const supportsAnswerAttachments = currentQuestion !== undefined && !isPlanApproval && !offeredAnswersOnly;
  // Row 2514: a surface action press is returned as this question's answer, so the running agent
  // receives `{version, actionId, callId, status, result}` as an AskUserQuestion tool result.
  const a2uiSurface = useMemo(() => readA2uiQuestionSurface(request), [request]);
  const surfaceResponder = useMemo(() => {
    if (!a2uiSurface) return null;
    return {
      respond: async (input: A2uiActionResponseRequest): Promise<void> => {
        const result: Record<string, string> = {
          name: input.name,
          surfaceId: input.surfaceId,
          sourceComponentId: input.componentId,
          timestamp: new Date().toISOString(),
        };
        for (const { key, value } of input.context.slice(0, 32)) result[key] = value;
        const response = buildA2uiActionResponse({ actionId: input.actionId, callId: input.callId, result });
        const pending = registerA2uiActionCall(createA2uiPendingActions(), input.actionId, input.callId);
        const matched = correlateA2uiActionResponse(pending, response);
        if (matched.kind !== "matched") throw new Error("The action response did not match its call.");
        const questionText = questions[0]?.question ?? request.message;
        onRespond(request.requestId, "accept", {
          answers: { [questionText]: JSON.stringify(matched.response) },
        });
      },
    };
  }, [a2uiSurface, onRespond, questions, request.message, request.requestId]);
  const optionPreview = resolveElicitationOptionPreview(
    currentQuestion,
    activeOptionIndex,
    currentDraft?.selectedValues ?? [],
  );

  useEffect(() => {
    if (getQuestionOptionCount(currentQuestion, offeredAnswersOnly) === 0 || activeOptionIndex < 0) {
      return;
    }
    const frameId = requestAnimationFrame(() => {
      if (activeOptionIndex < (currentQuestion?.options.length ?? 0)) {
        optionRefs.current[activeOptionIndex]?.focus();
        return;
      }
      customInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [activeOptionIndex, currentQuestion, offeredAnswersOnly]);

  // The initial activeOptionIndex=-1 When no button has a focus. card container automatically after focus
  // Acceptable keyboard events, captured in the container layer Tab/↓/↑/Enter Start navigation or advance.
  useEffect(() => {
    if (activeOptionIndex < 0) {
      const frameId = requestAnimationFrame(() => {
        cardRef.current?.focus();
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [activeOptionIndex]);

  const updateDraft = useCallback(
    (question: NormalizedElicitationQuestion, updater: (draft: AnswerDraft) => AnswerDraft) => {
      setDrafts((current) => ({
        ...current,
        [question.key]: updater(current[question.key] ?? { selectedValues: [], customAnswer: "" }),
      }));
    },
    [],
  );

  const updateCustomAnswer = useCallback(
    (question: NormalizedElicitationQuestion, value: string) => {
      reportFirstInteraction("answer");
      updateDraft(question, (draft) => ({
        ...draft,
        selectedValues: question.multiSelect ? draft.selectedValues : [],
        customAnswer: value,
      }));
    },
    [reportFirstInteraction, updateDraft],
  );

  // Row 3142: attachments of the custom answer. A file with a path on disk is referenced where it
  // is; pasted bytes are stored first. The dialog's draft is the only owner; the refs below retain
  // upload sources only so a failed row can be retried, and they never outlive the question.
  const platform = usePlatform();
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentSourcesRef = useRef<Map<string, { questionKey: string; file: File }>>(new Map());
  const startedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const activeQuestionKeysRef = useRef<Set<string>>(new Set());
  activeQuestionKeysRef.current = new Set(questions.map((question) => question.key));

  useEffect(() => {
    return () => {
      attachmentSourcesRef.current.clear();
      startedAttachmentIdsRef.current.clear();
    };
  }, []);

  // A replaced request/question must not keep an old draft or an old retry source.
  useEffect(() => {
    const activeKeys = new Set(questions.map((question) => question.key));
    setDrafts((current) => {
      const entries = Object.entries(current);
      if (entries.every(([key]) => activeKeys.has(key))) return current;
      return Object.fromEntries(entries.filter(([key]) => activeKeys.has(key)));
    });
    for (const [id, source] of attachmentSourcesRef.current) {
      if (activeKeys.has(source.questionKey)) continue;
      attachmentSourcesRef.current.delete(id);
      startedAttachmentIdsRef.current.delete(id);
    }
  }, [questions]);

  // Only committed draft rows own retained File objects. Drop overflow sources before the upload
  // effect runs; functional draft updaters remain pure and never mutate these transient refs.
  useEffect(() => {
    const admittedIds = new Set(
      Object.values(drafts).flatMap((draft) => (draft.attachments ?? []).map((item) => item.id)),
    );
    for (const id of attachmentSourcesRef.current.keys()) {
      if (!admittedIds.has(id)) attachmentSourcesRef.current.delete(id);
    }
    for (const id of startedAttachmentIdsRef.current) {
      if (!admittedIds.has(id)) startedAttachmentIdsRef.current.delete(id);
    }
  }, [drafts]);

  const patchAttachment = useCallback(
    (questionKey: string, id: string, patch: Partial<ElicitationAnswerAttachment>) => {
      setDrafts((current) => {
        if (!activeQuestionKeysRef.current.has(questionKey)) return current;
        const draft = current[questionKey];
        if (!draft) return current;
        const attachments = draft.attachments;
        if (!attachments?.some((item) => item.id === id)) return current;
        return {
          ...current,
          [questionKey]: {
            ...draft,
            attachments: attachments.map((item) => (item.id === id ? { ...item, ...patch } : item)),
          },
        };
      });
    },
    [],
  );

  const removeAttachment = useCallback((questionKey: string, id: string) => {
    attachmentSourcesRef.current.delete(id);
    startedAttachmentIdsRef.current.delete(id);
    setDrafts((current) => {
      const draft = current[questionKey];
      if (!draft?.attachments) return current;
      return {
        ...current,
        [questionKey]: {
          ...draft,
          attachments: draft.attachments.filter((item) => item.id !== id),
        },
      };
    });
  }, []);

  const uploadAttachment = useCallback(
    async (questionKey: string, item: ElicitationAnswerAttachment, file: File) => {
      try {
        let path: string | undefined;
        try {
          path = platform.getPathForFile?.(file)?.trim() || undefined;
        } catch {
          path = undefined;
        }
        if (!path) {
          const stored = await platform.createTempTextAttachment?.({
            text: "",
            base64: await fileToBase64(file),
            filename: item.filename,
            mimeType: file.type || "application/octet-stream",
          });
          if (!stored) throw new Error("This computer cannot store attachments.");
          path = stored.localPath?.trim();
          if (!path) throw new Error("This computer did not return a stored file path.");
        }
        patchAttachment(questionKey, item.id, {
          localPath: path,
          state: "ready",
          error: undefined,
        });
        // The stored path is enough from here; do not retain the picked/pasted bytes for Retry.
        attachmentSourcesRef.current.delete(item.id);
      } catch (error) {
        // Keep the failed row retryable and keep its start marker, so an effect rerun cannot
        // silently re-upload it before the user chooses Retry; the draft itself is never discarded.
        patchAttachment(questionKey, item.id, {
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [patchAttachment, platform],
  );

  // Uploads start from committed draft state, so two picks or pastes in one turn share one limit
  // decision and a completion only patches a row still owned by the current question.
  useEffect(() => {
    for (const question of questions) {
      const draft = drafts[question.key];
      for (const item of draft?.attachments ?? []) {
        if (item.state !== "uploading" || startedAttachmentIdsRef.current.has(item.id)) continue;
        startedAttachmentIdsRef.current.add(item.id);
        const source = attachmentSourcesRef.current.get(item.id);
        if (!source || source.questionKey !== question.key) {
          // A restored "uploading" row has no File in this dialog; keep it visible and removable.
          patchAttachment(question.key, item.id, {
            state: "failed",
            error: "Attach this file again.",
          });
          continue;
        }
        void uploadAttachment(question.key, item, source.file);
      }
    }
  }, [drafts, patchAttachment, questions, uploadAttachment]);

  const retryAttachment = useCallback(
    (questionKey: string, id: string) => {
      const source = attachmentSourcesRef.current.get(id);
      if (!source || source.questionKey !== questionKey) return;
      startedAttachmentIdsRef.current.delete(id);
      patchAttachment(questionKey, id, { state: "uploading", localPath: "", error: undefined });
    },
    [patchAttachment],
  );

  const addAnswerFiles = useCallback(
    (question: NormalizedElicitationQuestion, files: File[]) => {
      if (files.length === 0 || isPlanApprovalElicitationRequest(request)) return;
      reportFirstInteraction("answer");
      const existingCount = drafts[question.key]?.attachments?.length ?? 0;
      const room = Math.max(0, MAX_ELICITATION_ATTACHMENTS - existingCount);
      if (room <= 0) {
        toast(`You can attach up to ${MAX_ELICITATION_ATTACHMENTS} files to an answer.`, { variant: "warning", position: "bottom-center" });
        return;
      }
      if (files.length > room) toast(`Only ${room} more file${room === 1 ? "" : "s"} could be attached; the limit is ${MAX_ELICITATION_ATTACHMENTS}.`, { variant: "warning", position: "bottom-center" });
      const entries = files.slice(0, MAX_ELICITATION_ATTACHMENTS).map((file) => {
        const problem = fileAttachmentSizeProblem(file.name || "file", file.size);
        const entry: ElicitationAnswerAttachment = {
          id: `ans-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          filename: file.name || "pasted-file",
          localPath: "",
          state: problem ? "failed" : "uploading",
          ...(problem ? { error: problem } : {}),
        };
        if (!problem) {
          attachmentSourcesRef.current.set(entry.id, { questionKey: question.key, file });
        }
        return entry;
      });
      setDrafts((current) => {
        if (!activeQuestionKeysRef.current.has(question.key)) return current;
        const draft = current[question.key] ?? { selectedValues: [], customAnswer: "" };
        const existing = draft.attachments ?? [];
        const available = Math.max(0, MAX_ELICITATION_ATTACHMENTS - existing.length);
        if (available <= 0) return current;
        return {
          ...current,
          [question.key]: {
            ...draft,
            attachments: [...existing, ...entries.slice(0, available)],
          },
        };
      });
    },
    [drafts, reportFirstInteraction, request],
  );

  const submitWithDrafts = useCallback(
    (nextDrafts: DraftState) => {
      const blocker = elicitationAttachmentSubmitBlocker(nextDrafts);
      if (blocker === "uploading") {
        toast("Wait for the attached files to finish uploading, then send the answer.", { variant: "info", position: "bottom-center" });
        return;
      }
      if (blocker === "failed") {
        toast("Remove or retry the failed file before sending the answer.", { variant: "warning", position: "bottom-center" });
        return;
      }
      const content = buildElicitationResponseContent(questions, nextDrafts);
      onRespond(request.requestId, "accept", content);
    },
    [onRespond, questions, request.requestId],
  );

  const advanceFromQuestion = useCallback(
    (nextDrafts: DraftState) => {
      if (getElicitationQuestionAdvanceKind(questions, questionIndex) === "submit") {
        // The final subject is to be submitted directly; here with the latest draft entry, avoid React state
        // The last option is missed when not updated.
        submitWithDrafts(nextDrafts);
        return;
      }
      const nextIndex = questionIndex + 1;
      setQuestionIndex(nextIndex);
      const preferred = getPreferredActiveOptionIndex(questions[nextIndex], nextDrafts);
      // Plan mode After the subject, the default focus on the first, with the usual questions"Not pre-elected"The Strategy Difference.
      setActiveOptionIndex(isPlanApproval && preferred < 0 ? 0 : preferred);
    },
    [questionIndex, questions, submitWithDrafts, isPlanApproval],
  );

  const selectOption = useCallback(
    (question: NormalizedElicitationQuestion, optionValue: string) => {
      reportFirstInteraction("answer");
      const nextDrafts = updateElicitationDraftsForOption(drafts, question, optionValue);
      setDrafts(nextDrafts);
      if (!question.multiSelect) {
        advanceFromQuestion(nextDrafts);
      }
    },
    [advanceFromQuestion, drafts, reportFirstInteraction],
  );

  // There is no choice ( activeOptionIndex The initial -1), Eliminate"The focus is chosen"of UX and confused.
  // User through the direction key/Tab Continue to move the focus to the latter point of an option/Submitted, represents the intention to choose the option, at this time automatically replacing.
  // If the user has never navigated the key ( activeOptionIndex Still for -1), Submitting an empty answer means clearly hoping over the intention.
  const getDraftsWithAutoSelectedOption = useCallback((): DraftState => {
    if (!currentQuestion || currentQuestion.multiSelect) {
      return drafts;
    }
    if (activeOptionIndex < 0) {
      return drafts;
    }
    const draft = drafts[currentQuestion.key];
    const hasAnswer =
      (draft?.selectedValues.length ?? 0) > 0 ||
      (draft?.customAnswer.trim().length ?? 0) > 0 ||
      (draft?.attachments?.length ?? 0) > 0;
    if (hasAnswer) {
      return drafts;
    }
    const activeOption = currentQuestion.options[activeOptionIndex];
    if (!activeOption) {
      return drafts;
    }
    return updateElicitationDraftsForOption(drafts, currentQuestion, activeOption.value);
  }, [activeOptionIndex, currentQuestion, drafts]);

  const goBack = useCallback(() => {
    reportFirstInteraction("navigation");
    const nextIndex = Math.max(questionIndex - 1, 0);
    setQuestionIndex(nextIndex);
    const preferred = getPreferredActiveOptionIndex(questions[nextIndex], drafts);
    // Plan mode Back to the previous topic, default focus on the first.
    setActiveOptionIndex(isPlanApproval && preferred < 0 ? 0 : preferred);
  }, [drafts, questionIndex, questions, reportFirstInteraction, isPlanApproval]);

  const submit = useCallback(() => {
    reportFirstInteraction("answer");
    submitWithDrafts(drafts);
  }, [drafts, reportFirstInteraction, submitWithDrafts]);

  const dismiss = useCallback(() => {
    reportFirstInteraction("answer");
    if (onDismiss) onDismiss();
    else onRespond(request.requestId, "decline");
  }, [onDismiss, onRespond, reportFirstInteraction, request.requestId]);

  const goPreviousPage = useCallback(() => {
    if (questions.length === 0) {
      return;
    }
    goBack();
  }, [goBack, questions.length]);

  const goNextPage = useCallback(() => {
    if (questions.length === 0 || questionIndex >= questions.length - 1) {
      return;
    }
    reportFirstInteraction("navigation");
    const nextDrafts = getDraftsWithAutoSelectedOption();
    if (nextDrafts !== drafts) {
      setDrafts(nextDrafts);
    }
    advanceFromQuestion(nextDrafts);
  }, [
    advanceFromQuestion,
    drafts,
    getDraftsWithAutoSelectedOption,
    questionIndex,
    questions.length,
    reportFirstInteraction,
  ]);

  const continueOrSubmit = useCallback(() => {
    if (
      isPlanApproval &&
      currentQuestion &&
      getQuestionAnswers(currentQuestion, drafts).length === 0
    ) {
      const approveOption = currentQuestion.options.find(
        (option) => option.value === PLAN_APPROVAL_APPROVE_VALUE,
      );
      if (approveOption) {
        // ExitPlanMode Repeat the ordinary questioning component, but the empty answer refuses in the planned approval agreement.
        // The master submit the button without feedback must be expressly submitted approve, cannot be inherited AskUserQuestion to go over the word.
        selectOption(currentQuestion, approveOption.value);
        return;
      }
    }
    reportFirstInteraction("navigation");
    const nextDrafts = getDraftsWithAutoSelectedOption();
    if (nextDrafts !== drafts) {
      setDrafts(nextDrafts);
    }
    advanceFromQuestion(nextDrafts);
  }, [
    advanceFromQuestion,
    currentQuestion,
    drafts,
    getDraftsWithAutoSelectedOption,
    isPlanApproval,
    reportFirstInteraction,
    selectOption,
  ]);

  const moveSelection = useCallback(
    (direction: 1 | -1) => {
      const optionCount = getQuestionOptionCount(currentQuestion, offeredAnswersOnly);
      if (optionCount === 0) {
        return;
      }
      reportFirstInteraction("navigation");
      setActiveOptionIndex((index) => {
        if (index < 0) return direction > 0 ? 0 : optionCount - 1;
        return (index + direction + optionCount) % optionCount;
      });
    },
    [currentQuestion, offeredAnswersOnly, reportFirstInteraction],
  );

  const handleOptionKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!currentQuestion) {
        return;
      }
      switch (event.key) {
        case "ArrowUp":
        case "ArrowLeft":
          event.preventDefault();
          moveSelection(-1);
          return;
        case "ArrowDown":
        case "ArrowRight":
        case "Tab":
          event.preventDefault();
          moveSelection(event.shiftKey ? -1 : 1);
          return;
        case " ":
          event.preventDefault();
          if (activeOptionIndex < 0) return;
          if (activeOptionIndex < currentQuestion.options.length) {
            const option = currentQuestion.options[activeOptionIndex];
            if (option) {
              selectOption(currentQuestion, option.value);
            }
          } else {
            customInputRef.current?.focus();
          }
          return;
        case "Enter":
          event.preventDefault();
          if (activeOptionIndex < 0) return;
          // Multiple choices Space Selected/cancellation of the election, Enter Confirm the choice and advance/to submit.
          // The Single Theme Enter equal Space, Select the current option.
          if (currentQuestion?.multiSelect) {
            continueOrSubmit();
          } else if (activeOptionIndex < currentQuestion.options.length) {
            const option = currentQuestion.options[activeOptionIndex];
            if (option) {
              selectOption(currentQuestion, option.value);
            }
          } else {
            customInputRef.current?.focus();
          }
          return;
        case "Escape":
          event.preventDefault();
          if (!isPlanApproval && questionIndex > 0) {
            goBack();
            return;
          }
          dismiss();
          return;
        default:
          return;
      }
    },
    [
      activeOptionIndex,
      continueOrSubmit,
      currentQuestion,
      dismiss,
      goBack,
      isPlanApproval,
      moveSelection,
      questionIndex,
      selectOption,
    ],
  );

  const handleCustomInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      event.stopPropagation();
      const action = resolveElicitationCustomInputKeyAction({
        key: event.key,
        advanceKind: getElicitationQuestionAdvanceKind(questions, questionIndex),
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        compositionActive: customInputCompositionActiveRef.current,
        nativeEvent: event.nativeEvent,
        isPlanApproval,
        hasPreviousQuestion: questionIndex > 0,
      });
      if (action === "previousOption" || action === "nextOption") {
        event.preventDefault();
        moveSelection(action === "previousOption" ? -1 : 1);
        return;
      }
      if (action) {
        // Reason: The empty custom input box is also allowed to use Enter / Esc It is a clear theme navigation,
        // Not because there is no trigger onChange Keep it automatically ended deadline.
        reportFirstInteraction("navigation");
      }
      if (action === "advance") {
        event.preventDefault();
        if (getElicitationQuestionAdvanceKind(questions, questionIndex) === "next") {
          advanceFromQuestion(drafts);
        }
        return;
      }
      if (action === "submit") {
        event.preventDefault();
        submit();
        return;
      }
      if (action === "previous") {
        event.preventDefault();
        // AskUserQuestion It is a multi-tematic clarification; the middle topic is Esc We should first return to the topic
        // Avoid the entire blocking request to be cancelled when users want to change the answer to a topic.
        goBack();
        return;
      }
      if (action === "dismiss") {
        event.preventDefault();
        dismiss();
      }
    },
    [
      advanceFromQuestion,
      dismiss,
      drafts,
      goBack,
      isPlanApproval,
      moveSelection,
      questionIndex,
      questions,
      reportFirstInteraction,
      submit,
    ],
  );

  const renderOption = (
    question: NormalizedElicitationQuestion,
    option: NormalizedElicitationQuestion["options"][number],
    index: number,
  ) => {
    const isSelected = currentDraft?.selectedValues.includes(option.value) === true;
    const isActive = activeOptionIndex >= 0 && activeOptionIndex === index;
    const optionLabel =
      isPlanApproval && option.value === PLAN_APPROVAL_APPROVE_VALUE
        ? intl.formatMessage({ id: "chat.elicitation.planApproval.approve" })
        : isPlanApproval && option.value === PLAN_APPROVAL_FRESH_CONTEXT_VALUE
          ? intl.formatMessage({ id: "chat.elicitation.planApproval.freshContext" })
          : option.label;
    const optionDescription =
      isPlanApproval && option.value === PLAN_APPROVAL_APPROVE_VALUE
        ? intl.formatMessage({
            id: "chat.elicitation.planApproval.approveDescription",
          })
        : option.description;
    return (
      <button
        key={option.value}
        ref={(node) => {
          optionRefs.current[index] = node;
        }}
        type="button"
        role={question.multiSelect ? "checkbox" : "option"}
        aria-selected={question.multiSelect ? undefined : isSelected}
        aria-checked={question.multiSelect ? isSelected : undefined}
        tabIndex={isActive || (activeOptionIndex < 0 && index === 0) ? 0 : -1}
        onClick={() => selectOption(question, option.value)}
        onFocus={() => setActiveOptionIndex(index)}
        onKeyDown={handleOptionKeyDown}
        className={cn(
          "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left outline-none transition-colors focus-visible:bg-hover",
          isSelected ? "bg-selected" : isActive ? "bg-hover" : "hover:bg-hover",
        )}
      >
        {question.multiSelect ? (
          <span
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded-sm border",
              isSelected
                ? "border-brand bg-brand text-foreground-inverse"
                : "border-border text-transparent",
            )}
          >
            <CheckIcon className="size-3" />
          </span>
        ) : (
          <span
            className={cn(
              "w-5 shrink-0 self-center text-ui-base font-medium",
              isSelected ? "text-foreground" : "text-foreground-subtlest",
            )}
          >
            {index + 1}.
          </span>
        )}
        {/* Interface signals can be increased dynamically, fixed 20px The high line will allow the big letter to be attached to the side or cut.*/}
        <span className="min-w-0 flex-1 text-ui-base leading-normal">
          <span className="text-ui-base font-medium leading-normal text-foreground">
            {optionLabel}
          </span>
          {optionDescription ? (
            <span className="ml-2 text-ui-base leading-normal text-foreground-subtle">
              {optionDescription}
            </span>
          ) : null}
        </span>
      </button>
    );
  };

  const renderCustomInput = (question: NormalizedElicitationQuestion, index: number) => {
    const isSelected = (currentDraft?.customAnswer.trim().length ?? 0) > 0;
    const isActive = activeOptionIndex >= 0 && activeOptionIndex === index;
    // Reason: Planning approval has hidden the input serial number; all single-selected input lines follow the option number.
    return (
      <div
        key="custom-input"
        role={question.multiSelect ? "checkbox" : undefined}
        aria-checked={question.multiSelect ? isSelected : undefined}
        onClick={(event) => {
          if (event.target !== customInputRef.current) {
            customInputRef.current?.focus();
          }
        }}
        className={cn(
          "flex w-full cursor-text items-center gap-3 rounded-xl px-3 py-2 transition-colors",
          isSelected ? "bg-selected" : isActive ? "bg-hover" : "hover:bg-hover",
        )}
      >
        {question.multiSelect ? (
          <span
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded-sm border",
              isSelected
                ? "border-brand bg-brand text-foreground-inverse"
                : "border-border text-transparent",
            )}
          >
            <CheckIcon className="size-3" />
          </span>
        ) : (
          <span
            className={cn(
              // and textarea First use the same high line and give out 1px Frame, to avoid the top or the whole housing causing a mistake.
              "mt-px w-5 shrink-0 self-start text-ui-base font-medium leading-normal md:leading-relaxed",
              isSelected ? "text-foreground" : "text-foreground-subtlest",
            )}
          >
            {index + 1}.
          </span>
        )}
        {/* The reason: the input box has no upper boundary to support the questioning card; consistent with the permission feedback, rolling inside five lines after. */}
        <Textarea
          ref={customInputRef}
          rows={1}
          wrap="soft"
          value={currentDraft?.customAnswer ?? ""}
          placeholder={intl.formatMessage({
            id: "chat.elicitation.customAnswer.placeholder",
          })}
          onFocus={() => setActiveOptionIndex(index)}
          onChange={(event) => updateCustomAnswer(question, event.target.value)}
          onCompositionStart={() => {
            customInputCompositionActiveRef.current = true;
          }}
          onCompositionEnd={() => {
            customInputCompositionActiveRef.current = false;
          }}
          onKeyDown={handleCustomInputKeyDown}
          onPaste={(event) => {
            if (!supportsAnswerAttachments) return;
            const pasted = Array.from(event.clipboardData?.files ?? []);
            if (pasted.length === 0) return;
            event.preventDefault();
            addAnswerFiles(question, pasted);
          }}
          className="h-auto !min-h-5 max-h-[5lh] min-w-0 max-w-full overflow-y-auto rounded-none border-transparent bg-transparent !px-0 !py-0 text-ui-base font-medium leading-normal shadow-none hover:border-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0"
        />
      </div>
    );
  };

  const canGoPreviousPage = questions.length > 0 && questionIndex > 0;
  const canGoNextPage = questions.length > 0 && questionIndex < questions.length - 1;

  // activeOptionIndex=-1 When the card is focused, the keyboard event reaches the card onKeyDown.
  // Tab/↓/↑ Focus on options, Enter Go directly to the next topic (or submit).
  const handleCardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (activeOptionIndex >= 0) return; // The button is focused by the button onKeyDown Processed
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          moveSelection(1);
          return;
        case "ArrowUp":
          event.preventDefault();
          moveSelection(-1);
          return;
        case "Tab":
          event.preventDefault();
          moveSelection(event.shiftKey ? -1 : 1);
          return;
        case "Enter":
          event.preventDefault();
          continueOrSubmit();
          return;
        case "Escape":
          // The initial activeOptionIndex=-1 The card receives the focus Escape must
          // Processed by card layer, with the button onKeyDown Stay consistent: not plan mode The subject is back,
          // otherwise dismiss.
          event.preventDefault();
          if (!isPlanApproval && questionIndex > 0) {
            goBack();
          } else {
            dismiss();
          }
          return;
        default:
          return;
      }
    },
    [
      activeOptionIndex,
      moveSelection,
      continueOrSubmit,
      isPlanApproval,
      questionIndex,
      goBack,
      dismiss,
    ],
  );

  const primaryActionMessageId =
    questions.length === 0 || questionIndex >= questions.length - 1
      ? "chat.elicitation.submit"
      : "chat.elicitation.continue";
  const titleHeader = isPlanApproval
    ? intl.formatMessage({ id: "chat.permission.title" })
    : currentQuestion?.header;
  const titleQuestion = isPlanApproval
    ? intl.formatMessage({ id: "chat.permission.switchMode.placeholder" })
    : (currentQuestion?.question ?? intl.formatMessage({ id: "chat.elicitation.title" }));
  const shouldOfferQuestionCollapse = titleQuestion.length > 80 || titleQuestion.includes("\n");
  const questionCollapseLabel = intl.formatMessage({
    id: isQuestionExpanded
      ? "chat.elicitation.collapseQuestion"
      : "chat.elicitation.expandQuestion",
  });
  const dialogCollapseLabel = intl.formatMessage({
    id: isDialogExpanded ? "chat.elicitation.collapseDialog" : "chat.elicitation.expandDialog",
  });
  const stopCountdownLabel = intl.formatMessage({ id: "taskList.stopCountdown" });
  const countdownButton =
    countdownSeconds !== null ? (
      <Button
        type="button"
        size="xs"
        variant="secondary"
        data-elicitation-countdown-seconds={countdownSeconds}
        aria-label={stopCountdownLabel}
        title={stopCountdownLabel}
        onClick={() => reportFirstInteraction("countdown")}
        className="min-w-10 px-1.5 tabular-nums text-foreground-subtle"
      >
        {intl.formatMessage(
          { id: "chat.elicitation.countdownSeconds" },
          { seconds: String(countdownSeconds) },
        )}
      </Button>
    ) : null;

  return (
    <div className="w-full shrink-0">
      {/* The remote control gateway is short, long problems and multiple options will put the button top out of the window; the card limit is high and allow the content zone to roll inside.*/}
      <div
        ref={cardRef}
        tabIndex={activeOptionIndex < 0 ? 0 : -1}
        data-elicitation-dialog-card="true"
        data-focus-area={isPlanApproval ? "approval" : undefined}
        data-approval-keys={keysState}
        className={cn(
          "relative z-1 flex w-full max-h-[min(72dvh,42rem)] flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-xs outline-none transition-opacity duration-150",
          !keysArmed && "opacity-80",
        )}
        onMouseEnter={() => reportFirstInteraction("panelHover")}
        onKeyDown={handleCardKeyDown}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
          <div
            data-elicitation-dialog-body="true"
            className={cn(
              "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pr-1",
              !isDialogExpanded ? "max-md:hidden" : undefined,
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 text-ui-base font-medium leading-5">
                <BlockedKindStatusBadge
                  blockedKind={request.blockedKind}
                  fallback={isPlanApproval ? "approval" : "question"}
                  planApproval={isPlanApproval}
                  className="mr-2 align-middle"
                />
                <InteractionRequestOriginBadge origin={request.origin} className="mr-2" />
                {titleHeader ? (
                  <Badge
                    variant="outline"
                    className="mr-2 max-w-40 align-baseline text-ui-base truncate"
                  >
                    {titleHeader}
                  </Badge>
                ) : null}
                {/* The problem cannot be placed only in the title line that will be cut; the mobile end is not hover, must be in tag It can be read directly.*/}
                <span
                  title={titleQuestion}
                  className={cn(
                    "whitespace-pre-wrap break-words leading-6 text-foreground",
                    shouldOfferQuestionCollapse && !isQuestionExpanded
                      ? "max-md:line-clamp-4"
                      : undefined,
                  )}
                >
                  {titleQuestion}
                </span>
                {shouldOfferQuestionCollapse ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={isQuestionExpanded}
                    aria-label={questionCollapseLabel}
                    title={questionCollapseLabel}
                    onClick={() => setIsQuestionExpanded((expanded) => !expanded)}
                    className="mt-2 hidden max-md:inline-flex"
                  >
                    {isQuestionExpanded ? (
                      <ChevronUp className="size-3" />
                    ) : (
                      <ChevronDown className="size-3" />
                    )}
                    <span>{questionCollapseLabel}</span>
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-1 text-ui-base font-medium leading-tight text-foreground-subtlest">
                {countdownButton}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-expanded={isDialogExpanded}
                  aria-label={dialogCollapseLabel}
                  title={dialogCollapseLabel}
                  onClick={() => setIsDialogExpanded((expanded) => !expanded)}
                  className="hidden max-md:inline-flex"
                >
                  {isDialogExpanded ? (
                    <ChevronDown className="size-3" />
                  ) : (
                    <ChevronUp className="size-3" />
                  )}
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canGoPreviousPage}
                  title={intl.formatMessage({
                    id: "chat.elicitation.previousQuestion",
                  })}
                  aria-label={intl.formatMessage({
                    id: "chat.elicitation.previousQuestion",
                  })}
                  onClick={goPreviousPage}
                >
                  <ChevronLeft className="size-3" />
                </Button>
                <span className="min-w-10 text-center">
                  {`${Math.min(questionIndex + 1, Math.max(questions.length, 1))} / ${Math.max(questions.length, 1)}`}
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canGoNextPage}
                  title={intl.formatMessage({
                    id: "chat.elicitation.nextQuestion",
                  })}
                  aria-label={intl.formatMessage({
                    id: "chat.elicitation.nextQuestion",
                  })}
                  onClick={goNextPage}
                >
                  <ChevronRight className="size-3" />
                </Button>
              </div>
            </div>

            {currentQuestion ? (
              <div className="space-y-3">
                {a2uiSurface && surfaceResponder ? (
                  <A2uiActionResponderContext.Provider value={surfaceResponder}>
                    <A2uiSurfaceBlock
                      source={a2uiSurface}
                      sourceLabel="this question"
                      stateKey={`elicitation:${request.requestId}`}
                      scope={null}
                    />
                  </A2uiActionResponderContext.Provider>
                ) : null}
                <div
                  role={currentQuestion.multiSelect ? "group" : "listbox"}
                  aria-label={titleQuestion}
                  className="space-y-1"
                >
                  {currentQuestion.options.map((option, index) =>
                    renderOption(currentQuestion, option, index),
                  )}
                  {!offeredAnswersOnly || currentQuestion.options.length === 0
                    ? renderCustomInput(currentQuestion, currentQuestion.options.length) : null}
                  {supportsAnswerAttachments ? (
                    <div className="flex flex-col gap-1 pl-11" data-testid="elicitation-attachments">
                      <input
                        ref={attachInputRef}
                        type="file"
                        multiple
                        hidden
                        data-testid="elicitation-attach-input"
                        onChange={(event) => {
                          const picked = Array.from(event.currentTarget.files ?? []);
                          event.currentTarget.value = "";
                          addAnswerFiles(currentQuestion, picked);
                        }}
                      />
                      <button
                        type="button"
                        data-testid="elicitation-attach-files"
                        className="self-start rounded-md px-2 py-0.5 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground"
                        onClick={() => attachInputRef.current?.click()}
                      >
                        Attach files
                      </button>
                      {(currentDraft?.attachments ?? []).map((item) => (
                        <div key={item.id} className="flex items-center gap-2 text-ui-sm" data-testid="elicitation-attachment" data-state={item.state}>
                          <span className="min-w-0 flex-1 truncate">{item.filename}</span>
                          <span className={item.state === "failed" ? "text-destructive" : "text-foreground-subtle"} data-testid="elicitation-attachment-state" title={item.error}>
                            {item.state === "uploading" ? "Uploading\u2026" : item.state === "failed" ? (item.error ?? "Failed") : "Ready"}
                          </span>
                          {item.state === "failed" && attachmentSourcesRef.current.has(item.id) ? (
                            <button type="button" className="text-foreground-subtle hover:text-foreground" onClick={() => retryAttachment(currentQuestion.key, item.id)} data-testid="elicitation-attachment-retry">
                              Retry
                            </button>
                          ) : null}
                          <button type="button" className="text-foreground-subtle hover:text-foreground" onClick={() => removeAttachment(currentQuestion.key, item.id)} data-testid="elicitation-attachment-remove">
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
                {optionPreview ? (
                  <figure
                    data-testid="elicitation-option-preview"
                    aria-label={intl.formatMessage({ id: "chat.elicitation.optionPreview" })}
                    className="max-h-60 overflow-auto rounded-lg border border-border bg-card p-3"
                  >
                    <pre className="whitespace-pre-wrap break-words font-mono text-ui-sm leading-snug text-foreground">
                      {optionPreview}
                    </pre>
                  </figure>
                ) : null}
              </div>
            ) : (
              <p className="px-1 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "chat.elicitation.noQuestions" })}
              </p>
            )}
          </div>

          {!isDialogExpanded ? (
            <div className="hidden min-w-0 items-center justify-between gap-2 max-md:flex">
              <button
                type="button"
                onClick={() => setIsDialogExpanded(true)}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-0.5 text-left text-ui-base font-medium text-foreground hover:bg-hover"
              >
                {titleHeader ? (
                  <Badge
                    variant="outline"
                    className="max-w-32 shrink-0 align-baseline text-ui-base truncate"
                  >
                    {titleHeader}
                  </Badge>
                ) : null}
                <span className="min-w-0 flex-1 truncate">{titleQuestion}</span>
              </button>
              {countdownButton}
              <span className="shrink-0 text-ui-base font-medium text-foreground-subtlest">
                {`${Math.min(questionIndex + 1, Math.max(questions.length, 1))} / ${Math.max(questions.length, 1)}`}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-expanded={isDialogExpanded}
                aria-label={dialogCollapseLabel}
                title={dialogCollapseLabel}
                onClick={() => setIsDialogExpanded(true)}
              >
                <ChevronUp className="size-3" />
              </Button>
            </div>
          ) : null}

          <div
            data-elicitation-dialog-footer="true"
            className={cn(
              "flex shrink-0 items-center justify-between gap-2 px-1 max-sm:flex-wrap",
              !isDialogExpanded ? "max-md:hidden" : undefined,
            )}
          >
            <p className="flex min-w-0 flex-1 items-center gap-2 text-ui-base text-foreground-subtle max-sm:basis-full">
              <Info className="size-4 shrink-0 text-foreground" />
              <span className="min-w-0" role="status" aria-live="polite" data-testid="approval-keys-paused-hint">
                {intl.formatMessage({
                  id: keysArmed ? "chat.elicitation.keyboardHint" : "chat.permission.keyboardPaused",
                })}
              </span>
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" size="lg" variant="outline" onClick={dismiss}>
                {intl.formatMessage({ id: "chat.elicitation.dismiss" })}
              </Button>
              <Button
                type="button"
                size="lg"
                onClick={questions.length === 0 ? submit : continueOrSubmit}
                className="bg-brand text-foreground-inverse hover:bg-brand/80"
              >
                {intl.formatMessage({ id: primaryActionMessageId })}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

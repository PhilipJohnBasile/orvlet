/* eslint-disable max-lines */
import { CommandDryRunPanel } from "@/CommandDryRunPanel.js";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  WORKFLOW_REFINE_PERMISSION_OPTION_ID,
  type OrvletApprovalScopePreviewResult,
  appControlToolGroup,
  isAppControlToolName,
  type OrvletPermissionOption,
  type OrvletPermissionRequest,
  type OrvletProvider,
} from "@orvlet/shared";
import { ApprovalScopeEditor } from "@/ApprovalScopeEditor.js";
import { ArtifactReviewOpenButton } from "@/review/ArtifactReviewOpenButton.js";
import { canOfferScopeEditor, defaultScopePattern, findProjectRuleOption } from "@/lib/approvalScope.js";
import { MAX_PERMISSION_FEEDBACK_CHARS } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { cn } from "@/components/lib/utils.js";
import { Textarea } from "@/components/ui/textarea.js";
import { isImeComposingKeyEvent } from "@/lib/imeComposition.js";
import { addOpenTaskForApprovalListener } from "@/lib/waitingApprovals.js";
import { addPermissionShortcutListener } from "@/lib/permissionShortcuts.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import {
  classifyPermissionReason,
  describePermissionRequest,
  formatPermissionTitle,
  withPermissionActor,
  type PermissionMessage,
  type PermissionPresentation,
} from "@/lib/permissionPresentation.js";
import { isToolDefinitionChangeReason } from "@/lib/permissionPresentationText.js";
import {
  getPermissionOptionDisplayKind,
  resolvePermissionDecisionNote,
  getPermissionRequestPreview,
  isWorkflowActorsFullAccessOption,
  partitionPermissionOptions,
  resolveWorkflowRunOption,
  permissionOptionRequiresConfirmation,
  resolvePermissionDigitShortcut,
  resolvePermissionShortcutOption,
  isPlainPermissionDigitEvent,
  shouldPreferPermissionOptionName,
  type PermissionRequestScope,
} from "@/lib/permissionRequest.js";
import type { TaskChatToolCall } from "@/lib/taskChatMessageTypes.js";
import {
  readRawToolCallFileSummaries,
  type ToolCallBlockRenderContext,
} from "@/ToolCallBlocks/shared.js";
import { isPlainRecord, readRawToolCallInput } from "@/ToolCallBlocks/fileSummaryTypes.js";
import { EditToolCallBlock } from "@/ToolCallBlocks/renderers/edit.js";
import { ExecuteToolCallBlock } from "@/ToolCallBlocks/renderers/execute.js";
import { FallbackToolCallBlock } from "@/ToolCallBlocks/renderers/fallback.js";
import { SearchToolCallBlock } from "@/ToolCallBlocks/renderers/search.js";
import { SkillToolCallBlock } from "@/ToolCallBlocks/renderers/skill.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import { InteractionRequestOriginBadge } from "@/InteractionRequestOriginBadge.js";
import { BlockedKindStatusBadge } from "@/BlockedKindStatusBadge.js";
import { inferPermissionBlockedKind } from "@/lib/blockedKindStatus.js";
import { PermissionEditFileDiff } from "@/PermissionEditFileDiff.js";
import { WorkflowPermissionBlock } from "@/WorkflowPermissionBlock.js";
import { SaveWorkflowPermissionBlock } from "@/SaveWorkflowPermissionBlock.js";
import { isSaveWorkflowToolCall } from "@/lib/workflowToolNames.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { useOrvletIntl } from "./i18n/IntlProvider.js";
import { PermissionRoutineSteps } from "./PermissionRoutineSteps.js";
import { Info, LoaderIcon } from "lucide-react";
import type { ApprovalReviewerState } from "@orvlet/shared/approval-reviewer";
import { ApprovalReviewerVerdict } from "@/ApprovalReviewerVerdict.js";
import { ComposerOneTimeTips } from "@/v4/composer/ComposerOneTimeTips.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useApprovalUserVerification } from "@/hooks/useApprovalUserVerification.js";
import { GoogleEditApprovalCard, readGoogleEditApproval } from "@/google-workspace/GoogleEditApprovalCard.js";

type PermissionBlockKind =
  | "edit"
  | "execute"
  | "mcp"
  | "search"
  | "skill"
  | "workflow"
  | "saveWorkflow"
  | "fallback";

interface PermissionBlockInteraction {
  canToggle: boolean;
  forceOpen: boolean;
}

interface PermissionRuleScope {
  display: string;
  truncated: boolean;
}

const PERMISSION_RULE_SCOPE_MAX_DISPLAY_CHARS = 160;

function formatPermissionRuleScope(content: string): PermissionRuleScope {
  const lineBreakIndex = content.search(/\r?\n/);
  const firstLine = lineBreakIndex === -1 ? content : content.slice(0, lineBreakIndex);
  const truncated =
    lineBreakIndex !== -1 || firstLine.length > PERMISSION_RULE_SCOPE_MAX_DISPLAY_CHARS;

  const suffix = " …";
  const visible = firstLine
    .slice(0, PERMISSION_RULE_SCOPE_MAX_DISPLAY_CHARS - suffix.length)
    .trimEnd();
  return { display: `${visible}${suffix}`, truncated };
}

function readPermissionRuleScopes(option: OrvletPermissionOption): PermissionRuleScope[] {
  const scopes: PermissionRuleScope[] = [];
  for (const update of option.response?.permissionUpdates ?? []) {
    if (update.type !== "addRules" || update.behavior !== "allow") continue;
    for (const rule of update.rules) {
      if (rule.toolName.toLowerCase() !== "bash") continue;
      const content = rule.ruleContent?.trim();
      if (!content?.endsWith(":*")) continue;
      scopes.push(formatPermissionRuleScope(content.slice(0, -2)));
    }
  }
  return scopes.slice(0, 5);
}

/**
 * workflow Refine (Rejection and amendment of opinion).
 * The option is not rendered as a button, but as a response target in the feedback line: the user writes the modifications in the other confirmation window in the same number line in the input line,
 * Reply to carrying freeText, CLI broker According to this deny Upgrade to Belt workflow_refine_feedback user feedback.
 */
function isWorkflowRefineOption(option: OrvletPermissionOption): boolean {
  return option.optionId === WORKFLOW_REFINE_PERMISSION_OPTION_ID;
}

function InlinePermissionPrefixScopes({ scopes }: { scopes: readonly PermissionRuleScope[] }) {
  if (scopes.length === 0) return null;
  return (
    <span
      className="flex min-w-0 flex-1 basis-48 flex-col gap-1"
      data-permission-rule-scopes="true"
      data-permission-rule-prefixes="true"
    >
      {scopes.map((scope, index) => (
        <code
          key={`${scope.display}:${index}`}
          className="min-w-0 whitespace-pre-wrap break-all font-mono text-ui-base leading-5 text-foreground-subtle"
          data-permission-rule-scope="prefix"
          data-permission-rule-scope-truncated={scope.truncated ? "true" : undefined}
        >
          {scope.display}
        </code>
      ))}
    </span>
  );
}

function getOptionLabelMessageId(kind: string): string | null {
  switch (getPermissionOptionDisplayKind(kind)) {
    case "allowOnce":
      return "chat.permission.approve";
    case "allowAlways":
      return "chat.permission.approveAlways";
    case "rejectOnce":
      return "chat.permission.deny";
    case "rejectAlways":
      return "chat.permission.denyAlways";
    default:
      return null;
  }
}

const PROVIDER_PERMISSION_OPTION_NAME_LABELS: Partial<
  Record<OrvletProvider, Record<string, string>>
> = {
  orvlet: {
    // The Orvlet agent sends its project-level "always allow" option as English text. Map this known provider-native
    // option to its i18n key so it is not treated as a custom option and shown verbatim.
    "always allow in this project": "chat.permission.allowForProject",
  },
};

interface PermissionOptionNameMessageIds {
  label: string;
  /** by name The fate can be covered kind Description: Session-level options cannot follow a project-level document with the same request no longer asked. */
  description?: string;
}

const GLOBAL_PERMISSION_OPTION_NAME_LABELS: Record<string, PermissionOptionNameMessageIds> = {
  "full access": {
    label: "chat.permission.fullAccess",
    description: "chat.permission.fullAccess.description",
  },
  "always allow in this project": { label: "chat.permission.allowForProject" },
  // workflow Run the Confirmation window session without confirmation:
  // CLI Side of name The matching key, wire kind is allowAlways (ordered / Style with always allow).
  "always allow in this session": {
    label: "chat.permission.workflow.allowForSession",
    description: "chat.permission.workflow.allowForSession.description",
  },
};

function getProviderOptionNameMessageIds(
  provider: OrvletProvider | undefined,
  name: string,
): PermissionOptionNameMessageIds | null {
  const normalizedName = name.trim().replace(/\s+/g, " ").toLowerCase();
  const global = GLOBAL_PERMISSION_OPTION_NAME_LABELS[normalizedName];
  if (global) {
    return global;
  }
  const providerLabel = provider
    ? PROVIDER_PERMISSION_OPTION_NAME_LABELS[provider]?.[normalizedName]
    : undefined;
  return providerLabel ? { label: providerLabel } : null;
}

function getOptionDescriptionMessageId(kind: string, scope: PermissionRequestScope): string | null {
  switch (getPermissionOptionDisplayKind(kind)) {
    case "allowOnce":
      return "chat.permission.allowOnce.description";
    case "allowAlways":
      return `chat.permission.allowAlways.description.${scope}`;
    case "rejectOnce":
      return "chat.permission.denyOnce.description";
    case "rejectAlways":
      return `chat.permission.denyAlways.description.${scope}`;
    default:
      return null;
  }
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readUserFacingPermissionReason(value: unknown): string | null {
  const reason = readNonEmptyString(value);
  // Permission policy reasons ("High risk tools require explicit approval") are diagnostics; the
  // panel shows the plain-English title and risk line from permissionPresentation instead.
  if (!reason) return null;
  const classified = classifyPermissionReason(reason);
  return classified.kind === "text" ? classified.text : null;
}

function getPermissionPolicyNote(request: OrvletPermissionRequest): PermissionMessage | null {
  const rawReason = isPlainRecord(request.raw) ? request.raw.reason : undefined;
  for (const candidate of [request.description, rawReason]) {
    const classified = classifyPermissionReason(readNonEmptyString(candidate));
    if (classified.kind === "message") return classified.message;
  }
  return null;
}

function readPermissionPolicyReason(request: OrvletPermissionRequest): string | null {
  const rawReason = isPlainRecord(request.raw) ? readNonEmptyString(request.raw.reason) : null;
  return rawReason ?? readNonEmptyString(request.description);
}

function readPermissionToolName(request: OrvletPermissionRequest): string | null {
  const raw = isPlainRecord(request.raw) ? request.raw : null;
  return (
    readNonEmptyString(raw?.toolName) ??
    readNonEmptyString(raw?.tool_name) ??
    readNonEmptyString(request.kind) ??
    readNonEmptyString(request.title)
  );
}

function readPermissionToolInput(request: OrvletPermissionRequest): unknown {
  return readRawToolCallInput(request.raw) ?? request.raw;
}

function PermissionSubjectDetails({ presentation }: { presentation: PermissionPresentation }) {
  const { intl } = useOrvletIntl();
  const [codeOpen, setCodeOpen] = useState(false);
  const { targets, stepDescription, code } = presentation;
  if (targets.length === 0 && !stepDescription && !code) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="permission-subject">
      {stepDescription ? (
        <p className="text-ui-base leading-5 text-foreground">
          <span className="text-foreground-subtle">
            {intl.formatMessage({ id: "permission.step" })}:{" "}
          </span>
          {stepDescription}
        </p>
      ) : null}
      {targets.map((target, index) => (
        <div
          key={`${target.kind}:${index}`}
          className="flex min-w-0 flex-wrap items-baseline gap-x-2"
          data-permission-target={target.kind}
        >
          <span className="text-ui-base text-foreground-subtle">
            {intl.formatMessage(target.label, target.label.values)}
          </span>
          <code className="min-w-0 whitespace-pre-wrap break-all font-mono text-ui-base leading-5 text-foreground">
            {target.value}
          </code>
        </div>
      ))}
      {code ? (
        <div>
          <button
            type="button"
            className="text-ui-base text-foreground-subtle underline-offset-2 hover:underline"
            aria-expanded={codeOpen}
            onClick={() => setCodeOpen((open) => !open)}
          >
            {intl.formatMessage({
              id: codeOpen
                ? (presentation.codeToggle?.hide ?? "permission.hideCode")
                : (presentation.codeToggle?.show ?? "permission.showCode"),
            })}
          </button>
          {codeOpen ? (
            <pre className="mt-1 max-h-60 overflow-auto rounded-lg bg-muted p-2 font-mono text-ui-base leading-5 text-foreground">
              {code}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function getPermissionDisplayReason(request: OrvletPermissionRequest): string | null {
  const rawInput = readRawToolCallInput(request.raw);
  const inputReason = isPlainRecord(rawInput)
    ? (readUserFacingPermissionReason(rawInput.description) ??
      readUserFacingPermissionReason(rawInput.reason) ??
      readUserFacingPermissionReason(rawInput.summary))
    : null;
  const rawReason = isPlainRecord(request.raw)
    ? readUserFacingPermissionReason(request.raw.reason)
    : null;
  // A changed always-allowed MCP tool says what changed; nothing in the tool input may hide it
  // (specs/tool-approvals.md, "When an always-allowed MCP tool changes").
  const changeNote = [rawReason, readUserFacingPermissionReason(request.description)].find(
    (candidate) => candidate !== null && isToolDefinitionChangeReason(candidate),
  );
  if (changeNote) return changeNote;

  return inputReason ?? readUserFacingPermissionReason(request.description) ?? rawReason;
}

function getMcpPermissionToolName(toolCall: TaskChatToolCall): string | null {
  const rawToolName = isPlainRecord(toolCall.raw)
    ? (readNonEmptyString(toolCall.raw.toolName) ?? readNonEmptyString(toolCall.raw.tool_name))
    : null;
  const toolName =
    readNonEmptyString(toolCall.toolName) ??
    rawToolName ??
    readNonEmptyString(toolCall.kind) ??
    readNonEmptyString(toolCall.title);

  return toolName?.startsWith("mcp__") ? toolName : null;
}

function resolvePermissionBlockKind(
  preview: ReturnType<typeof getPermissionRequestPreview>,
  toolCall: TaskChatToolCall,
  rawFileSummaries: ToolCallBlockRenderContext["rawFileSummaries"],
): PermissionBlockKind {
  // SaveWorkflow matches by tool name first: saving a workflow contains path and script inputs that could otherwise
  // be misidentified as an edit block or execution approval block.
  if (isSaveWorkflowToolCall(toolCall)) {
    return "saveWorkflow";
  }

  if (rawFileSummaries.length > 0 || preview.fileChanges.length > 0) {
    return "edit";
  }

  const identity = resolveToolCallIdentity(toolCall);

  if (getMcpPermissionToolName(toolCall)) {
    // MCP Authority request is not a common unknown tool; before going fallback sets raw JSON Divide and display the tool name twice.
    // Show separately here MCP Name and agreement reason, Avoid users from reading the debug during approval payload.
    return "mcp";
  }

  // Think alone before the shooting window kind/title/rawInput.skill, The rules of distinction flow will be moving.
  // It is fixed here tool identity, let Skill The authorization request goes the same set of words before confirmation.
  if (identity.family === "skill") {
    return "skill";
  }

  if (identity.family === "workflow") {
    // Workflow confirms that the subject of the window is Causal Map + Fold the script, the same as the chat area tool identity the distribution;
    // must be earlier than search/execute Deciding, otherwise, the command section in the script will make it wrong as a ordinary command confirmation.
    return "workflow";
  }

  if (identity.family === "search") {
    // WebFetch/WebSearch The authorization request was previously received fallback, I will put the whole pack toolCall JSON Shot out.
    // Go like the chat area search renderer, Showing User Interest URL/query The summary.
    return "search";
  }

  if (preview.command) {
    return "execute";
  }

  return "fallback";
}

function getPermissionBlockInteraction(blockKind: PermissionBlockKind): PermissionBlockInteraction {
  switch (blockKind) {
    case "edit":
      // The diff is the thing being approved: it is shown expanded, not behind a toggle.
      return {
        canToggle: false,
        forceOpen: true,
      };
    case "mcp":
    case "skill":
    case "search":
    case "execute":
    case "workflow":
    case "saveWorkflow":
    case "fallback":
      // Here is the permission window intermediate display, not offered to collect/Start interactions to prevent users from hiding key content.
      // workflow / saveWorkflow Only for the poor are listed here: they are rendered directly by their own dedicated blocks, not going to the general blocks,
      // The scripts are overlaped spec a deliberate exception for records (the graph, name, and destination remain non-collapsible).
      return {
        canToggle: false,
        forceOpen: true,
      };
  }
}

function buildPermissionToolCall(
  request: OrvletPermissionRequest,
  preview: ReturnType<typeof getPermissionRequestPreview>,
): TaskChatToolCall {
  const rawInput = readRawToolCallInput(request.raw);

  return {
    toolId: `permission:${request.requestId}`,
    kind: request.kind,
    title: request.title ?? request.description ?? preview.title,
    input: rawInput ?? preview.command ?? request.raw,
    status: "completed",
    raw: request.raw,
  };
}

function buildPermissionBlockContext(
  toolCall: TaskChatToolCall,
  rawFileSummaries: ToolCallBlockRenderContext["rawFileSummaries"],
  workspacePath: string,
  blockKind: PermissionBlockKind,
  kindLabelOverride: ReactNode,
  theme: ToolCallBlockRenderContext["theme"],
  codePreviewSettings: ToolCallBlockRenderContext["codePreviewSettings"],
): ToolCallBlockRenderContext {
  const { canToggle, forceOpen } = getPermissionBlockInteraction(blockKind);

  return {
    toolCallNode: {
      toolCall,
      childToolCalls: [],
    } as ToolCallBlockRenderContext["toolCallNode"],
    workspacePath,
    isApprovalPreview: true,
    // store Excerpt: showing the components no longer self-determined store, The theme/Code Preview settings are injected by the dialog box host.
    theme,
    codePreviewSettings,
    displayModel: {
      inlinePreview: { type: "none" },
      planResult: null,
      viewerSource: null,
      viewerLabelId: "codeViewer.viewCode",
      showSummaryFileLink: false,
      showInput: false,
      showOutput: false,
      showKind: false,
    },
    viewerSource: null,
    rawFileSummaries,
    // The permission dialog awaits user confirmation before the tool runs; do not show the tool as isRunning.
    // Previously, Bash authorization showed "running" with a spinner, obscuring the fact that it was waiting for approval.
    isRunning: false,
    statusLabel: "",
    childToolList: null,
    showIcon: true,
    kindLabelOverride,
    canToggle,
    forceOpen,
    onOpenCodeViewer: undefined,
    onOpenBrowserUrl: undefined,
  };
}

const COMPOSER_INPUT_SELECTOR = '[data-testid="v4-composer-input"]';

export function PermissionDialog({
  request,
  onRespond,
  workspacePath,
  workspaceIdentity,
  provider,
  responding = false,
  responseError,
  reviewer,
  onPauseReviewer,
  actorName,
  scopeEditor,
}: {
  /**
   * Editable approval scope (specs/tool-approvals.md): the task's recent calls of this tool and the
   * host's preview of a typed rule. Absent where rules cannot be edited.
   */
  scopeEditor?: {
    recentInputs: readonly unknown[];
    preview: (ruleContent: string) => Promise<OrvletApprovalScopePreviewResult>;
  };
  request: OrvletPermissionRequest;
  /** The external agent that asks (specs/external-agents.md); the title names it instead of Orvlet. */
  actorName?: string;
  workspaceIdentity?: string;
  responding?: boolean;
  responseError?: string;
  /** Approval reviewer state of this request (specs/approval-reviewer.md). */
  reviewer?: ApprovalReviewerState;
  onPauseReviewer?: () => Promise<boolean> | void;
  onRespond: (
    requestId: string,
    option: OrvletPermissionOption,
    feedback?: string,
    approvalScope?: { ruleContent: string },
    learnFromDecision?: boolean,
  ) => void;
  workspacePath: string;
  provider?: OrvletProvider;
}) {
  const { intl } = useOrvletIntl();
  // Names the panel region and describes each option for screen readers.
  const a11yId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  // Answering unmounts the panel, which would drop keyboard focus onto the page body. Send it to the
  // composer of the same pane instead (specs/keyboard-navigation.md, "Screen readers").
  useEffect(() => {
    let scope: Element | null = panelRef.current;
    while (scope && !scope.querySelector(COMPOSER_INPUT_SELECTOR)) scope = scope.parentElement;
    return () => {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        scope?.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR)?.focus({ preventScroll: true });
      });
    };
  }, []);
  // Answer keys wait for the arming delay after the panel appears or gains focus, or the window is
  // activated (specs/tool-approvals.md, "Keyboard arming after focus changes"). Clicks are immediate.
  const {
    armed: keysArmed,
    keysState,
    admitCommand: admitKeyboardCommand,
  } = useApprovalKeyboardArming(panelRef, request.requestId);
  const verifyApproval = useApprovalUserVerification();
  const hapticFeedback = useOptionalPlatform()?.triggerHapticFeedback;
  // store The subject: The subject/Code Preview Set at the host store, Go down props/render context.
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  // Workflow confirms the window Refine Options not to enter the button list: This is the feedback line in this window (see feedbackOption).
  const refineOption = useMemo(
    () => request.options.find(isWorkflowRefineOption),
    [request.options],
  );
  // Full access stays behind "Other options…": it is unnumbered, has no digit shortcut and still
  // needs Confirm (specs/tool-approvals.md).
  const { primary: primaryOptions, disclosed: disclosedOptions } = useMemo(
    () =>
      partitionPermissionOptions(
        request.options.filter((option) => !isWorkflowRefineOption(option)),
      ),
    [request.options],
  );
  const [showOtherOptions, setShowOtherOptions] = useState(false);
  // "Let workflow agents act without asking (Full access)" (specs/dynamic-workflows.md): offered
  // only for a workflow confirmation asked in Full access; off whenever a request opens.
  const actorsFullAccessOption = useMemo(
    () => request.options.find(isWorkflowActorsFullAccessOption),
    [request.options],
  );
  const [actorsFullAccessChecked, setActorsFullAccessChecked] = useState(false);
  const orderedOptions = useMemo(
    () => (showOtherOptions ? [...primaryOptions, ...disclosedOptions] : primaryOptions),
    [disclosedOptions, primaryOptions, showOtherOptions],
  );
  const preview = useMemo(() => getPermissionRequestPreview(request), [request]);
  const presentation = useMemo(
    () =>
      describePermissionRequest({
        toolName: readPermissionToolName(request),
        input: readPermissionToolInput(request),
        reason: readPermissionPolicyReason(request),
      }),
    [request],
  );
  // App control project rules cover one group (specs/app-control-tools.md).
  const appControlGroup = useMemo(() => {
    const toolName = readPermissionToolName(request);
    return isAppControlToolName(toolName) ? appControlToolGroup(toolName) : null;
  }, [request]);
  const policyNote = useMemo(() => getPermissionPolicyNote(request), [request]);
  const toolCall = useMemo(() => buildPermissionToolCall(request, preview), [preview, request]);
  // ApplyPatch has no file-change output before consent. Show the actual patch, not a filename-only fallback.
  const approvalPatchText = useMemo(() => {
    const input = readPermissionToolInput(request);
    return readPermissionToolName(request) === "ApplyPatch" && isPlainRecord(input) &&
      typeof input.patch_text === "string" ? input.patch_text : null;
  }, [request]);
  // ApplyGoogleEdit: the Host's proposal as a diff card (specs/google-workspace-in-place-edit.md).
  const googleEditApproval = useMemo(
    () => readGoogleEditApproval(readPermissionToolName(request), readPermissionToolInput(request)),
    [request],
  );
  const rawFileSummaries = useMemo(
    () =>
      // Only before shooting window preview.fileChanges, Write Request if you only have file_path/content,
      // Here you will lose the file summary; convert to the same set of re-use chat areas edit Analysis, avoiding the two input display results are incompatible.
      readRawToolCallFileSummaries(toolCall.raw, {
        kind: toolCall.kind,
        title: toolCall.title,
        input: toolCall.input,
        output: toolCall.output,
        raw: toolCall.raw,
      }),
    [toolCall],
  );
  const blockKind = useMemo(
    () => resolvePermissionBlockKind(preview, toolCall, rawFileSummaries),
    [preview, rawFileSummaries, toolCall],
  );
  const blockContext = useMemo(
    () =>
      buildPermissionBlockContext(
        toolCall,
        rawFileSummaries,
        workspacePath,
        blockKind,
        intl.formatMessage({ id: "chat.permission.awaitingApproval" }),
        theme,
        codePreviewSettings,
      ),
    [blockKind, codePreviewSettings, intl, rawFileSummaries, theme, toolCall, workspacePath],
  );
  const displayReason = useMemo(() => getPermissionDisplayReason(request), [request]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [editingScope, setEditingScope] = useState(false);
  const projectRuleOption = useMemo(() => findProjectRuleOption(request.options), [request.options]);
  const scopeEditable = Boolean(
    scopeEditor &&
      canOfferScopeEditor({
        toolName: readPermissionToolName(request),
        options: request.options,
        origin: request.origin,
      }),
  );
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const feedbackInputRef = useRef<HTMLTextAreaElement | null>(null);
  const feedbackCompositionActiveRef = useRef(false);
  const feedbackInputFocusedRef = useRef(false);
  const denyOption = useMemo(
    () =>
      orderedOptions.find((option) =>
        getPermissionOptionDisplayKind(option.kind).startsWith("reject"),
      ),
    [orderedOptions],
  );
  // Reply line target: Workflow confirmation window is Refine (Refusing + Upgrade to Reality user message),
  // The other confirmation window is Deny (Refusing + The two confirmation windows share the same line of input, only replace the target and the document,
  // No more a set of entrance boxes — two different feedback inputs in the
  // same staying area are design debts.
  // Reasons: Recycling Deny The index will make the refusal button and the input box bright at the same time; the input line navigates independently, submitting only with the target option.
  const feedbackOption = refineOption ?? (request.freeText === true ? denyOption : undefined);
  const hasFeedbackInput = Boolean(feedbackOption);
  const feedbackIndex = orderedOptions.length;
  const selectableCount = orderedOptions.length + (hasFeedbackInput ? 1 : 0);
  const isFeedbackSelected = hasFeedbackInput && selectedIndex === feedbackIndex;

  useEffect(() => {
    setSelectedIndex(0);
    setShowOtherOptions(false);
    setActorsFullAccessChecked(false);
    // The draft according to requestId To zero, avoid a request feedback (or workflow modification comments) flows into the next confirmation window.
    setFeedback("");
    setEditingScope(false);
  }, [request.requestId]);

  useEffect(() => {
    if (orderedOptions.length === 0) {
      return;
    }
    if (feedbackInputFocusedRef.current) {
      return;
    }

    // After the new input box, the old RAF It is possible that the user will be rebounded only after the input focus is obtained and the option focus will be rebuilt.
    // When reboot execution, re-confirm the focus state, to avoid interrupting user input.
    const frameId = requestAnimationFrame(() => {
      // Never take focus from a text field the person is typing in outside this panel (a composer next to an
      // inline prompt, specs/tool-approvals.md "Inline anchored approvals").
      const active = document.activeElement;
      const panel = optionRefs.current[0]?.closest("[data-testid='permission-panel']");
      const typingElsewhere =
        active instanceof HTMLElement &&
        (active.isContentEditable || active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
        !(panel && panel.contains(active));
      if (!feedbackInputFocusedRef.current && !typingElsewhere) {
        if (isFeedbackSelected) feedbackInputRef.current?.focus();
        else optionRefs.current[selectedIndex]?.focus();
      }
    });

    return () => {
      cancelAnimationFrame(frameId);
    };
  }, [isFeedbackSelected, orderedOptions.length, request.requestId, selectedIndex]);

  useEffect(
    () =>
      addOpenTaskForApprovalListener((openRequest) => {
        // A notification click or the waiting-approvals indicator opened this task. The panel may
        // already be mounted behind Settings, so its mount-time focus does not run again; focus the
        // selected choice once the workspace surface is interactive again.
        if (openRequest.taskId !== request.taskId) return;
        let attempts = 0;
        const focusWhenVisible = () => {
          attempts += 1;
          const target = optionRefs.current[selectedIndex] ?? optionRefs.current[0];
          const surface = target?.closest("[data-root-workspace-surface]");
          const surfaceInteractive =
            !surface || surface.getAttribute("data-root-workspace-surface") === "interactive";
          if (target && target.offsetParent !== null && surfaceInteractive) {
            target.focus();
            target.scrollIntoView({ block: "nearest" });
            return;
          }
          if (attempts < 20) window.setTimeout(focusWhenVisible, 50);
        };
        window.setTimeout(focusWhenVisible, 0);
      }),
    [request.taskId, selectedIndex],
  );

  const moveSelection = useCallback(
    (direction: 1 | -1) => {
      if (selectableCount === 0) {
        return;
      }

      feedbackInputFocusedRef.current = false;
      setSelectedIndex(
        (currentIndex) => (currentIndex + direction + selectableCount) % selectableCount,
      );
    },
    [selectableCount],
  );

  const respondWithOption = useCallback(
    (chosen: OrvletPermissionOption, viaShortcut = false) => {
      if (responding) return;
      // Run with the checkbox ticked sends the actors' Full access option; shortcuts never do.
      const option = resolveWorkflowRunOption({
        option: chosen,
        options: request.options,
        actorsFullAccessChecked,
        viaShortcut,
      });
      const selectedKind = getPermissionOptionDisplayKind(option.kind);
      // General confirmation in the window Deny The draft of the feedback line is submitted as a rejection reason; the draft of workflow confirming the window is Refine,
      // Point of Deny it is usually rejected — otherwise, an amendment of
      // opinion shall be issued as a normal rejection reason,
      // The model is not received workflow_refine_feedback Upgrading is delivered.
      // An approval carries the typed text as a short note (specs/app-ui-refresh-2026-10.md §9).
      const trimmedFeedback =
        resolvePermissionDecisionNote({ displayKind: selectedKind, draft: feedback, refineOption: Boolean(refineOption) }) ?? "";
      // Touch ID for high-risk approvals (specs/tool-approvals.md): verification only gates sending;
      // on failure or cancel nothing is sent and the panel stays open.
      const send = () => {
        onRespond(request.requestId, option, trimmedFeedback || undefined, undefined, true);
        if (selectedKind === "allowOnce" || selectedKind === "allowAlways") hapticFeedback?.("alignment");
      };
      const verified = verifyApproval(request, option);
      if (verified === true) send();
      else void verified.then((ok) => ok && send());
    },
    [actorsFullAccessChecked, feedback, hapticFeedback, onRespond, refineOption, request, responding, verifyApproval],
  );

  // ⇧⌘Y / ⇧⌘X (specs/keyboard-navigation.md): answer once, only while this panel is visible on an
  // interactive surface. Full access and "always" rules are never chosen by a shortcut.
  useEffect(
    () =>
      addPermissionShortcutListener(request.taskId, (action) => {
        if (responding) return false;
        const anchor = optionRefs.current.find((element) => element) ?? null;
        const surface = anchor?.closest("[data-root-workspace-surface]");
        const surfaceInteractive =
          !surface || surface.getAttribute("data-root-workspace-surface") === "interactive";
        if (!anchor || anchor.offsetParent === null || !surfaceInteractive) return false;
        const option = resolvePermissionShortcutOption(request.options, action);
        if (!option) return false;
        // Just shown, focused or activated, or a held key still repeating: consume, do not answer.
        if (!admitKeyboardCommand()) return true;
        respondWithOption(option, true);
        return true;
      }),
    [admitKeyboardCommand, request.options, request.taskId, respondWithOption, responding],
  );

  // "Save rule and allow": the edited pattern travels with the project rule option; the host
  // validates it again and stores exactly that rule (specs/tool-approvals.md).
  const saveEditedScope = useCallback(
    (ruleContent: string) => {
      if (responding || !projectRuleOption) return;
      const send = () => {
        onRespond(request.requestId, projectRuleOption, undefined, { ruleContent });
        hapticFeedback?.("alignment");
      };
      const verified = verifyApproval(request, projectRuleOption);
      if (verified === true) send();
      else void verified.then((ok) => ok && send());
    },
    [hapticFeedback, onRespond, projectRuleOption, request, responding, verifyApproval],
  );

  const submitFeedback = useCallback(() => {
    // before submitted trim: CLI broker to the emptiness freeText falling normal deny, It is not possible to consider pure emptiness as feedback.
    const trimmedFeedback = feedback.trim();
    if (responding || !feedbackOption || !trimmedFeedback) {
      return;
    }
    onRespond(request.requestId, feedbackOption, trimmedFeedback);
  }, [feedback, feedbackOption, onRespond, request.requestId, responding]);

  const confirmSelection = useCallback(() => {
    if (isFeedbackSelected) {
      submitFeedback();
      return;
    }
    const selectedOption = orderedOptions[selectedIndex];
    if (selectedOption) respondWithOption(selectedOption);
  }, [isFeedbackSelected, orderedOptions, respondWithOption, selectedIndex, submitFeedback]);

  const handleFeedbackKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      event.stopPropagation();
      if (
        isImeComposingKeyEvent({
          compositionActive: feedbackCompositionActiveRef.current,
          nativeEvent: event.nativeEvent,
        })
      ) {
        return;
      }
      // Tab forward from the last row leaves the list (to "Other options…" and Confirm).
      if (event.key === "Tab" && !event.shiftKey) {
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Tab") {
        event.preventDefault();
        moveSelection(event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        submitFeedback();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        feedbackInputRef.current?.blur();
      }
    },
    [moveSelection, submitFeedback],
  );

  const handleOptionKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      // A modified digit (⌘1 go to task) or a key a shortcut already handled never answers.
      if (/^[0-9]$/.test(event.key) && !isPlainPermissionDigitEvent(event)) return;
      if (hasFeedbackInput && event.key === String(primaryOptions.length + 1)) {
        event.preventDefault();
        setSelectedIndex(feedbackIndex);
        return;
      }
      const shortcutIndex = resolvePermissionDigitShortcut(event.key, primaryOptions.length);
      if (shortcutIndex !== null) {
        const shortcutOption = primaryOptions[shortcutIndex];
        if (!shortcutOption) {
          return;
        }

        event.preventDefault();
        setSelectedIndex(shortcutIndex);
        if (!permissionOptionRequiresConfirmation(shortcutOption)) {
          respondWithOption(shortcutOption);
        }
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
          event.preventDefault();
          moveSelection(1);
          return;
        case "Tab":
          // Tab forward from the last row leaves the list (to "Other options…" and Confirm).
          if (!event.shiftKey && selectedIndex === selectableCount - 1) {
            return;
          }
          event.preventDefault();
          moveSelection(event.shiftKey ? -1 : 1);
          return;
        case "Enter":
          event.preventDefault();
          confirmSelection();
          return;
        default:
          return;
      }
    },
    [
      confirmSelection,
      feedbackIndex,
      hasFeedbackInput,
      moveSelection,
      primaryOptions,
      respondWithOption,
      selectableCount,
      selectedIndex,
    ],
  );

  const PermissionBlock =
    blockKind === "edit"
      ? EditToolCallBlock
      : blockKind === "skill"
          ? SkillToolCallBlock
          : blockKind === "search"
            ? SearchToolCallBlock
            : blockKind === "execute"
              ? ExecuteToolCallBlock
              : FallbackToolCallBlock;
  // Current Orvlet Agent ExitPlanMode authorization no longer submits legacy switch_mode requests.
  // Reusing tool identity here prevents permission dialogs and chat plan mode tools from drifting.
  const shouldUseSwitchModePlaceholder = resolveToolCallIdentity(toolCall).family === "switch-mode";
  // Workflow confirmations have dedicated dialog headers and graph views, rendered via specialized blocks rather than generic previews.
  const shouldUseWorkflowBlock = blockKind === "workflow";
  // SaveWorkflow dialogs present the script payload and save/overwrite options directly without workflow graph previews.
  const shouldUseSaveWorkflowBlock = blockKind === "saveWorkflow";
  const usesPlainEnglishHeader =
    !shouldUseSwitchModePlaceholder && !shouldUseWorkflowBlock && !shouldUseSaveWorkflowBlock;
  // MCP and unknown tools used to show the raw tool id (mcp__node_repl__js) or a JSON dump; show the
  // plain-English subject (site, URL, app) and the code on demand instead. Edit, shell, search and
  // skill requests keep their dedicated previews (diffs, command, query).
  const usesSubjectDetails =
    (blockKind === "mcp" || blockKind === "fallback") &&
    (presentation.targets.length > 0 ||
      Boolean(presentation.stepDescription) ||
      Boolean(presentation.code) ||
      blockKind === "mcp");
  return (
    <section
      ref={panelRef}
      className={cn(
        "w-full shrink-0 relative z-1 transition-opacity duration-150",
        !keysArmed && "opacity-80",
      )}
      aria-labelledby={`${a11yId}-title`}
      data-testid="permission-panel"
      data-focus-area="approval"
      data-approval-keys={keysState}
    >
      <ComposerOneTimeTips />
      <div className="w-full overflow-hidden rounded-2xl border border-border bg-popover shadow-xs">
        <div className="flex flex-col gap-3 p-3">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <p
                id={`${a11yId}-title`}
                className="text-ui-base font-medium leading-tight text-foreground"
                data-testid="permission-title"
              >
                {usesPlainEnglishHeader
                  ? withPermissionActor(formatPermissionTitle(presentation, intl.formatMessage), actorName)
                  : intl.formatMessage({ id: "chat.permission.title" })}
              </p>
              <BlockedKindStatusBadge
                blockedKind={request.blockedKind}
                fallback={inferPermissionBlockedKind({
                  kind: request.kind,
                  reason: displayReason ?? undefined,
                  raw: request.raw,
                })}
              />
              <InteractionRequestOriginBadge origin={request.origin} />
            </div>
            {usesPlainEnglishHeader ? (
              <p
                id={`${a11yId}-risk`}
                className="text-ui-base leading-5 text-foreground-subtle"
                data-testid="permission-risk"
              >
                {intl.formatMessage(presentation.risk, presentation.risk.values)}{" "}
                {policyNote ? intl.formatMessage(policyNote, policyNote.values) : null}{" "}
                {intl.formatMessage({ id: "permission.nothingRunsUntilYouChoose" })}
              </p>
            ) : null}
            {usesPlainEnglishHeader && presentation.warning ? (
              <p
                className="text-ui-base font-medium leading-5 text-foreground"
                data-testid="permission-warning"
                role="note"
              >
                {intl.formatMessage(presentation.warning, presentation.warning.values)}
              </p>
            ) : null}
            {usesPlainEnglishHeader && displayReason && displayReason !== presentation.stepDescription ? (
              <p
                className={cn(
                  "text-ui-base leading-5 text-foreground",
                  isToolDefinitionChangeReason(displayReason) && "whitespace-pre-line",
                )}
                data-testid={isToolDefinitionChangeReason(displayReason) ? "permission-tool-changed" : undefined}
              >
                {displayReason}
              </p>
            ) : null}
            {usesPlainEnglishHeader && request.actionDigest ? (
              // Row 1967: the answer is bound to this exact action; a changed call is refused.
              <p
                className="font-mono text-ui-sm leading-4 text-foreground-subtle"
                data-testid="permission-action-digest"
                title="The approval is bound to this exact action. If the call changes before it runs, Orvlet refuses it."
              >
                Action fingerprint {request.actionDigest.slice(0, 12)}…
              </p>
            ) : null}
            {presentation.routine ? (
              <PermissionRoutineSteps routine={presentation.routine} />
            ) : shouldUseSwitchModePlaceholder ? (
              <div className="flex items-center gap-2 text-ui-base text-foreground">
                <LoaderIcon className="size-4 shrink-0 animate-spin text-foreground-subtle" />
                <span className="animated-gradient-text font-medium">
                  {intl.formatMessage({
                    id: "chat.permission.switchMode.placeholder",
                  })}
                </span>
              </div>
            ) : shouldUseWorkflowBlock ? (
              // CLI on the side reason This is the diagnosis of the agreement ("createWorkflow.runConfirmation: ..."),
              // It is intentionally not rendered displayReason: The localized title in the block is the question that the user sees.
              <>
                <WorkflowPermissionBlock request={request} workspacePath={workspacePath} />
                {actorsFullAccessOption ? (
                  <label
                    className="flex min-w-0 items-start gap-2 text-ui-base text-foreground-subtle"
                    data-testid="workflow-actors-full-access"
                  >
                    <Checkbox
                      className="mt-0.5"
                      checked={actorsFullAccessChecked}
                      onCheckedChange={(value) => setActorsFullAccessChecked(value === true)}
                    />
                    <span className="min-w-0">
                      <span className="block text-foreground">
                        {intl.formatMessage({ id: "chat.permission.workflow.actorsFullAccess" })}
                      </span>
                      <span className="block text-ui-sm">
                        {intl.formatMessage({
                          id: "chat.permission.workflow.actorsFullAccess.description",
                        })}
                      </span>
                    </span>
                  </label>
                ) : null}
              </>
            ) : shouldUseSaveWorkflowBlock ? (
              // Tagged with: preserved gate Questions to save (Save) / Cover two words) by the block itself given, not re-use agreement reason.
              <SaveWorkflowPermissionBlock request={request} />
            ) : googleEditApproval !== null ? (
              <GoogleEditApprovalCard approval={googleEditApproval} />
            ) : approvalPatchText !== null ? (
              <div className="space-y-2" data-testid="permission-patch-preview">
                <PermissionSubjectDetails presentation={presentation} />
                <pre
                  aria-label="Proposed patch"
                  className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-border bg-background p-2 font-mono text-ui-base leading-5 text-foreground"
                >
                  {approvalPatchText}
                </pre>
              </div>
            ) : usesSubjectDetails ? (
              <PermissionSubjectDetails presentation={presentation} />
            ) : blockKind === "edit" && rawFileSummaries.length <= 1 ? (
              <PermissionEditFileDiff
                input={toolCall.input}
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                theme={theme}
                codePreviewSettings={codePreviewSettings}
                fallback={<PermissionBlock {...blockContext} />}
              />
            ) : (
              <PermissionBlock {...blockContext} />
            )}
            {/* specs/command-dry-run.md: try a shell command in a clone before answering. */}
            {blockKind === "execute" && readPermissionToolName(request) === "Bash" && preview.command ? (
              <CommandDryRunPanel
                command={preview.command}
                workspacePath={workspacePath}
                {...(workspaceIdentity ? { workspaceIdentity } : {})}
              />
            ) : null}
          </div>

          <ApprovalReviewerVerdict state={reviewer} onPause={onPauseReviewer} />

          {/* The feedback has been external gap-3 Separate with the same 4px The visual group, retain listbox The limit of the option. */}
          <div className="space-y-1">
            <div
              role="listbox"
              aria-label={intl.formatMessage({ id: "chat.permission.title" })}
              aria-describedby={usesPlainEnglishHeader ? `${a11yId}-risk` : undefined}
              className="space-y-1"
            >
              {orderedOptions.map((option, index) => {
                const isSelected = index === selectedIndex;
                const labelMessageId =
                  option.name.trim().toLowerCase() === "always allow in this project" &&
                  preview.scope === "command"
                    ? "chat.permission.allowCommand"
                    : getOptionLabelMessageId(option.kind);
                const nameMessageIds = getProviderOptionNameMessageIds(provider, option.name);
                const descriptionMessageId =
                  labelMessageId === "chat.permission.allowCommand"
                    ? "chat.permission.allowCommand.description"
                    : (nameMessageIds?.description ??
                      getOptionDescriptionMessageId(option.kind, preview.scope));
                const fallbackLabel = labelMessageId
                  ? intl.formatMessage({ id: labelMessageId })
                  : null;
                const knownNameLabel = nameMessageIds
                  ? intl.formatMessage({ id: nameMessageIds.label })
                  : null;
                // In Orvlet Agent protocols, option.name is the user-facing option label while option.kind specifies the action type.
                // Previously, localizing solely by kind caused distinct options with the same kind (such as allow_always) to render as duplicate options.
                const preferOptionName = shouldPreferPermissionOptionName(option);
                // Computer Use project rules are per app; say which app the rule covers.
                const perAppProjectLabel =
                  presentation.category === "computerUse" &&
                  presentation.app &&
                  option.name.trim().toLowerCase() === "always allow in this project"
                    ? intl.formatMessage(
                        { id: "permission.option.allowAppInProject" },
                        { app: presentation.app },
                      )
                    : presentation.category === "mobileDevice" &&
                        presentation.device &&
                        option.name.trim().toLowerCase() === "always allow in this project"
                      ? intl.formatMessage(
                          { id: "permission.option.allowDeviceInProject" },
                          { device: presentation.device },
                        )
                      : (appControlGroup === "tasks" || appControlGroup === "view") &&
                          option.name.trim().toLowerCase() === "always allow in this project"
                        ? intl.formatMessage({
                            id:
                              appControlGroup === "tasks"
                                ? "permission.option.allowAppControlTasksInProject"
                                : "permission.option.allowAppControlViewInProject",
                          })
                        : null;
                const label =
                  perAppProjectLabel ??
                  (labelMessageId === "chat.permission.allowCommand"
                    ? fallbackLabel
                    : knownNameLabel) ??
                  (preferOptionName ? option.name : (fallbackLabel ?? option.name));
                const description =
                  (preferOptionName && !knownNameLabel) || !descriptionMessageId
                    ? null
                    : intl.formatMessage({ id: descriptionMessageId });
                const ruleScopes =
                  getPermissionOptionDisplayKind(option.kind) === "allowAlways"
                    ? readPermissionRuleScopes(option)
                    : [];

                return (
                  <button
                    key={option.optionId}
                    // exact rule After the product is not displayed, E2E No longer can I guess the rules option;
                    // Exposure standardized vocabulary for free automated and stable options, not disclose the original command content.
                    data-permission-option-kind={getPermissionOptionDisplayKind(option.kind)}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="option"
                    aria-label={label}
                    aria-describedby={description ? `${a11yId}-option-${index}` : undefined}
                    aria-selected={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    onMouseDown={(event) => {
                      // Chromium focuses a pressed button before click. For Full access that
                      // would select the row and confirm it in the very same gesture.
                      if (!isSelected && permissionOptionRequiresConfirmation(option)) {
                        event.preventDefault();
                      }
                    }}
                    onClick={(event) => {
                      if (isSelected) {
                        respondWithOption(option);
                      } else {
                        setSelectedIndex(index);
                        event.currentTarget.focus();
                      }
                    }}
                    onFocus={() => setSelectedIndex(index)}
                    onKeyDown={handleOptionKeyDown}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left outline-none transition-colors focus-visible:bg-selected",
                      isSelected ? "bg-selected" : "hover:bg-hover",
                    )}
                  >
                    <span
                      className={cn(
                        "w-5 shrink-0 text-ui-base font-medium self-center",
                        isSelected ? "text-foreground" : "text-foreground-subtlest",
                      )}
                    >
                      {index < primaryOptions.length ? `${index + 1}.` : null}
                    </span>
                    <span className="min-w-0 flex flex-1 flex-col">
                      <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                        <span className="text-ui-base font-medium text-foreground">{label}</span>
                        {ruleScopes.length > 0 ? (
                          <InlinePermissionPrefixScopes scopes={ruleScopes} />
                        ) : description ? (
                          <span
                            id={`${a11yId}-option-${index}`}
                            className="text-ui-base leading-4 text-foreground-subtle"
                          >
                            {description}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            {feedbackOption ? (
              <div
                onClick={(event) => {
                  if (event.target !== feedbackInputRef.current) {
                    feedbackInputRef.current?.focus();
                  }
                }}
                className={cn(
                  "flex w-full cursor-text items-center gap-3 rounded-xl px-3 py-2 transition-colors",
                  isFeedbackSelected ? "bg-selected" : "hover:bg-hover",
                )}
              >
                <span
                  className={cn(
                    // matched textarea The first high and 1px Frontier; the phone input lines are different, but the serial number is unchanged.
                    "mt-px w-5 shrink-0 self-start text-ui-base font-medium leading-5 md:leading-relaxed",
                    isFeedbackSelected ? "text-foreground" : "text-foreground-subtlest",
                  )}
                >
                  {primaryOptions.length + 1}.
                </span>
                <Textarea
                  ref={feedbackInputRef}
                  rows={1}
                  wrap="soft"
                  value={feedback}
                  maxLength={MAX_PERMISSION_FEEDBACK_CHARS}
                  // Refine The document is stable optionId Localization: in the agreement name The service is in English.
                  aria-label={intl.formatMessage({
                    id: refineOption
                      ? "chat.permission.workflow.refine"
                      : "chat.permission.feedback.ariaLabel",
                  })}
                  placeholder={intl.formatMessage({
                    id: refineOption
                      ? "chat.permission.workflow.refine.placeholder"
                      : "chat.permission.feedback.placeholder",
                  })}
                  data-permission-feedback-option={feedbackOption.optionId}
                  onFocus={() => {
                    feedbackInputFocusedRef.current = true;
                    setSelectedIndex(feedbackIndex);
                  }}
                  onBlur={() => {
                    feedbackInputFocusedRef.current = false;
                  }}
                  onChange={(event) => {
                    setFeedback(event.target.value);
                  }}
                  onCompositionStart={() => {
                    feedbackCompositionActiveRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    feedbackCompositionActiveRef.current = false;
                  }}
                  onKeyDown={handleFeedbackKeyDown}
                  className={cn(
                    // Refusing to automatically change lines, but restricted to 5 Line and roll in the input box to avoid the narrow screen covering the permission options and confirm button.
                    "h-auto !min-h-5 max-h-[5lh] min-w-0 max-w-full overflow-y-auto rounded-none border-transparent bg-transparent !px-0 !py-0 font-medium text-ui-base leading-5 shadow-none hover:border-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0",
                  )}
                />
              </div>
            ) : null}

            {readPermissionToolName(request) === "ArtifactReview" ? (
              <ArtifactReviewOpenButton input={readPermissionToolInput(request)} taskId={request.taskId} />
            ) : null}

            {scopeEditable && scopeEditor && projectRuleOption ? (
              editingScope ? (
                <ApprovalScopeEditor
                  toolName={readPermissionToolName(request) ?? ""}
                  input={readPermissionToolInput(request)}
                  initialPattern={defaultScopePattern(projectRuleOption)}
                  recentInputs={scopeEditor.recentInputs}
                  preview={scopeEditor.preview}
                  disabled={responding}
                  onSave={saveEditedScope}
                  onCancel={() => setEditingScope(false)}
                />
              ) : (
                <button
                  type="button"
                  className="rounded-md px-3 py-1 text-left text-ui-sm text-foreground-subtle hover:text-foreground"
                  data-testid="permission-edit-rule"
                  onClick={() => setEditingScope(true)}
                >
                  Edit rule…
                </button>
              )
            ) : null}

            {disclosedOptions.length > 0 ? (
              <button
                type="button"
                className="rounded-md px-3 py-1 text-left text-ui-sm text-foreground-subtle hover:text-foreground"
                aria-expanded={showOtherOptions}
                data-testid="permission-other-options"
                onClick={() => {
                  // Keep the highlighted row stable: the feedback row moves with the disclosed rows,
                  // and collapsing while Full access is highlighted returns to the first option.
                  const feedbackSelected = isFeedbackSelected;
                  if (showOtherOptions) {
                    setSelectedIndex(feedbackSelected ? primaryOptions.length : selectedIndex >= primaryOptions.length ? 0 : selectedIndex);
                  } else if (feedbackSelected) {
                    setSelectedIndex(primaryOptions.length + disclosedOptions.length);
                  }
                  setShowOtherOptions(!showOtherOptions);
                }}
              >
                {intl.formatMessage({
                  id: showOtherOptions ? "chat.permission.fewerOptions" : "chat.permission.otherOptions",
                })}
              </button>
            ) : null}
          </div>

          {responseError ? (
            <p role="alert" className="text-ui-base text-destructive">
              {responseError}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-2 px-1">
            <p
              className="flex gap-2 text-ui-base items-center text-foreground-subtle"
              role="status"
              aria-live="polite"
              data-testid="approval-keys-paused-hint"
            >
              <Info className="text-foreground size-4 shrink-0" />
              {intl.formatMessage({
                id: keysArmed ? "chat.permission.keyboardHint" : "chat.permission.keyboardPaused",
              })}
            </p>
            <Button
              type="button"
              data-permission-confirm=""
              aria-label={intl.formatMessage({ id: "common.confirm" })}
              size="lg"
              onClick={confirmSelection}
              disabled={
                responding ||
                (isFeedbackSelected
                  ? !feedback.trim()
                  : orderedOptions[selectedIndex] === undefined)
              }
              className="bg-brand text-foreground-inverse hover:bg-brand/80"
            >
              {intl.formatMessage({ id: "common.confirm" })}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

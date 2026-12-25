import { EditInputSchema, type PermissionBrokerRequest, type PermissionBrokerResult } from "@orvlet/contracts";
import type { KeyEvent } from "@mbears/opentui-core";
import type React from "react";
import type { ApprovalDecision, ApprovalPrompt } from "./app-model.js";
import { approvalDecisions } from "./app-model.js";
import { clampIndex, printableKey } from "./app-input.js";
import { handleQuestionKey } from "./app-question-state.js";
import { displayWidth } from "./app-terminal-width.js";
import { asRecord, stringField } from "./state.js";

const COMMAND_INPUT_FIELD = "command";
const DESCRIPTION_INPUT_FIELD = "description";
const TAB_AS_SPACES = "    ";
// CSI/OSC/other escape sequences and C0 controls except newline and tab.
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f]/gu;
// eslint-disable-next-line no-control-regex
const C1_CONTROLS = /[\u0080-\u009f]/gu;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export type ApprovalPreviewTone = "addition" | "deletion" | "meta" | "plain";
export type ApprovalPreviewLine = { text: string; tone: ApprovalPreviewTone };

/** Text with terminal escape sequences and C0 controls (except newline and tab) removed. */
export function stripTerminalEscapes(text: string): string {
  return text.replace(TERMINAL_ESCAPES, "");
}

/**
 * Text as the approval panel may draw it: no escape sequences or control codes that could move the
 * cursor or hide the tail, tabs as spaces, and bidirectional overrides shown as visible markers.
 */
export function approvalPreviewText(text: string): string {
  return stripTerminalEscapes(text)
    .replace(C1_CONTROLS, "")
    .replace(
      BIDI_CONTROLS,
      (char) => `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`,
    )
    .replace(/\t/gu, TAB_AS_SPACES);
}

/**
 * The cleaned request preview as lines, the same for the panel and screen-reader mode. Edit,
 * MultiEdit and Write requests become the file path and a change built from the request input only
 * (no file is read). Addition and deletion lines carry their text without a marker.
 */
export function approvalPreviewLines(request: PermissionBrokerRequest): ApprovalPreviewLine[] {
  return (
    fileChangePreviewLines(request) ??
    plainPreviewLines(previewPermissionInput(request.input), "plain")
  );
}

const FILE_CHANGE_TOOLS = new Set(["edit", "multiedit", "write"]);

function fileChangePreviewLines(request: PermissionBrokerRequest): ApprovalPreviewLine[] | undefined {
  const toolName = request.toolName.toLowerCase();
  if (!FILE_CHANGE_TOOLS.has(toolName)) return undefined;
  const input = asRecord(request.input);
  const filePath = stringField(input, "file_path");
  if (filePath === undefined) return undefined;
  const path = approvalPreviewText(filePath).replace(/\n/gu, " ");

  if (toolName === "write") {
    const content = rawStringField(input, "content");
    if (content === undefined) return undefined;
    const lines = plainPreviewLines(content, "addition");
    const noun = lines.length === 1 ? "line" : "lines";
    return [{ text: `Write ${path} (new contents, ${lines.length} ${noun})`, tone: "meta" }, ...lines];
  }

  if (toolName === "edit") {
    const change = editChange(input);
    if (!change) return undefined;
    return [
      { text: `Edit ${path}${change.every ? " (every occurrence)" : ""}`, tone: "meta" },
      ...change.lines,
    ];
  }

  const edits = Array.isArray(input.edits) ? input.edits : undefined;
  if (!edits || edits.length === 0) return undefined;
  const changes = edits.map((edit) => editChange(asRecord(edit)));
  if (changes.some((change) => change === undefined)) return undefined;
  const lines: ApprovalPreviewLine[] = [
    { text: `Edit ${path} (${changes.length} ${changes.length === 1 ? "change" : "changes"})`, tone: "meta" },
  ];
  changes.forEach((change, index) => {
    lines.push(
      {
        text: `Change ${index + 1} of ${changes.length}${change?.every ? " (every occurrence)" : ""}`,
        tone: "meta",
      },
      ...(change?.lines ?? []),
    );
  });
  return lines;
}

function editChange(
  record: Record<string, unknown>,
): { every: boolean; lines: ApprovalPreviewLine[] } | undefined {
  const oldString = rawStringField(record, "old_string");
  const newString = rawStringField(record, "new_string");
  if (oldString === undefined || newString === undefined) return undefined;
  return {
    every: editReplacesEvery(record.replace_all),
    lines: [
      ...(oldString ? plainPreviewLines(oldString, "deletion") : []),
      ...(newString ? plainPreviewLines(newString, "addition") : []),
    ],
  };
}

/**
 * Whether an edit replaces every occurrence, read with the Edit tool's own `replace_all` schema, so
 * the preview agrees with what the tool will do (true, 1 and "true", "1", "yes", "y", "on" in any
 * case and spacing). A value the schema rejects fails the tool call, which then replaces nothing.
 */
export function editReplacesEvery(value: unknown): boolean {
  const parsed = EditInputSchema.shape.replace_all.safeParse(value);
  return parsed.success && parsed.data === true;
}

function plainPreviewLines(text: string, tone: ApprovalPreviewTone): ApprovalPreviewLine[] {
  return approvalPreviewText(text)
    .split("\n")
    .map((line) => ({ text: line, tone }));
}

/** A string field kept as is, empty strings included (stringField may treat them as missing). */
function rawStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/** True once the user has been able to see every page of the preview (Allow waits for this). */
export function approvalPreviewFullySeen(approval: ApprovalPrompt): boolean {
  const pageCount = approval.previewLayout.pageCount;
  if (pageCount === undefined) return false;
  return pageCount <= 1 || (approval.previewFurthestPage ?? 0) >= pageCount - 1;
}

function isAllowDecision(decision: ApprovalDecision): boolean {
  return decision === "allow_once" || decision === "allow_project";
}

export function handleApprovalKey(
  key: KeyEvent,
  approval: ApprovalPrompt,
  setApprovalQueue: React.Dispatch<React.SetStateAction<ApprovalPrompt[]>>,
  setStatus: (status: string) => void,
): void {
  if (approval.questionState) {
    handleQuestionKey(key, approval, setApprovalQueue, setStatus);
    return;
  }

  if (approval.denyReason) {
    handleDenyReasonKey(key, approval, approval.denyReason.buffer, setApprovalQueue, setStatus);
    return;
  }

  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    setApprovalQueue((current) => {
      const [first, ...rest] = current;
      if (!first) return current;
      const selectedIndex = approvalDecisions.indexOf(first.selectedDecision);
      return [
        {
          ...first,
          selectedDecision:
            approvalDecisions[clampIndex(selectedIndex + delta, approvalDecisions.length)] ??
            "deny",
        },
        ...rest,
      ];
    });
    return;
  }

  if (key.name === "e" && !key.ctrl && !key.meta) {
    setApprovalQueue((current) => {
      const [first, ...rest] = current;
      if (!first) return current;
      const pageCount = first.previewLayout.pageCount ?? 1;
      if (pageCount <= 1) return current;
      const page = Math.min(first.previewPage ?? 0, pageCount - 1);
      const nextPage = page + 1 >= pageCount ? 0 : page + 1;
      return [
        {
          ...first,
          previewPage: nextPage,
          previewFurthestPage: Math.max(first.previewFurthestPage ?? 0, nextPage),
        },
        ...rest,
      ];
    });
    return;
  }

  if (key.name === "return") {
    if (isAllowDecision(approval.selectedDecision) && !approvalPreviewFullySeen(approval)) {
      setStatus("Press e to read the rest of the request before allowing it.");
      return;
    }
    if (approval.selectedDecision === "deny_with_reason") {
      updateFirstApproval(setApprovalQueue, approval, (first) => ({ ...first, denyReason: { buffer: "" } }));
      setStatus("Type why you deny this, then press Enter. Esc goes back.");
      return;
    }
    resolveApproval(approval, approval.selectedDecision, setApprovalQueue, setStatus);
    return;
  }

  if (key.name === "escape") {
    resolveApproval(approval, "deny", setApprovalQueue, setStatus);
  }
}

function handleDenyReasonKey(
  key: KeyEvent,
  approval: ApprovalPrompt,
  buffer: string,
  setApprovalQueue: React.Dispatch<React.SetStateAction<ApprovalPrompt[]>>,
  setStatus: (status: string) => void,
): void {
  const setBuffer = (next: string) =>
    updateFirstApproval(setApprovalQueue, approval, (first) => ({ ...first, denyReason: { buffer: next } }));
  if (key.name === "return") {
    const reason = buffer.trim();
    if (!reason) {
      setStatus("Type a reason, or press Esc to go back to the choices.");
      return;
    }
    resolveApproval(approval, "deny_with_reason", setApprovalQueue, setStatus, reason);
    return;
  }
  if (key.name === "escape") {
    updateFirstApproval(setApprovalQueue, approval, (first) => ({ ...first, denyReason: undefined }));
    setStatus("Back to the approval choices.");
    return;
  }
  if (key.name === "backspace") {
    setBuffer([...buffer].slice(0, -1).join(""));
    return;
  }
  if (key.name === "u" && key.ctrl) {
    setBuffer("");
    return;
  }
  const character = printableKey(key);
  if (character) setBuffer(`${buffer}${character}`);
}

/** Replaces the head of the queue when it is still this approval (never a later one). */
function updateFirstApproval(
  setApprovalQueue: React.Dispatch<React.SetStateAction<ApprovalPrompt[]>>,
  approval: ApprovalPrompt,
  recipe: (first: ApprovalPrompt) => ApprovalPrompt,
): void {
  setApprovalQueue((current) => {
    const [first, ...rest] = current;
    if (!first || first.request !== approval.request) return current;
    return [recipe(first), ...rest];
  });
}

export function approvalDecisionLabel(decision: ApprovalDecision): string {
  if (decision === "allow_once") return "Allow once";
  if (decision === "allow_project") return "Always allow in this project";
  if (decision === "deny_with_reason") return "Deny and tell the agent why";
  return "Deny";
}

export function approvalRequestDescription(request: PermissionBrokerRequest): string {
  return stringField(asRecord(request.input), DESCRIPTION_INPUT_FIELD) ?? request.reason;
}

export function previewPermissionInput(input: unknown): string {
  const command = stringField(asRecord(input), COMMAND_INPUT_FIELD);
  if (command) return command;
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

export function approvalPermissionScopes(
  request: PermissionBrokerRequest,
): Array<{ kind: "exact" | "prefix"; text: string }> {
  const scopes: Array<{ kind: "exact" | "prefix"; text: string }> = [];
  for (const update of permissionUpdatesForApproval(request)) {
    if (update.type !== "addRules" || update.behavior !== "allow") continue;
    for (const rule of update.rules) {
      if (rule.toolName.toLowerCase() !== "bash") continue;
      const content = rule.ruleContent?.trim();
      if (!content) continue;
      scopes.push(
        content.endsWith(":*")
          ? { kind: "prefix", text: `${content.slice(0, -2)} …` }
          : { kind: "exact", text: content },
      );
    }
  }
  return scopes.slice(0, 5);
}

/**
 * The scope line as the panel draws it, cleaned like the preview and kept on one logical line. An
 * exact scope that is the whole command and would not fit on one row refers to the preview instead
 * of repeating it, so a long command's tail is only ever drawn by the paged, gated preview.
 */
export function approvalScopeLabel(
  scope: { kind: "exact" | "prefix"; text: string },
  request: PermissionBrokerRequest,
  rowWidth: number,
): string {
  const kind = scope.kind === "prefix" ? "Command prefix" : "Exact command only";
  const label = `${kind}: ${approvalPreviewText(scope.text).replace(/\n/gu, " ")}`;
  const command = ruleContentFromApprovalInput(request.input)?.trim();
  if (
    scope.kind === "exact" &&
    command !== undefined &&
    scope.text === command &&
    displayWidth(label) > rowWidth
  ) {
    return `${kind}: the whole command shown in this panel`;
  }
  return label;
}

function resolveApproval(
  approval: ApprovalPrompt,
  decision: ApprovalDecision,
  setApprovalQueue: React.Dispatch<React.SetStateAction<ApprovalPrompt[]>>,
  setStatus: (status: string) => void,
  reason?: string,
): void {
  approval.cleanup();
  approval.resolve(createApprovalResult(approval.request, decision, reason));
  setApprovalQueue((current) => current.filter((item) => item !== approval));
  setStatus(`Permission ${approvalStatusLabel(decision)} for ${approval.request.toolName}.`);
}

/** The broker result for a decision (shared with the screen-reader front end). */
export function createApprovalResult(
  request: PermissionBrokerRequest,
  decision: ApprovalDecision,
  denyReason?: string,
): PermissionBrokerResult {
  if (decision === "deny" || decision === "deny_with_reason") {
    // The user's words go to the agent as the refusal reason ("Deny and tell the agent why").
    const reason = decision === "deny_with_reason" ? denyReason?.trim() : undefined;
    return {
      decision: "deny",
      reason: reason || "Denied in TUI",
      resolvedAt: new Date(),
    };
  }

  return {
    decision: "allow",
    permissionUpdates:
      decision === "allow_project" ? permissionUpdatesForApproval(request) : undefined,
    reason: decision === "allow_project" ? "Approved for this project in TUI" : "Approved in TUI",
    resolvedAt: new Date(),
  };
}

function permissionUpdatesForApproval(request: PermissionBrokerRequest) {
  if (request.suggestedPermissionUpdates?.length) return request.suggestedPermissionUpdates;
  const permissionRuleContent = ruleContentFromApprovalInput(request.input);
  return [
    {
      behavior: "allow" as const,
      rules: [
        {
          toolName: request.toolName,
          ...(permissionRuleContent ? { ruleContent: permissionRuleContent } : {}),
        },
      ],
      type: "addRules" as const,
    },
  ];
}

function approvalStatusLabel(decision: ApprovalDecision): string {
  if (decision === "deny") return "denied";
  if (decision === "deny_with_reason") return "denied with your reason";
  return decision === "allow_project" ? "approved for this project" : "approved";
}

function ruleContentFromApprovalInput(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  const record = asRecord(input);
  for (const key of [COMMAND_INPUT_FIELD, "url", "file_path", "path", "pattern"]) {
    const value = stringField(record, key);
    if (value) return value;
  }
  return undefined;
}

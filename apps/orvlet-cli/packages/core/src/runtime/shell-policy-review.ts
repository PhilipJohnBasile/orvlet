// Runtime side of the shell policy review (specs/approval-reviewer.md, "Shell policy"). Reads the
// user-level switch and policy files on the machine where the agent runs (re-read when their
// modification time, size or inode change; a failed read is never cached and fails closed) and runs one review with the "Approval reviewer" role
// model, or the session model when the role is unset, without tools and with minimal reasoning.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  APPROVAL_REVIEWER_POLICY_PATH_SEGMENTS,
  APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS,
  DEFAULT_APPROVAL_REVIEWER_SETTINGS,
  SHELL_POLICY_REVIEW_QUERY_SOURCE,
  isShellPolicyReviewActive,
  parseApprovalReviewerPolicyText,
  parseApprovalReviewerSettingsText,
  resolveApprovalReviewerTimeoutMs,
  type ApprovalReviewerSettings,
} from "@orvlet/shared/approval-reviewer";
import {
  buildShellPolicyMessages,
  describeShellPolicyUnreadable,
  runShellPolicyReview,
} from "../permission/reviewer/shell-policy.js";
import type { ShellPolicyReviewPort } from "../tool/executor/types.js";
import { resolveUsableRoleSelection } from "./helpers/model-role.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";
import type { AgentRuntimeInternal } from "./internal.js";

const SHELL_POLICY_MAX_OUTPUT_TOKENS = 512;

export interface ShellPolicyState {
  settings: ApprovalReviewerSettings;
  /** The policy text when the file is valid; undefined otherwise. */
  policy?: string;
  active: boolean;
  /**
   * Set while the policy is (or may be) switched on but a file cannot be used: every shell command
   * then asks the user with this notice. Never cached.
   */
  unreadable?: string;
}

type ReadResult =
  | { readonly ok: true; readonly text: string | undefined }
  | { readonly ok: false; readonly error: string };

interface CachedText {
  key: string;
  text: string;
}

/** Reads a file; only successful reads are cached (keyed by modification time, size and inode). */
async function readCached(path: string, cache: { value?: CachedText }): Promise<ReadResult> {
  let key: string;
  try {
    const info = await stat(path);
    key = `${info.mtimeMs}:${info.size}:${info.ino}`;
  } catch (error) {
    cache.value = undefined;
    if (isMissing(error)) return { ok: true, text: undefined };
    return { ok: false, error: describeError(error) };
  }
  if (cache.value?.key === key) return { ok: true, text: cache.value.text };
  try {
    const text = await readFile(path, "utf8");
    cache.value = { key, text };
    return { ok: true, text };
  } catch (error) {
    cache.value = undefined;
    if (isMissing(error)) return { ok: true, text: undefined };
    return { ok: false, error: describeError(error) };
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code ? `the file could not be read: ${code}` : "the file could not be read";
}

/** A settings file Orvlet cannot parse still counts as "on" when it names the review switch. */
const SHELL_POLICY_ON_PATTERN = /"shellPolicy"\s*:\s*"review"/u;

/**
 * Reads the switch and the policy. The policy is applied only while the switch is on and the policy
 * has text; while it is (or may be) on and a file cannot be used, the state is `unreadable`.
 */
export class ShellPolicySettingsReader {
  private readonly settingsCache: { value?: CachedText } = {};
  private readonly policyCache: { value?: CachedText } = {};

  constructor(
    readonly settingsPath: string = join(homedir(), ...APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS),
    readonly policyPath: string = join(homedir(), ...APPROVAL_REVIEWER_POLICY_PATH_SEGMENTS),
  ) {}

  async read(): Promise<ShellPolicyState> {
    const [settingsRead, policyRead] = await Promise.all([
      readCached(this.settingsPath, this.settingsCache),
      readCached(this.policyPath, this.policyCache),
    ]);
    const parsedSettings = settingsRead.ok ? parseApprovalReviewerSettingsText(settingsRead.text) : undefined;
    const settings = parsedSettings?.ok ? parsedSettings.settings : DEFAULT_APPROVAL_REVIEWER_SETTINGS;
    const switchedOn = parsedSettings?.ok
      ? settings.shellPolicy === "review"
      : !settingsRead.ok || SHELL_POLICY_ON_PATTERN.test(settingsRead.text ?? "");
    if (!switchedOn) return { settings, active: false };
    if (!settingsRead.ok) {
      return { settings, active: false, unreadable: `${settingsRead.error} (${this.settingsPath})` };
    }
    if (parsedSettings && !parsedSettings.ok) {
      return { settings, active: false, unreadable: `${parsedSettings.error} (${this.settingsPath})` };
    }
    if (!policyRead.ok) return { settings, active: false, unreadable: policyRead.error };
    const parsedPolicy = parseApprovalReviewerPolicyText(policyRead.text);
    if (!parsedPolicy.ok) return { settings, active: false, unreadable: parsedPolicy.error };
    const policy = parsedPolicy.text || undefined;
    return {
      settings,
      ...(policy ? { policy } : {}),
      active: isShellPolicyReviewActive(settings, policy),
    };
  }
}

let defaultReader: ShellPolicySettingsReader | undefined;

export function defaultShellPolicySettingsReader(): ShellPolicySettingsReader {
  defaultReader ??= new ShellPolicySettingsReader();
  return defaultReader;
}

/** Why a private `!!` command asks instead of going to the shell policy model. */
export const SHELL_POLICY_PRIVATE_COMMAND_REASON =
  "This private command is never shown to the shell policy model, so you decide whether it runs.";

/** The port the tool executor calls before a shell command runs without a prompt. */
export function createRuntimeShellPolicyReview(
  runtime: AgentRuntimeInternal,
  reader: ShellPolicySettingsReader = defaultShellPolicySettingsReader(),
): ShellPolicyReviewPort {
  return async (request) => {
    const state = await reader.read();
    if (state.unreadable !== undefined) {
      return { kind: "ask", reason: describeShellPolicyUnreadable(state.unreadable, reader.policyPath) };
    }
    if (!state.active || !state.policy) return undefined;
    // A private `!!` command is never shown to a model: the user decides instead.
    if (runtime.privateShellCommandActive) return { kind: "ask", reason: SHELL_POLICY_PRIVATE_COMMAND_REASON };
    if (request.subject.kind === "ask") return { kind: "ask", reason: request.subject.reason };
    const policy = state.policy;
    const subject = request.subject.text;
    return runShellPolicyReview({
      timeoutMs: resolveApprovalReviewerTimeoutMs(state.settings),
      ...(request.signal ? { signal: request.signal } : {}),
      generate: async (abortSignal) => {
        const selection =
          resolveUsableRoleSelection(runtime, "approvalReviewer") ??
          runtime.getSessionModelSelection();
        if (!selection) throw new Error("No model is available for the shell policy reviewer");
        const goal = await readGoal(runtime);
        abortSignal.throwIfAborted();
        const result = await generateWorkspaceText.call(
          runtime,
          {
            selection,
            messages: buildShellPolicyMessages({
              policy,
              toolName: request.toolName,
              subject,
              workingDirectory: request.workingDirectory,
              ...(goal ? { goal } : {}),
            }),
            querySource: SHELL_POLICY_REVIEW_QUERY_SOURCE,
            maxOutputTokens: SHELL_POLICY_MAX_OUTPUT_TOKENS,
          },
          { abortSignal, traceContext: request.traceContext },
        );
        return result.text;
      },
    });
  };
}

async function readGoal(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  try {
    const target = await runtime.sessionStore?.readTarget?.({ sessionID: runtime.sessionId });
    return target?.objective?.trim() || undefined;
  } catch {
    return undefined;
  }
}

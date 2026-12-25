// Host side of the approval reviewer settings (specs/approval-reviewer.md): reads and writes the
// user-level file that the agent on this machine re-reads for every approval request.
// Asynchronous I/O only.

import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  APPROVAL_REVIEWER_POLICY_FILE_NAME,
  APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS,
  APPROVAL_REVIEWER_SETTINGS_VERSION,
  DEFAULT_APPROVAL_REVIEWER_SETTINGS,
  approvalReviewerSettingsUpdateSchema,
  parseApprovalReviewerPolicyText,
  parseApprovalReviewerSettingsText,
  serializeApprovalReviewerSettings,
  type ApprovalReviewerPolicyView,
  type ApprovalReviewerSettings,
  type ApprovalReviewerSettingsView,
} from "@orvlet/shared/approval-reviewer";
import { scanWorkspaceEnvironmentForReviewer } from "@orvlet/shared/node";
import { REVIEWER_DENIAL_LOG_FILE_NAME, parseReviewerDenialLog } from "@orvlet/shared/approval-reviewer-rules";
import { atomicWriteText } from "../fs/atomicFileUtils.js";

export interface ApprovalReviewerSettingsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute settings file path. */
  settingsPath?: string;
}

function resolveSettingsPath(options: ApprovalReviewerSettingsOptions): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  return join(home, ...APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS);
}

async function readSettings(
  filePath: string,
): Promise<{ settings: ApprovalReviewerSettings; error?: string }> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS };
    }
    return {
      settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS,
      error: `The approval reviewer settings file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseApprovalReviewerSettingsText(text);
  return parsed.ok
    ? { settings: parsed.settings }
    : { settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS, error: parsed.error };
}

async function readPolicy(filePath: string): Promise<ApprovalReviewerPolicyView> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { filePath, text: "" };
    return {
      filePath,
      text: "",
      error: `The shell policy file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseApprovalReviewerPolicyText(text);
  return parsed.ok ? { filePath, text: parsed.text } : { filePath, text: "", error: parsed.error };
}

export function createApprovalReviewerSettingsAccess(
  options: ApprovalReviewerSettingsOptions = {},
) {
  const filePath = resolveSettingsPath(options);
  // The policy lives next to the settings file (user level only; specs/approval-reviewer.md).
  const policyPath = join(dirname(filePath), APPROVAL_REVIEWER_POLICY_FILE_NAME);
  let writeQueue: Promise<unknown> = Promise.resolve();

  const denialLogPath = join(dirname(filePath), REVIEWER_DENIAL_LOG_FILE_NAME);

  async function view(): Promise<ApprovalReviewerSettingsView> {
    const [loaded, policy, denialText] = await Promise.all([
      readSettings(filePath),
      readPolicy(policyPath),
      readFile(denialLogPath, "utf8").catch(() => undefined),
    ]);
    return {
      filePath,
      settings: loaded.settings,
      ...(loaded.error ? { error: loaded.error } : {}),
      policy,
      recentDenials: parseReviewerDenialLog(denialText),
    };
  }

  return {
    get: view,
    scanEnvironment: scanWorkspaceEnvironmentForReviewer,

    async set(update: unknown): Promise<ApprovalReviewerSettingsView> {
      const parsed = approvalReviewerSettingsUpdateSchema.parse(update);
      const run = async (): Promise<ApprovalReviewerSettingsView> => {
        const loaded = await readSettings(filePath);
        if (loaded.error) {
          // Never replace a file the user can no longer read back; they fix or remove it first.
          throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        if (parsed.policyText !== undefined) {
          const policy = parseApprovalReviewerPolicyText(parsed.policyText);
          if (!policy.ok) throw new Error(policy.error);
          if (policy.text) await atomicWriteText(policyPath, `${policy.text}\n`);
          else await rm(policyPath, { force: true });
        }
        const shellPolicy = parsed.shellPolicy ?? loaded.settings.shellPolicy;
        const mergedEnvNotes: Record<string, string> = {
          ...loaded.settings.environmentNotesByWorkspace,
        };
        if (parsed.environmentNotesByWorkspace) {
          for (const [k, v] of Object.entries(parsed.environmentNotesByWorkspace)) {
            const trimmed = v.trim();
            if (trimmed) mergedEnvNotes[k] = trimmed;
            else delete mergedEnvNotes[k];
          }
        }
        const mergedDismissed: Record<string, boolean> = {
          ...loaded.settings.dismissedEnvironmentSetupByWorkspace,
          ...parsed.dismissedEnvironmentSetupByWorkspace,
        };
        for (const [k, v] of Object.entries(mergedDismissed)) {
          if (!v) delete mergedDismissed[k];
        }
        const next: ApprovalReviewerSettings = {
          version: APPROVAL_REVIEWER_SETTINGS_VERSION,
          mode: parsed.mode,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
          ...(shellPolicy && shellPolicy !== "off" ? { shellPolicy } : {}),
          ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
          ...(Object.keys(mergedEnvNotes).length > 0
            ? { environmentNotesByWorkspace: mergedEnvNotes }
            : {}),
          ...(Object.keys(mergedDismissed).length > 0
            ? { dismissedEnvironmentSetupByWorkspace: mergedDismissed }
            : {}),
          // Auto mode rules (row 1819): omitted keeps them, null resets every list to the defaults.
          ...(parsed.rules === undefined
            ? loaded.settings.rules
              ? { rules: loaded.settings.rules }
              : {}
            : parsed.rules !== null && Object.keys(parsed.rules).length > 0
              ? { rules: parsed.rules }
              : {}),
        };
        await atomicWriteText(filePath, serializeApprovalReviewerSettings(next));
        return view();
      };
      const result = writeQueue.then(run, run);
      writeQueue = result.catch(() => undefined);
      return result;
    },
  };
}

// The approval reviewer's user-level settings file (specs/approval-reviewer.md), kept apart from the
// orchestration in approval-reviewer.ts so readers such as the browser broker import no server types.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS,
  DEFAULT_APPROVAL_REVIEWER_SETTINGS,
  parseApprovalReviewerSettingsText,
  type ApprovalReviewerSettings,
} from "@orvlet/shared/approval-reviewer";

interface LoadedSettings {
  key: string;
  settings: ApprovalReviewerSettings;
  error?: string;
}

/** Re-reads the user-level settings file when its modification time, size or inode changes. */
export class ApprovalReviewerSettingsReader {
  private loaded?: LoadedSettings;

  constructor(readonly path: string = defaultApprovalReviewerSettingsPath()) {}

  async read(): Promise<{ settings: ApprovalReviewerSettings; error?: string }> {
    const info = await stat(this.path).catch(() => undefined);
    if (!info) {
      this.loaded = { key: "missing", settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS };
      return this.loaded;
    }
    const key = `${info.mtimeMs}:${info.size}:${info.ino}`;
    if (this.loaded?.key === key) return this.loaded;
    const text = await readFile(this.path, "utf8").catch(
      (error: unknown) => new Error(error instanceof Error ? error.message : String(error)),
    );
    if (text instanceof Error) {
      this.loaded = {
        key,
        settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS,
        error: `The approval reviewer settings file could not be read: ${text.message}`,
      };
      return this.loaded;
    }
    const parsed = parseApprovalReviewerSettingsText(text);
    this.loaded = parsed.ok
      ? { key, settings: parsed.settings }
      : { key, settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS, error: parsed.error };
    return this.loaded;
  }
}

export function defaultApprovalReviewerSettingsPath(home: string = homedir()): string {
  return join(home, ...APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS);
}


// Host-side workspace instructions hook (specs/project-environments.md, "Workspace instructions hook").
import { ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

/** The requesting agent client's workspace binding, as owned by the Host. */
export interface WorkspaceInstructionScope {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/**
 * One producer of per-workspace agent text. `id` is stable and appears in logs; `title` becomes the
 * block heading. Returning null, undefined or blank text contributes nothing.
 */
export interface WorkspaceInstructionContributor {
  readonly id: string;
  readonly title: string;
  contribute(scope: WorkspaceInstructionScope): Promise<string | null | undefined>;
}

export interface ComposeWorkspaceInstructionsOptions {
  maxChars?: number;
  contributorTimeoutMs?: number;
  logger?: Pick<ReturnType<typeof createServiceLogger>, "warn">;
}

export const WORKSPACE_INSTRUCTION_CONTRIBUTOR_TIMEOUT_MS = 2_000;
const TRUNCATION_MARKER = "\n[truncated]";

/** Removes control characters other than tab and newline, normalizes line endings and trims. */
export function sanitizeWorkspaceInstructionText(text: string): string {
  let result = "";
  for (const char of text.replace(/\r\n?/gu, "\n")) {
    const code = char.charCodeAt(0);
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) result += char;
  }
  return result.trim();
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Workspace instruction contributor timed out");
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs every contributor in parallel and joins their text in list order under `## <title>`
 * headings, bounded to `maxChars`. A contributor that fails or times out is skipped.
 */
export async function composeWorkspaceInstructions(
  contributors: readonly WorkspaceInstructionContributor[],
  scope: WorkspaceInstructionScope,
  options: ComposeWorkspaceInstructionsOptions = {},
): Promise<string | undefined> {
  const maxChars = Math.min(
    options.maxChars ?? ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS,
    ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS,
  );
  const timeoutMs = options.contributorTimeoutMs ?? WORKSPACE_INSTRUCTION_CONTRIBUTOR_TIMEOUT_MS;
  const logger = options.logger ?? createServiceLogger("workspace-instructions");

  const results = await Promise.allSettled(
    contributors.map((contributor) =>
      withTimeout(
        Promise.resolve().then(() => contributor.contribute(scope)),
        timeoutMs,
      ),
    ),
  );

  const blocks: string[] = [];
  results.forEach((result, index) => {
    const contributor = contributors[index]!;
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      // Only the contributor id and error class: messages may carry paths or workspace text.
      logger.warn(undefined, "Workspace instruction contributor failed; skipped", {
        contributorId: contributor.id,
        errorName: reason instanceof Error ? reason.name : typeof reason,
      });
      return;
    }
    const text = typeof result.value === "string" ? sanitizeWorkspaceInstructionText(result.value) : "";
    if (!text) return;
    const title = sanitizeWorkspaceInstructionText(contributor.title).replace(/\s+/gu, " ");
    blocks.push(`## ${title || contributor.id}\n${text}`);
  });

  let composed = "";
  for (const block of blocks) {
    const next = composed ? `${composed}\n\n${block}` : block;
    if (next.length <= maxChars) {
      composed = next;
      continue;
    }
    const room = maxChars - TRUNCATION_MARKER.length;
    if (room > (composed ? composed.length + 2 : 0)) {
      composed = `${next.slice(0, room).trimEnd()}${TRUNCATION_MARKER}`;
    }
    break;
  }
  return composed || undefined;
}

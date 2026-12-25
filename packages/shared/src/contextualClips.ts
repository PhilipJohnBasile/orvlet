/**
 * Contextual editor and terminal clips (snippets) model and parsing.
 * Supports project/language scope, trigger shortcuts, placeholder interpolation,
 * and explicit terminal execution boundaries (specs/contextual-clips.md).
 */

export type ClipScope = "global" | "project" | "terminal" | "editor";

export interface ContextualClip {
  id: string;
  title: string;
  content: string;
  scope: ClipScope;
  language?: string;
  trigger?: string;
  executeOnTerminalInsert?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContextualClipInput {
  title: string;
  content: string;
  scope?: ClipScope;
  language?: string;
  trigger?: string;
  executeOnTerminalInsert?: boolean;
}

export interface ClipPlaceholder {
  index: number;
  placeholder: string;
  fullMatch: string;
}

export const TID_CONTEXTUAL_CLIPS_DIALOG = "contextual-clips-dialog";
export const TID_CONTEXTUAL_CLIPS_SEARCH = "contextual-clips-search";
export const TID_CONTEXTUAL_CLIPS_ITEM = "contextual-clips-item";
export const TID_CONTEXTUAL_CLIPS_INSERT_BUTTON = "contextual-clips-insert-button";

/**
 * Built-in default clips covering terminal dev workflows and editor scaffolding.
 */
export const DEFAULT_CONTEXTUAL_CLIPS: ContextualClip[] = [
  {
    id: "clip-git-feature-branch",
    title: "Git: New Feature Branch",
    content: "git checkout -b feature/${1:feature-name}",
    scope: "terminal",
    language: "bash",
    trigger: "!gbf",
    executeOnTerminalInsert: false,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "clip-git-soft-undo",
    title: "Git: Undo Last Commit (Soft)",
    content: "git reset --soft HEAD~1",
    scope: "terminal",
    language: "bash",
    trigger: "!gundo",
    executeOnTerminalInsert: false,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "clip-docker-compose-up",
    title: "Docker: Compose Up Detached",
    content: "docker compose -f ${1:docker-compose.yml} up -d",
    scope: "terminal",
    language: "bash",
    trigger: "!dcup",
    executeOnTerminalInsert: false,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "clip-curl-post-json",
    title: "cURL: POST JSON Request",
    content: 'curl -s -X POST "${1:http://localhost:3000/api}" -H "Content-Type: application/json" -d \'${2:{"status": "ok"}}\'',
    scope: "global",
    language: "bash",
    trigger: "!curlpost",
    executeOnTerminalInsert: false,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "clip-ts-try-catch",
    title: "TS: Try-Catch with Error Logging",
    content: "try {\n  ${1:// perform operation}\n} catch (error) {\n  logger.error(\"${2:Operation failed}\", { error });\n  throw error;\n}",
    scope: "editor",
    language: "typescript",
    trigger: "!trysafe",
    executeOnTerminalInsert: false,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
];

/**
 * Extracts `${1:placeholder}` patterns from clip content string.
 */
export function parseClipPlaceholders(content: string): ClipPlaceholder[] {
  const regex = /\$\{(\d+):?([^}]*)\}/g;
  const placeholders: ClipPlaceholder[] = [];
  const seenIndices = new Set<number>();

  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const index = parseInt(match[1] ?? "0", 10);
    const placeholder = match[2] || `param${index}`;
    if (!seenIndices.has(index)) {
      seenIndices.add(index);
      placeholders.push({
        index,
        placeholder,
        fullMatch: match[0],
      });
    }
  }

  return placeholders.sort((a, b) => a.index - b.index);
}

/**
 * Replaces placeholders in clip content with user-supplied values,
 * or defaults to the placeholder name if no value is supplied.
 */
export function renderClipWithValues(
  content: string,
  values: Record<string, string> = {},
): string {
  return content.replace(/\$\{(\d+):?([^}]*)\}/g, (_match, indexStr, defaultText) => {
    const key = `param${indexStr}`;
    const directKey = defaultText || key;
    if (values[directKey] !== undefined) {
      return values[directKey];
    }
    if (values[key] !== undefined) {
      return values[key];
    }
    return defaultText || "";
  });
}

/**
 * Filters clips by text query, scope, and programming language.
 */
export function filterContextualClips(
  clips: ContextualClip[],
  query?: string,
  scope?: ClipScope,
  language?: string,
): ContextualClip[] {
  let result = clips;

  if (scope) {
    result = result.filter((c) => c.scope === scope || c.scope === "global");
  }

  if (language) {
    const langLower = language.toLowerCase();
    result = result.filter(
      (c) => !c.language || c.language.toLowerCase() === langLower,
    );
  }

  if (query && query.trim()) {
    const q = query.trim().toLowerCase();
    result = result.filter((c) => {
      return (
        c.title.toLowerCase().includes(q) ||
        c.content.toLowerCase().includes(q) ||
        (c.trigger && c.trigger.toLowerCase().includes(q)) ||
        (c.language && c.language.toLowerCase().includes(q))
      );
    });
  }

  return result;
}

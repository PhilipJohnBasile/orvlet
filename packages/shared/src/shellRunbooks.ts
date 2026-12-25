/**
 * Markdown shell workflows (runbooks) with `{{PARAMETER}}` placeholders
 * (specs/terminal-workbench.md, "Workflows"). Parsing and rendering only; a step reaches a
 * terminal only through an explicit Insert or Run in the interface. Pure.
 */

export interface ShellRunbookParameter {
  name: string;
  description?: string;
  defaultValue?: string;
}

export interface ShellRunbookBlock {
  id: string;
  language: string;
  code: string;
  parameters: string[];
}

export interface ShellRunbook {
  id: string;
  title: string;
  description: string;
  tags: string[];
  markdownContent: string;
  blocks: ShellRunbookBlock[];
  parameters: ShellRunbookParameter[];
}

export const TID_SHELL_RUNBOOKS_DIALOG = "shell-runbooks-dialog";
export const TID_SHELL_RUNBOOKS_SEARCH = "shell-runbooks-search";
export const TID_SHELL_RUNBOOKS_ITEM = "shell-runbooks-item";
export const TID_SHELL_RUNBOOKS_INSERT_BUTTON = "shell-runbooks-insert-button";

const PARAMETER_PATTERN = /\{\{([A-Z][A-Z0-9_]{0,63})\}\}/g;

/** `{{NAME}}` parameter names in order of first use. `${NAME}` is shell syntax and is not one. */
export function extractParameterNames(code: string): string[] {
  const names: string[] = [];
  for (const match of code.matchAll(PARAMETER_PATTERN)) {
    const name = match[1]!;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Replaces `{{NAME}}` with the value, else the default, else leaves the placeholder. */
export function renderParameterizedCode(
  code: string,
  paramValues: Record<string, string>,
  defaults: Record<string, string> = {},
): string {
  return code.replace(PARAMETER_PATTERN, (placeholder, name: string) => {
    const value = paramValues[name];
    if (value !== undefined && value !== "") return value;
    const fallback = defaults[name];
    return fallback !== undefined && fallback !== "" ? fallback : placeholder;
  });
}

/** Placeholders a rendered step still contains (a step with any cannot be inserted). */
export function unresolvedParameters(rendered: string): string[] {
  return extractParameterNames(rendered);
}

interface FrontMatter {
  title?: string;
  description?: string;
  tags: string[];
  parameters: ShellRunbookParameter[];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** A small front matter reader: `key: value`, `tags: [a, b]` and a `parameters:` map. */
function readFrontMatter(markdown: string): { frontMatter: FrontMatter; body: string } {
  const empty: FrontMatter = { tags: [], parameters: [] };
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(markdown.replace(/\r\n?/g, "\n"));
  if (!match) return { frontMatter: empty, body: markdown };
  const frontMatter: FrontMatter = { tags: [], parameters: [] };
  let inParameters = false;
  for (const line of match[1]!.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const nested = /^\s+([A-Z][A-Z0-9_]{0,63})\s*:\s*(.*)$/.exec(line);
    if (inParameters && nested) {
      const [description, defaultValue] = nested[2]!.split("|");
      frontMatter.parameters.push({
        name: nested[1]!,
        description: unquote(description ?? "") || undefined,
        defaultValue: unquote(defaultValue ?? ""),
      });
      continue;
    }
    const entry = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!entry) continue;
    inParameters = false;
    const key = entry[1]!.toLowerCase();
    const value = entry[2]!.trim();
    if (key === "title") frontMatter.title = unquote(value).slice(0, 200);
    else if (key === "description") frontMatter.description = unquote(value).slice(0, 1000);
    else if (key === "tags") {
      frontMatter.tags = value
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((tag) => unquote(tag).toLowerCase())
        .filter((tag) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(tag))
        .slice(0, 20);
    } else if (key === "parameters" && value === "") inParameters = true;
  }
  return { frontMatter, body: markdown.slice(match[0].length) };
}

/** Parses a Markdown workflow: front matter, first `#` heading, first paragraph, shell blocks. */
export function parseRunbookMarkdown(markdown: string, id = "runbook-custom", titleFallback = "Shell Runbook"): ShellRunbook {
  const { frontMatter, body } = readFrontMatter(markdown);
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const headingIndex = lines.findIndex((line) => line.trim().startsWith("# "));
  const heading = headingIndex >= 0 ? lines[headingIndex]!.trim().slice(2).trim() : "";
  let description = "";
  let inFence = false;
  for (const line of lines.slice(headingIndex + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) inFence = !inFence;
    if (inFence || !trimmed || trimmed.startsWith("#") || trimmed.startsWith("```")) {
      if (description) break;
      continue;
    }
    description = description ? `${description} ${trimmed}` : trimmed;
  }

  const blocks: ShellRunbookBlock[] = [];
  const blockPattern = /```(bash|sh|zsh|shell)[^\n]*\n([\s\S]*?)```/g;
  const order: string[] = [];
  for (const match of body.replace(/\r\n?/g, "\n").matchAll(blockPattern)) {
    const code = (match[2] ?? "").replace(/\n+$/, "");
    if (!code.trim()) continue;
    const parameters = extractParameterNames(code);
    for (const name of parameters) if (!order.includes(name)) order.push(name);
    blocks.push({ id: `${id}-block-${blocks.length}`, language: match[1] ?? "bash", code, parameters });
  }
  const declared = new Map(frontMatter.parameters.map((parameter) => [parameter.name, parameter]));
  const parameters: ShellRunbookParameter[] = order.map(
    (name) => declared.get(name) ?? { name, description: undefined, defaultValue: "" },
  );
  return {
    id,
    title: frontMatter.title || heading || titleFallback,
    description: frontMatter.description || description,
    tags: frontMatter.tags,
    markdownContent: markdown,
    blocks,
    parameters,
  };
}

/** Case-insensitive search over title, description, tags and commands. */
export function filterRunbooks<T extends ShellRunbook>(runbooks: readonly T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...runbooks];
  return runbooks.filter((runbook) => {
    const haystack = [runbook.title, runbook.description, runbook.tags.join(" "), ...runbook.blocks.map((block) => block.code)]
      .join("\n")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Built-in workflows (specs/terminal-workbench.md, "Workflows"). */
export const BUILTIN_SHELL_RUNBOOKS: ShellRunbook[] = [
  parseRunbookMarkdown(
    `---
tags: [diagnostics, ports]
parameters:
  PORT: Port to check | 3000
  DIRECTORY: Folder whose disk to show | .
---
# Dev Environment Healthcheck
Inspect tool versions, whether a port is in use, disk space and the working tree.

\`\`\`bash
node -v && git --version
\`\`\`

\`\`\`bash
lsof -i :{{PORT}} || echo "Port {{PORT}} is free"
\`\`\`

\`\`\`bash
df -h {{DIRECTORY}} && git status -s
\`\`\`
`,
    "builtin-healthcheck",
    "Dev Environment Healthcheck",
  ),
  parseRunbookMarkdown(
    `---
tags: [git, cleanup]
parameters:
  REMOTE: Remote name | origin
  BASE_BRANCH: Branch that others were merged into | main
---
# Git Branch Maintenance
Fetch and prune remote branches, then list local branches already merged.

\`\`\`bash
git fetch {{REMOTE}} --prune
\`\`\`

\`\`\`bash
git branch --merged {{BASE_BRANCH}}
\`\`\`
`,
    "builtin-git-maintenance",
    "Git Branch Maintenance",
  ),
  parseRunbookMarkdown(
    `---
tags: [docker, containers]
parameters:
  CONTAINER_NAME: Container name or id | web
  TAIL_LINES: Number of log lines | 50
---
# Container Inspection
Show a container's state and its recent log lines.

\`\`\`bash
docker inspect {{CONTAINER_NAME}} --format='Status: {{.State.Status}}, PID: {{.State.Pid}}'
\`\`\`

\`\`\`bash
docker logs --tail {{TAIL_LINES}} {{CONTAINER_NAME}}
\`\`\`
`,
    "builtin-container-inspect",
    "Container Inspection",
  ),
];

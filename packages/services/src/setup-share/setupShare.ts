// Share my setup (specs/share-my-setup.md, ledger row 1654): the user's chosen instructions,
// skills, MCP server definitions, hooks and permission rules become a plugin folder a teammate
// installs through the normal plugin content review and trust prompts. Secrets and transcripts
// never leave: secret-looking values are replaced by `${ENV}` placeholders, every text passes the
// shared secret redaction, and the plan lists every file for preview before anything is written.
import { constants } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { z } from "zod";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";

export interface SetupShareSelection {
  /** Plugin name: lowercase letters, digits and dashes. */
  name: string;
  description?: string;
  author?: string;
  instructions?: Array<{ name: string; content: string }>;
  skills?: Array<{ name: string; files: Array<{ path: string; content: string }> }>;
  mcpServers?: Record<string, unknown>;
  /** A hooks.json object: `{ hooks: { <Event>: [...] } }`. */
  hooks?: unknown;
  permissionRules?: { allow?: string[]; ask?: string[]; deny?: string[] };
}

export interface SetupShareFile {
  path: string;
  content: string;
  /** Secret values replaced or redacted in this file. */
  redactions: number;
}

export interface SetupSharePlan {
  name: string;
  files: SetupShareFile[];
  /** Where a secret was removed, e.g. `mcp:github env.GITHUB_TOKEN` (names only, never values). */
  removedSecrets: string[];
  /** Placeholders the teammate sets in their own environment. */
  placeholders: string[];
  /** Selected items left out, with the reason. */
  excluded: Array<{ item: string; reason: string }>;
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const SECRET_KEY = /(?:token|secret|password|passwd|api[-_]?key|apikey|auth|bearer|credential|private[-_]?key|session|cookie)/iu;
const TRANSCRIPT_PATH = /(?:\.jsonl$|(?:^|\/)(?:sessions?|transcripts?|history)\/)/iu;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 200;

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60) || "item";
}

function envName(...parts: string[]): string {
  return `ORVLET_SETUP_${parts.map((part) => part.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")).join("_")}`.replace(/_+/gu, "_");
}

function redactText(text: string): { text: string; count: number } {
  const result = redactSecretTextWithCount(text);
  return { text: result.text, count: result.redactions };
}

function safeRelativePath(path: string): string | null {
  if (!path || isAbsolute(path) || path.includes("\0")) return null;
  const normalized = normalize(path).split("\\").join("/");
  if (normalized.startsWith("../") || normalized === ".." || normalized.startsWith("/")) return null;
  return normalized;
}

/** MCP server definition with every secret-looking value replaced by a `${ENV}` placeholder. */
function stripServerSecrets(
  server: string,
  value: unknown,
  removed: string[],
  placeholders: Set<string>,
): { definition: Record<string, unknown>; count: number } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  let count = 0;
  for (const [key, field] of Object.entries(input)) {
    if ((key === "env" || key === "headers") && field && typeof field === "object" && !Array.isArray(field)) {
      const map: Record<string, string> = {};
      for (const [name, raw] of Object.entries(field as Record<string, unknown>)) {
        const text = typeof raw === "string" ? raw : String(raw);
        const placeholderOnly = /^\$\{[A-Z0-9_]+\}$/u.test(text);
        if (!placeholderOnly && (SECRET_KEY.test(name) || redactText(text).count > 0 || key === "headers")) {
          const placeholder = envName(server, name);
          map[name] = key === "headers" && /^bearer\s/iu.test(text) ? `Bearer \${${placeholder}}` : `\${${placeholder}}`;
          placeholders.add(placeholder);
          removed.push(`mcp:${server} ${key}.${name}`);
          count += 1;
        } else {
          map[name] = text;
        }
      }
      output[key] = map;
    } else if (key === "args" && Array.isArray(field)) {
      output.args = field.map((arg, index) => {
        const text = String(arg);
        const flag = /^(--?[A-Za-z0-9-]*(?:token|key|secret|password)[A-Za-z0-9-]*)=(.+)$/iu.exec(text);
        const previous = String(field[index - 1] ?? "");
        if (flag) {
          const placeholder = envName(server, flag[1] ?? "arg");
          placeholders.add(placeholder);
          removed.push(`mcp:${server} args[${index}]`);
          count += 1;
          return `${flag[1]}=\${${placeholder}}`;
        }
        if (/^--?[A-Za-z0-9-]*(?:token|key|secret|password)[A-Za-z0-9-]*$/iu.test(previous) || redactText(text).count > 0) {
          const placeholder = envName(server, previous.replace(/^-+/u, "") || `arg${index}`);
          placeholders.add(placeholder);
          removed.push(`mcp:${server} args[${index}]`);
          count += 1;
          return `\${${placeholder}}`;
        }
        return text;
      });
    } else if (key === "url" && typeof field === "string") {
      try {
        const url = new URL(field);
        let changed = false;
        if (url.username || url.password) {
          url.username = "";
          url.password = "";
          changed = true;
        }
        for (const name of url.searchParams.keys()) {
          if (SECRET_KEY.test(name)) {
            const placeholder = envName(server, name);
            placeholders.add(placeholder);
            url.searchParams.set(name, `\${${placeholder}}`);
            changed = true;
          }
        }
        if (changed) {
          removed.push(`mcp:${server} url`);
          count += 1;
        }
        output.url = decodeURIComponent(url.toString());
      } catch {
        output.url = redactText(field).text;
      }
    } else if (SECRET_KEY.test(key) && typeof field === "string") {
      const placeholder = envName(server, key);
      placeholders.add(placeholder);
      removed.push(`mcp:${server} ${key}`);
      output[key] = `\${${placeholder}}`;
      count += 1;
    } else {
      output[key] = typeof field === "string" ? redactText(field).text : field;
    }
  }
  return { definition: output, count };
}

function hookCommandsRedacted(hooks: unknown): { value: unknown; count: number } {
  let count = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const result = redactText(node);
      count += result.count;
      return result.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, value]) => [key, walk(value)]));
    }
    return node;
  };
  return { value: walk(hooks), count };
}

function walkthrough(plan: Omit<SetupSharePlan, "files">, selection: SetupShareSelection, rules: SetupShareSelection["permissionRules"]): string {
  const lines = [
    `# ${selection.name}: shared Orvlet setup`,
    "",
    selection.description?.trim() || "A teammate's Orvlet setup, exported with Share my setup.",
    "",
    "## Install",
    "",
    "1. In Orvlet, open Settings → Plugins, add this folder as a plugin source (its path), and install the plugin it lists.",
    "2. Review the content report and the hook and MCP server prompts before you install. Installing grants no tool or MCP permission.",
  ];
  if (plan.placeholders.length > 0) {
    lines.push(
      "3. Set your own values for these environment variables before starting the MCP servers (secrets were not exported):",
      "",
      ...plan.placeholders.map((name) => `   - \`${name}\``),
    );
  }
  lines.push("", "## What is included", "");
  if (selection.instructions?.length) lines.push(`- Instructions: ${selection.instructions.map((item) => item.name).join(", ")} (in \`setup/instructions/\`)`);
  if (selection.skills?.length) lines.push(`- Skills: ${selection.skills.map((skill) => skill.name).join(", ")}`);
  if (selection.mcpServers && Object.keys(selection.mcpServers).length) lines.push(`- MCP servers: ${Object.keys(selection.mcpServers).join(", ")}`);
  if (selection.hooks) lines.push("- Hooks: `hooks/hooks.json`");
  if (rules && (rules.allow?.length || rules.ask?.length || rules.deny?.length)) {
    lines.push(
      "- Permission rules (proposed, not applied): `setup/permission-rules.json`. Orvlet shows them for review; you choose which to add.",
    );
  }
  if (plan.excluded.length > 0) {
    lines.push("", "## Left out", "", ...plan.excluded.map((entry) => `- ${entry.item}: ${entry.reason}`));
  }
  lines.push("", "Transcripts, task history, credentials and other secrets are never part of a shared setup.", "");
  return lines.join("\n");
}

/** Builds the full file list for preview; nothing is written. */
export function planSetupShareExport(selection: SetupShareSelection): SetupSharePlan {
  if (!PLUGIN_NAME.test(selection.name)) throw new Error("The setup name must use lowercase letters, digits and dashes");
  const files: SetupShareFile[] = [];
  const removedSecrets: string[] = [];
  const placeholders = new Set<string>();
  const excluded: SetupSharePlan["excluded"] = [];
  const add = (path: string, raw: string, extra = 0, preRedacted = false) => {
    const redacted = preRedacted ? { text: raw, count: 0 } : redactText(raw);
    if (Buffer.byteLength(redacted.text) > MAX_FILE_BYTES) {
      excluded.push({ item: path, reason: "larger than 256 KiB" });
      return;
    }
    if (files.length >= MAX_FILES) {
      excluded.push({ item: path, reason: "more than 200 files" });
      return;
    }
    if (redacted.count > 0) removedSecrets.push(`${path} (${redacted.count} redacted)`);
    files.push({ path, content: redacted.text, redactions: redacted.count + extra });
  };

  for (const instruction of selection.instructions ?? []) {
    add(`setup/instructions/${slug(instruction.name)}.md`, instruction.content);
  }
  for (const skill of selection.skills ?? []) {
    const skillSlug = slug(skill.name);
    if (!skill.files.some((file) => file.path === "SKILL.md")) {
      excluded.push({ item: `skill ${skill.name}`, reason: "has no SKILL.md" });
      continue;
    }
    for (const file of skill.files) {
      const relative = safeRelativePath(file.path);
      if (!relative) {
        excluded.push({ item: `skill ${skill.name}: ${file.path}`, reason: "path leaves the skill folder" });
      } else if (TRANSCRIPT_PATH.test(relative)) {
        excluded.push({ item: `skill ${skill.name}: ${file.path}`, reason: "looks like a transcript or history file" });
      } else {
        add(`skills/${skillSlug}/${relative}`, file.content);
      }
    }
  }
  const servers: Record<string, unknown> = {};
  let serverRedactions = 0;
  for (const [name, value] of Object.entries(selection.mcpServers ?? {})) {
    const stripped = stripServerSecrets(name, value, removedSecrets, placeholders);
    if (!stripped) {
      excluded.push({ item: `MCP server ${name}`, reason: "not a server definition" });
      continue;
    }
    servers[name] = stripped.definition;
    serverRedactions += stripped.count;
  }
  if (Object.keys(servers).length > 0) {
    add(".mcp.json", `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, serverRedactions, true);
  }
  if (selection.hooks !== undefined) {
    const hooks = hookCommandsRedacted(selection.hooks);
    add("hooks/hooks.json", `${JSON.stringify(hooks.value, null, 2)}\n`, hooks.count);
  }
  const rules = selection.permissionRules;
  if (rules && (rules.allow?.length || rules.ask?.length || rules.deny?.length)) {
    add(
      "setup/permission-rules.json",
      `${JSON.stringify({ version: 1, allow: rules.allow ?? [], ask: rules.ask ?? [], deny: rules.deny ?? [] }, null, 2)}\n`,
    );
  }
  add(
    ".orvlet-plugin/plugin.json",
    `${JSON.stringify(
      {
        name: selection.name,
        version: "1.0.0",
        description: selection.description?.trim() || "Shared Orvlet setup",
        ...(selection.author?.trim() ? { author: { name: selection.author.trim() } } : {}),
      },
      null,
      2,
    )}\n`,
  );
  // A one-plugin catalog at the root, so the folder can be added as a local plugin source as is.
  add(
    "marketplace.json",
    `${JSON.stringify({ name: `${selection.name}-setup`, plugins: [{ name: selection.name, source: ".", description: selection.description?.trim() || "Shared Orvlet setup" }] }, null, 2)}\n`,
  );
  const partial = { name: selection.name, removedSecrets, placeholders: [...placeholders].sort(), excluded };
  add("README.md", walkthrough(partial, selection, rules));
  return { ...partial, files };
}

/** Writes a previewed plan into a new folder under `destination`; never overwrites anything. */
export async function writeSetupShareExport(plan: SetupSharePlan, destination: string): Promise<{ folder: string }> {
  const parent = resolve(destination);
  const info = await lstat(parent);
  if (!info.isDirectory()) throw new Error("The destination is not a folder");
  let folder = join(parent, `${plan.name}-setup`);
  for (let attempt = 2; ; attempt += 1) {
    try {
      await mkdir(folder, { recursive: false, mode: 0o755 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 99) throw error;
      folder = join(parent, `${plan.name}-setup-${attempt}`);
    }
  }
  for (const file of plan.files) {
    const relative = safeRelativePath(file.path);
    if (!relative) throw new Error(`Refusing a file outside the export: ${file.path}`);
    const target = join(folder, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, { flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode: 0o644 });
  }
  return { folder };
}

const permissionRulesSchema = z
  .object({
    version: z.literal(1),
    allow: z.array(z.string().max(500)).max(200),
    ask: z.array(z.string().max(500)).max(200),
    deny: z.array(z.string().max(500)).max(200),
  })
  .strict();

/** The proposed permission rules of an imported setup, for the teammate to review; null if none. */
export async function readSharedSetupPermissionRules(pluginRoot: string) {
  let raw: string;
  try {
    raw = await readFile(join(pluginRoot, "setup", "permission-rules.json"), "utf8");
  } catch {
    return null;
  }
  const parsed = permissionRulesSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error("The shared permission rules are not valid");
  return parsed.data;
}

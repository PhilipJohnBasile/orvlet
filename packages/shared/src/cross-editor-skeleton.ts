/**
 * Orvlet extension skeletons from foreign command declarations (row 1611,
 * specs/cross-editor-executable-translation.md, "Class 1: generated Orvlet extension skeleton").
 * Pure: reads a VS Code/Cursor `package.json`, a JetBrains `plugin.xml` or a Nova
 * `extension.json` as data and returns NEW Orvlet-format extension source that registers one
 * slash command per declared command, each with a handler that fails with "Not implemented".
 * No foreign code is read, copied, converted or run: only declared command ids and titles are
 * used, as names. Nothing is written, installed or enabled here; the caller shows the source for
 * review and saves it only where the user chooses.
 */
import { parseCrossEditorJson } from "./cross-editor-translation-core.js";

export type SkeletonManifestKind = "vscode-manifest" | "jetbrains-manifest" | "nova-manifest";

export const SKELETON_MAX_COMMANDS = 100;
const NAME_MAX_CHARS = 48;
const TITLE_MAX_CHARS = 200;
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export interface SkeletonCommand {
  /** The declared foreign command/action id, verbatim. */
  from: string;
  /** The Orvlet slash-command name (`/<name>`). */
  name: string;
  /** Description used for the Orvlet command (the declared title, else the id). */
  description: string;
}

export interface SkeletonSkipped {
  from: string;
  reason: string;
}

export interface SkeletonProvenance {
  ecosystem: string;
  extensionLabel?: string;
  version?: string;
  publisher?: string;
  /** Verbatim declared license; absent when the source does not state one (never invented). */
  license?: string;
}

export interface OrvletExtensionSkeleton {
  /** The Orvlet extension name (`[a-z0-9][a-z0-9_-]{0,47}`); the file is `<name>.ts`. */
  extensionName: string;
  fileName: string;
  source: string;
  commands: SkeletonCommand[];
  skipped: SkeletonSkipped[];
  notes: string[];
  provenance: SkeletonProvenance;
}

export type SkeletonResult =
  | { ok: true; skeleton: OrvletExtensionSkeleton }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** `Acme.Do Thing!` → `acme-do-thing`; empty when nothing usable is left. */
export function toOrvletName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^[-_]+/u, "")
    .slice(0, NAME_MAX_CHARS)
    .replace(/[-_]+$/u, "");
  return NAME_PATTERN.test(slug) ? slug : "";
}

/** One line of comment-safe text: no control characters, no line/paragraph separators. */
function commentSafe(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

interface DeclaredCommand {
  from: string;
  title?: string;
}

function vscodeCommands(value: Record<string, unknown>): DeclaredCommand[] {
  const contributes = isRecord(value.contributes) ? value.contributes : {};
  const declared = Array.isArray(contributes.commands) ? contributes.commands : [];
  return declared.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const from = stringOf(entry.command);
    if (!from) return [];
    const title = stringOf(entry.title);
    const category = stringOf(entry.category);
    return [{ from, ...(title ? { title: category ? `${category}: ${title}` : title } : {}) }];
  });
}

function novaCommands(value: Record<string, unknown>): DeclaredCommand[] {
  // Nova declares `commands` as { extensions: [...], editor: [...], text: [...] }; an older or
  // hand-written manifest may use a plain array. Both are read as data.
  const groups = Array.isArray(value.commands)
    ? [value.commands]
    : isRecord(value.commands)
      ? Object.keys(value.commands)
          .sort()
          .map((key) => (value.commands as Record<string, unknown>)[key])
          .filter(Array.isArray)
      : [];
  return groups.flatMap((group: unknown[]) =>
    group.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const from = stringOf(entry.command);
      if (!from) return [];
      const title = stringOf(entry.title);
      return [{ from, ...(title ? { title } : {}) }];
    }),
  );
}

function jetbrainsActions(text: string): DeclaredCommand[] {
  const xml = text.replace(/<!--[\s\S]*?-->/gu, " ");
  const actions: DeclaredCommand[] = [];
  for (const match of xml.matchAll(/<action\b([^>]*)>/gu)) {
    const attributes = match[1] ?? "";
    const id = /\bid="([^"]*)"/u.exec(attributes)?.[1];
    if (!id?.trim()) continue;
    const title = /\btext="([^"]*)"/u.exec(attributes)?.[1];
    actions.push({
      from: decodeXmlEntities(id.trim()),
      ...(title?.trim() ? { title: decodeXmlEntities(title.trim()) } : {}),
    });
  }
  return actions;
}

function xmlText(xml: string, tag: string): string | undefined {
  const value = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "u").exec(xml)?.[1]?.trim();
  return value ? decodeXmlEntities(value) : undefined;
}

const ECOSYSTEM_LABELS: Record<SkeletonManifestKind, string> = {
  "vscode-manifest": "VS Code / Cursor extension manifest",
  "jetbrains-manifest": "JetBrains plugin descriptor",
  "nova-manifest": "Nova extension manifest",
};

function readDeclarations(
  kind: SkeletonManifestKind,
  text: string,
): { ok: true; commands: DeclaredCommand[]; provenance: SkeletonProvenance; baseName?: string } | { ok: false; error: string } {
  const ecosystem = ECOSYSTEM_LABELS[kind];
  if (kind === "jetbrains-manifest") {
    if (!/<idea-plugin[\s>]/u.test(text))
      return { ok: false, error: "The document has no <idea-plugin> root." };
    const name = xmlText(text, "name");
    const id = xmlText(text, "id");
    const version = xmlText(text, "version");
    const vendor = xmlText(text, "vendor");
    return {
      ok: true,
      commands: jetbrainsActions(text),
      provenance: {
        ecosystem,
        ...((name ?? id) ? { extensionLabel: name ?? id } : {}),
        ...(version ? { version } : {}),
        ...(vendor ? { publisher: vendor } : {}),
      },
      ...((id ?? name) ? { baseName: (id ?? name)! } : {}),
    };
  }
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok || !isRecord(parsed.value))
    return { ok: false, error: "The manifest is not a JSON object." };
  const value = parsed.value;
  const label =
    kind === "vscode-manifest"
      ? (stringOf(value.displayName) ?? stringOf(value.name))
      : (stringOf(value.name) ?? stringOf(value.identifier));
  const publisher =
    kind === "vscode-manifest" ? stringOf(value.publisher) : stringOf(value.organization);
  const version = stringOf(value.version);
  const license = stringOf(value.license);
  const baseName = kind === "vscode-manifest" ? stringOf(value.name) : stringOf(value.identifier);
  return {
    ok: true,
    commands: kind === "vscode-manifest" ? vscodeCommands(value) : novaCommands(value),
    provenance: {
      ecosystem,
      ...(label ? { extensionLabel: label } : {}),
      ...(version ? { version } : {}),
      ...(publisher ? { publisher } : {}),
      ...(license ? { license } : {}),
    },
    ...(baseName ? { baseName } : {}),
  };
}

/**
 * Builds the skeleton for one manifest the user picked. Returns an error when the manifest
 * cannot be read or declares no command with a usable name; never throws.
 */
export function generateOrvletExtensionSkeleton(
  kind: SkeletonManifestKind,
  text: string,
): SkeletonResult {
  const read = readDeclarations(kind, text);
  if (!read.ok) return read;
  const { provenance } = read;
  const notes: string[] = [];
  const skipped: SkeletonSkipped[] = [];
  const commands: SkeletonCommand[] = [];
  const used = new Set<string>();
  const seenFrom = new Set<string>();
  for (const declared of read.commands) {
    if (seenFrom.has(declared.from)) {
      skipped.push({ from: declared.from, reason: "Declared more than once; one command is generated." });
      continue;
    }
    seenFrom.add(declared.from);
    if (commands.length >= SKELETON_MAX_COMMANDS) {
      skipped.push({
        from: declared.from,
        reason: `More than ${SKELETON_MAX_COMMANDS} commands; the rest are listed, not generated.`,
      });
      continue;
    }
    const base = toOrvletName(declared.from);
    if (!base) {
      skipped.push({ from: declared.from, reason: "No usable Orvlet command name can be derived from this id." });
      continue;
    }
    let name = base;
    for (let suffix = 2; used.has(name); suffix += 1) {
      const tail = `-${suffix}`;
      name = `${base.slice(0, NAME_MAX_CHARS - tail.length)}${tail}`;
    }
    used.add(name);
    let description = declared.title ?? declared.from;
    if (/^%[^%]+%$/u.test(description)) {
      notes.push(
        `${declared.from}: the title is a localization key (${description}); translation files are not read, so the command id is used.`,
      );
      description = declared.from;
    }
    commands.push({
      from: declared.from,
      name,
      description: commentSafe(description).slice(0, TITLE_MAX_CHARS) || declared.from,
    });
  }
  if (commands.length === 0)
    return {
      ok: false,
      error:
        read.commands.length === 0
          ? "The manifest declares no commands, so there is nothing to generate."
          : "No declared command has a usable Orvlet command name.",
    };
  const extensionName = toOrvletName(read.baseName ?? "") || "translated-extension";
  const fileName = `${extensionName}.ts`;
  const license = provenance.license
    ? `Source license as declared: ${commentSafe(provenance.license)}.`
    : "Source license: not stated in the source.";
  const sourceLine = [
    provenance.extensionLabel ? `"${commentSafe(provenance.extensionLabel)}"` : "an unnamed extension",
    provenance.version ? `version ${commentSafe(provenance.version)}` : undefined,
    provenance.publisher ? `by ${commentSafe(provenance.publisher)}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const lines: string[] = [
    "// Orvlet extension skeleton, generated by Orvlet's cross-editor import.",
    `// From the declared commands of ${sourceLine} (${provenance.ecosystem}).`,
    `// ${license}`,
    "//",
    "// This file contains no code from that extension. Only the declared command ids and titles",
    "// were copied, as names for handlers you write. Orvlet did not run, convert or install the",
    "// original extension. Every command below fails with \"Not implemented\" until you replace",
    "// its handler. Saved in a project's .orvlet/extensions folder it stays off until you enable",
    "// it in Settings -> Extensions (pinned to this file's hash); see docs/extensions.md.",
    "//",
    "// Command mapping:",
    ...commands.map((command) => `//   /${command.name}  <-  ${commentSafe(command.from)}`),
    "",
    "function notImplemented(source: string): never {",
    "  throw new Error(`Not implemented: write this handler (generated from ${source}).`);",
    "}",
    "",
    "export default function (orvlet: any) {",
  ];
  for (const command of commands) {
    lines.push(
      `  orvlet.registerCommand(${JSON.stringify(command.name)}, {`,
      `    description: ${JSON.stringify(command.description)},`,
      `    handler: () => notImplemented(${JSON.stringify(command.from)}),`,
      "  });",
    );
  }
  lines.push("}", "");
  return {
    ok: true,
    skeleton: {
      extensionName,
      fileName,
      source: lines.join("\n"),
      commands,
      skipped,
      notes,
      provenance,
    },
  };
}

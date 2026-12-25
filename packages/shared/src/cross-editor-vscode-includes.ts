import {
  VS_CODE_THEME_MAX_BYTES,
  isRecord,
  parseCrossEditorJson,
  stringField,
  type CrossEditorThemeReport,
  type VsCodeThemeProvenanceInput,
} from "./cross-editor-translation-core.js";

const MAX_INCLUDES = 8;

/** Resolve only names in the caller's virtual package root. No file-system paths or URLs. */
function resolvePath(path: string, from = ""): string | undefined {
  if (!path || path.startsWith("/") || /[\\:%?#\x00-\x1f\x7f]/u.test(path)) return undefined;
  const parts = from.split("/").slice(0, -1);
  for (const segment of path.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

/** Oldest base first, then the entry file. A refused include leaves the valid layers usable. */
export function vsCodeThemeLayers(
  entry: Record<string, unknown>,
  input: VsCodeThemeProvenanceInput,
  report: CrossEditorThemeReport,
): Record<string, unknown>[] {
  const { packageFiles, loadPackageFile, entryPath } = input;
  const layers = [entry];
  let path = resolvePath(entryPath ?? input.fileLabel ?? "");
  const visited = new Set(path ? [path] : []);
  const refuse = (detail: string, include: string) => {
    report.unsupported.push({ kind: "include", status: "unsupported", detail, items: [include.slice(0, 160)] });
  };
  for (;;) {
    const include = stringField(layers.at(-1)!, "include");
    if (!include) break;
    const next = resolvePath(include, path);
    if (!next || (entryPath !== undefined && !path)) {
      refuse("The include path must resolve inside the theme package.", include);
      break;
    }
    if (!packageFiles && !loadPackageFile) {
      refuse("The include needs local package files. Only the selected file's colors are available.", include);
      break;
    }
    if (visited.has(next) || layers.length > MAX_INCLUDES) {
      refuse(visited.has(next) ? "The theme includes form a cycle." : "The theme exceeds eight nested includes.", include);
      break;
    }
    let text: string | undefined;
    try {
      text = packageFiles?.get(next) ?? loadPackageFile?.(next);
    } catch {
      // The caller's local source was unavailable.
    }
    if (typeof text !== "string") {
      refuse("The included theme file is unavailable in the local package.", include);
      break;
    }
    if (new TextEncoder().encode(text).byteLength > VS_CODE_THEME_MAX_BYTES) {
      refuse("The included theme exceeds 256 KiB.", include);
      break;
    }
    const parsed = parseCrossEditorJson(text);
    if (!parsed.ok || !isRecord(parsed.value)) {
      refuse("The included file is not a valid VS Code theme object.", include);
      break;
    }
    report.notes.push(`Inherited colors from ${next.slice(0, 160)}.`);
    visited.add(next);
    layers.push(parsed.value);
    path = next;
  }
  return layers.reverse();
}

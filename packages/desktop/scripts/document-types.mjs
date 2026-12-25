// Open any file with Orvlet (specs/dock-file-drop.md): the packaged Info.plist declares three more
// document types, all Viewer with rank Alternate so Orvlet does not take the default from an
// installed app that claims a type. Launch Services cannot list an app in Open With without also
// making it eligible as the fallback default for types no other installed app claims (rank or role
// None removes the listing too), so for those a double-click opens Orvlet with the file attached to
// an unsent draft.
// "Any file or folder" (`public.item`, `public.folder`) is a Launch Services wildcard claim: the Dock
// icon accepts any dropped file or folder and Open With ▸ Other… can pick Orvlet, but Launch Services
// leaves wildcard claims out of Finder's Open With list for files. It must not claim `public.data`:
// a launched app claiming exactly `public.data` is listed for every extensionless file, including
// `.env`, `.netrc` and `.npmrc`. "Documents" claims explicit content families so Open With names
// Orvlet for ordinary files, and "Data, notebook and model files" claims extensions that macOS types
// only dynamically (`dyn.…`), as plain `public.data` or outside those families, which no
// content-type claim can name. electron-builder's `fileAssociations` cannot express content types,
// so the entries are added to the packed Info.plist in `afterPack`, before signing.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OPEN_ANY_FILE_TYPE_NAME = "Any file or folder";
export const OPEN_DOCUMENTS_TYPE_NAME = "Documents";
export const OPEN_DATA_FILES_TYPE_NAME = "Data, notebook and model files";

export const OPEN_ANY_FILE_DOCUMENT_TYPE = Object.freeze({
  CFBundleTypeName: OPEN_ANY_FILE_TYPE_NAME,
  CFBundleTypeRole: "Viewer",
  LSHandlerRank: "Alternate",
  LSItemContentTypes: Object.freeze(["public.item", "public.folder"]),
});

/**
 * Non-wildcard content families (Launch Services lists these in Finder's Open With). Each one is a
 * parent type, so conforming types (public.json → public.text, public.png → public.image, …) match.
 */
export const OPEN_DOCUMENTS_CONTENT_TYPES = Object.freeze([
  "public.text",
  "public.image",
  "public.audiovisual-content",
  "com.adobe.pdf",
  "public.composite-content",
  "public.spreadsheet",
  "public.presentation",
  "org.openxmlformats.wordprocessingml.document",
  "com.microsoft.word.doc",
  "public.archive",
  "public.message",
  "public.contact",
  "public.calendar-event",
  "public.font",
  "public.3d-content",
]);

export const OPEN_DOCUMENTS_DOCUMENT_TYPE = Object.freeze({
  CFBundleTypeName: OPEN_DOCUMENTS_TYPE_NAME,
  CFBundleTypeRole: "Viewer",
  LSHandlerRank: "Alternate",
  LSItemContentTypes: OPEN_DOCUMENTS_CONTENT_TYPES,
});

/**
 * Secret-bearing extensions that no open-with entry may claim, so Open With never suggests them
 * (they still open by a Dock drop or Open With ▸ Other…).
 */
export const SECRET_BEARING_EXTENSIONS = Object.freeze([
  "env",
  "pem",
  "p12",
  "pfx",
  "cer",
  "crt",
  "der",
  "key",
  "pub",
  "csr",
  "ppk",
  "jks",
  "keystore",
  "kdbx",
  "gpg",
  "asc",
  "age",
  "sig",
  "ovpn",
  "mobileprovision",
  "netrc",
  "npmrc",
]);

/**
 * Claims no open-with entry may make: `public.data` exactly (lists every extensionless file, such as
 * `.env`, once the app has been launched), the wildcard extension `*`, and secret-bearing extensions.
 */
export const FORBIDDEN_OPEN_WITH_CONTENT_TYPES = Object.freeze(["public.data"]);
export const FORBIDDEN_OPEN_WITH_EXTENSIONS = Object.freeze(["*", ...SECRET_BEARING_EXTENSIONS]);

/**
 * Lower-case extensions that macOS 27 types dynamically, only as `public.data` or outside the
 * families above, so those families cannot reach them. Never `*`, never executables or binary
 * libraries, never a secret-bearing extension.
 */
export const OPEN_DATA_FILE_EXTENSIONS = Object.freeze([
  // Notebooks and data
  "ipynb",
  "jsonl",
  "sqlite",
  "sqlite3",
  "db",
  "duckdb",
  "parquet",
  "arrow",
  "feather",
  "avro",
  "orc",
  "npy",
  "npz",
  "pickle",
  "h5",
  "hdf5",
  "nc",
  // Model weights
  "safetensors",
  "gguf",
  "onnx",
  "pt",
  "pth",
  "ckpt",
  "tflite",
  "mlmodel",
  "wasm",
  // Text formats macOS leaves untyped
  "graphql",
  "gql",
  "prisma",
  "hcl",
  "tf",
  "lock",
  "dockerfile",
  "mdx",
  "rst",
  "tex",
  "bib",
  "org",
  "mermaid",
  "mmd",
  "puml",
  "gv",
  "har",
  "kml",
  // CAD and diagrams
  "step",
  "stp",
  "3mf",
  "dxf",
  "drawio",
  "excalidraw",
  "vsdx",
  // Archives, source code, data, subtitles, video and e-books outside the families (row 762 g1)
  "rar",
  "zst",
  "kt",
  "kts",
  "scala",
  "clj",
  "hs",
  "ml",
  "erl",
  "exs",
  "jl",
  "nim",
  "sol",
  "astro",
  "cjs",
  "cts",
  "gradle",
  "bzl",
  "bazel",
  "nix",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "psql",
  "json5",
  "jsonc",
  "properties",
  "plist",
  "rmd",
  "qmd",
  "srt",
  "mkv",
  "mobi",
]);

/** An extension claim: Launch Services ignores CFBundleTypeExtensions on an entry with content types. */
export const OPEN_DATA_FILES_DOCUMENT_TYPE = Object.freeze({
  CFBundleTypeName: OPEN_DATA_FILES_TYPE_NAME,
  CFBundleTypeRole: "Viewer",
  LSHandlerRank: "Alternate",
  CFBundleTypeExtensions: OPEN_DATA_FILE_EXTENSIONS,
});

export const OPEN_WITH_DOCUMENT_TYPES = Object.freeze([
  OPEN_ANY_FILE_DOCUMENT_TYPE,
  OPEN_DOCUMENTS_DOCUMENT_TYPE,
  OPEN_DATA_FILES_DOCUMENT_TYPE,
]);

const LIST_KEYS = ["LSItemContentTypes", "CFBundleTypeExtensions"];
const FORBIDDEN = {
  LSItemContentTypes: new Set(FORBIDDEN_OPEN_WITH_CONTENT_TYPES),
  CFBundleTypeExtensions: new Set(FORBIDDEN_OPEN_WITH_EXTENSIONS),
};

/** A fresh, mutable copy of a frozen open-with type. */
function copyType(type) {
  const copy = { ...type };
  for (const key of LIST_KEYS) if (type[key]) copy[key] = [...type[key]];
  return copy;
}

/**
 * The existing same-named entry with forbidden claims removed and any missing content types or
 * extensions appended, or itself when nothing changed.
 */
function mergeType(entry, type) {
  let merged = entry;
  for (const key of LIST_KEYS) {
    const current = Array.isArray(entry[key]) ? entry[key] : [];
    const kept = current.filter((value) => !FORBIDDEN[key].has(String(value).toLowerCase()));
    const missing = (type[key] ?? []).filter((value) => !kept.includes(value));
    if (kept.length !== current.length || missing.length > 0) merged = { ...merged, [key]: [...kept, ...missing] };
  }
  return merged;
}

/**
 * Pure: the plist object with each open-with document type present once (matched by name). A
 * same-named entry from an older build loses forbidden claims (`public.data`, `*`, secret-bearing
 * extensions) and gains the content types or extensions it lacks. Returns the same object when
 * nothing changed.
 */
export function withOpenAnyFileDocumentType(plist) {
  const existing = Array.isArray(plist.CFBundleDocumentTypes) ? plist.CFBundleDocumentTypes : [];
  let changed = false;
  const updated = existing.map((entry) => {
    const type = OPEN_WITH_DOCUMENT_TYPES.find((candidate) => candidate.CFBundleTypeName === entry?.CFBundleTypeName);
    if (!type) return entry;
    const merged = mergeType(entry, type);
    if (merged !== entry) changed = true;
    return merged;
  });
  const names = new Set(existing.map((entry) => entry?.CFBundleTypeName));
  const missing = OPEN_WITH_DOCUMENT_TYPES.filter((type) => !names.has(type.CFBundleTypeName));
  if (!changed && missing.length === 0) return plist;
  return { ...plist, CFBundleDocumentTypes: [...updated, ...missing.map(copyType)] };
}

/**
 * Rewrites `infoPlistPath` with the open-with document types, using `plutil` for the XML/JSON round
 * trip. `run(command, args)` returns stdout (spawn-command.mjs `runCommandAndReadStdout`). Returns
 * false when nothing changed.
 */
export function addOpenAnyFileDocumentType(infoPlistPath, run) {
  const json = JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", infoPlistPath]));
  const next = withOpenAnyFileDocumentType(json);
  if (next === json) return false;
  const dir = mkdtempSync(join(tmpdir(), "orvlet-plist-"));
  try {
    const temp = join(dir, "Info.json");
    writeFileSync(temp, JSON.stringify(next));
    run("/usr/bin/plutil", ["-convert", "xml1", "-o", infoPlistPath, temp]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const written = readFileSync(infoPlistPath, "utf8");
  return OPEN_WITH_DOCUMENT_TYPES.every((type) => written.includes(`<string>${type.CFBundleTypeName}</string>`));
}

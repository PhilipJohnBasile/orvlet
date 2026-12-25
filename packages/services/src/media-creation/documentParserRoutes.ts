// Library document parsers as Create-tab routes (row 2634, specs/document-parser-library.md).
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  DOCUMENT_PARSER_PYTHON_ENV,
  DOCUMENT_PARSER_TOOL_ENV,
  DOCUMENT_PARSER_TOOL_FILE,
  SPEECH_TOOL_FILE,
  TRAIN_WORKER_DIR_ENV,
  documentParserRouteId,
  listDocumentParsers,
  listSpeechModels,
  type DocumentParserModelLike,
} from "@orvlet/shared/document-parser-models";
import type { LocalToolRouteConfig } from "@orvlet/shared/media-tool-routes";
import { createLocalToolMediaRoute, type ResolvedRoute } from "./toolMediaRoutes.js";

export interface DocumentParserRuntime {
  /** The Python add-on's interpreter (addon.json), or the override `ORVLET_DOCUMENT_PARSER_PYTHON`. */
  python: string | undefined;
  /** The bundled `orvlet_mlx_vision.py` in the train-worker folder, or the override `ORVLET_DOCUMENT_PARSER_TOOL`. */
  tool: string | undefined;
}

/** Reads the add-on's saved interpreter (`{dataRoot}/training/addon.json`; Main is its only writer). */
export async function readAddonPython(dataRoot: string): Promise<string | undefined> {
  try {
    const value = JSON.parse(await readFile(join(dataRoot, "training", "addon.json"), "utf8")) as { python?: unknown };
    return typeof value.python === "string" && isAbsolute(value.python) ? value.python : undefined;
  } catch {
    return undefined;
  }
}

/** The runtime of a document parser job: environment overrides first, then the add-on interpreter and the bundled tool. */
export async function resolveDocumentParserRuntime(env: NodeJS.ProcessEnv, dataRoot: string): Promise<DocumentParserRuntime> {
  const worker = env[TRAIN_WORKER_DIR_ENV]?.trim();
  return {
    python: env[DOCUMENT_PARSER_PYTHON_ENV]?.trim() || (await readAddonPython(dataRoot)),
    tool: env[DOCUMENT_PARSER_TOOL_ENV]?.trim() || (worker ? join(worker, DOCUMENT_PARSER_TOOL_FILE) : undefined),
  };
}

export interface DocumentParserRouteOptions {
  models: () => Promise<readonly DocumentParserModelLike[]>;
  runtime: () => Promise<DocumentParserRuntime>;
}

async function missing(path: string | undefined, what: string): Promise<string | undefined> {
  if (!path) return `${what} is not set.`;
  try {
    return (await stat(path)).isFile() ? undefined : `${path} is not a file.`;
  } catch {
    return `${path} does not exist on this Mac.`;
  }
}

/** One local `document` route for every catalog parser the engine's library holds; availability says what is missing. */
export async function addDocumentParserRoutes(entries: ResolvedRoute[], options: DocumentParserRouteOptions, onWarning?: (message: string) => void): Promise<void> {
  let models: readonly DocumentParserModelLike[];
  try {
    models = await options.models();
  } catch (error) {
    onWarning?.(`Document parsers: the model library could not be read (${error instanceof Error ? error.message : String(error)}).`);
    return;
  }
  const { python, tool } = await options.runtime();
  const reason =
    (await missing(python, "No Python is chosen for the document parsers. Choose one in Models > Train > Python add-on (it needs mlx-vlm), or create Orvlet's environment there")) ??
    (await missing(tool, "The document parser tool"));
  const worker = process.env[TRAIN_WORKER_DIR_ENV]?.trim();
  const speechTool = tool && worker ? join(worker, SPEECH_TOOL_FILE) : tool ? join(tool, "..", SPEECH_TOOL_FILE) : undefined;
  const rows = [...listDocumentParsers(models), ...listSpeechModels(models)];
  for (const row of rows) {
    if (row.state !== "installed" || !row.model) continue;
    const kind = row.entry.kind ?? "document";
    const script = kind === "document" ? tool : speechTool;
    const verb = kind === "document" ? "job-ocr" : kind === "asr" ? "job-transcribe" : "job";
    const prefix = kind === "document" ? "Document parser" : kind === "asr" ? "Speech recognition" : "Speech voice";
    const modality = kind === "tts" ? "audio" : "document";
    const toolReason =
      row.entry.referenceVoiceRequired
        ? `${row.entry.name} is a reference-conditioned voice model; synthesize with a consented voice profile or designed voice in Settings > Voice or via orvlet speech say --route ${row.entry.id === "index-tts2-mlx" ? "indextts2" : row.entry.id}.`
        : reason ?? (kind === "document" ? undefined : await missing(script, "The speech tool"));
    const config: LocalToolRouteConfig = {
      id: documentParserRouteId(row.entry),
      label: `${prefix}: ${row.entry.name} (model library)`,
      on: "local",
      command: [python ?? "/usr/bin/python3", "-I", script ?? "/nonexistent/tool.py", verb, "--model", row.model.path],
      model: row.entry.repository,
      license: row.entry.license.slice(0, 100),
      modalities: { [modality]: { maxCount: 1, acceptsInputAssets: kind === "asr" || kind === "document" } },
      timeoutMinutes: 30,
      env: { HF_HUB_OFFLINE: "1" },
      passEnv: [],
      note: "",
    };
    entries.push({ route: createLocalToolMediaRoute(config), available: toolReason === undefined, ...(toolReason ? { reason: toolReason } : {}) });
  }
}

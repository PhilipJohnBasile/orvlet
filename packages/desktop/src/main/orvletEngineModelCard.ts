import { constants } from "node:fs";
import { z } from "zod";
import {
  orvletEngineModelDetailsSchema,
  orvletEngineModelFormatSchema,
  orvletEngineModelHubSourceSchema,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import { open, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { modelCardFromFiles, type OrvletEngineModelCard } from "@orvlet/shared/model-card-conformance";
import { planEditSafeHubRefresh } from "@orvlet/services/model-foundry/tensorDeltaSync";

const MAX_FILE_BYTES = 2 * 1024 * 1024;

async function readText(path: string): Promise<string | undefined> {
  try {
    const text = await readFile(path, "utf8");
    return text.length <= MAX_FILE_BYTES ? text : undefined;
  } catch {
    return undefined;
  }
}

async function readJson(path: string): Promise<unknown> {
  const text = await readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the card defaults of a model folder. Read-only; a missing or malformed file contributes nothing. */
export async function readModelCardFromFolder(folder: string): Promise<OrvletEngineModelCard> {
  const [generationConfig, config, tokenizerConfig, chatTemplateFile] = await Promise.all([
    readJson(join(folder, "generation_config.json")),
    readJson(join(folder, "config.json")),
    readJson(join(folder, "tokenizer_config.json")),
    readText(join(folder, "chat_template.jinja")),
  ]);
  return modelCardFromFiles({ generationConfig, config, tokenizerConfig, chatTemplateFile });
}

const manifestSchema = z.object({
  repository: z.string().min(3).max(256),
  revision: z.string().regex(/^[0-9a-f]{40}$/u),
  source: orvletEngineModelHubSourceSchema.default("huggingface"),
  format: orvletEngineModelFormatSchema,
  variant: z.string().min(1).max(1024).nullish(),
  projector: z.string().min(1).max(2048).nullish(),
  files: z.array(z.object({ path: z.string().max(2048) })).max(50_000).optional(),
});

export async function installedUpgradeIdentity(supervisor: OrvletEngineSupervisor, modelId: string) {
  const model = (await supervisor.listModelsIfRunning())?.find((entry) => entry.id === modelId);
  const [owner, folder, ...relative] = modelId.split("/");
  if (!model || model.source !== "orvlet" || owner !== "orvlet" || !folder || !isAbsolute(model.path)
      || [folder, ...relative].some((part) => !part || part === "." || part === ".." || part.includes("\\"))) {
    throw new Error("Choose a Hub model installed in Orvlet’s Model Library while the Engine is running.");
  }
  const location = relative.reduce((path) => dirname(path), model.path);
  if (basename(location) !== folder || join(location, ...relative) !== model.path) {
    throw new Error("The installed model no longer matches its catalog path.");
  }
  const handle = await open(join(location, ".orvlet-model.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size === 0 || file.size > 8 * 1024 * 1024) {
      throw new Error("The installed model has no readable revision record.");
    }
    const bytes = Buffer.alloc(file.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== file.size) throw new Error("The installed model revision record changed during review.");
    const { files, projector, ...record } = manifestSchema.parse(JSON.parse(bytes.subarray(0, offset).toString("utf8")));
    const modelFile = relative.join("/");
    if ((model.repository && record.repository !== model.repository)
        || (record.format === "gguf") !== (model.format === "gguf")
        || (record.format === "gguf" && (!record.variant || !files?.some((entry) => entry.path === modelFile)))) {
      throw new Error("The installed model no longer matches its revision record.");
    }
    return { ...record, folder, modelId, withProjector: Boolean(projector) };
  } finally {
    await handle.close();
  }
}

export async function reviewEngineModelUpgrade(supervisor: OrvletEngineSupervisor, modelId: string) {
  const installed = await installedUpgradeIdentity(supervisor, modelId);
  const details = orvletEngineModelDetailsSchema.parse(await supervisor.library("modelDetails", {
    source: installed.source, repository: installed.repository, format: installed.format,
  }));
  if (details.id !== installed.repository || (details.source ?? "huggingface") !== installed.source
      || details.format !== installed.format || !/^[0-9a-f]{40}$/u.test(details.revision)) {
    throw new Error("The Hub did not return a pinned revision for this installed model.");
  }
  const refreshPlan = planEditSafeHubRefresh(
    [],
    details.files.map((file) => ({
      relativePath: file.path,
      sha256: file.sha256 ?? file.gitOid ?? "",
      complete: file.size > 0 && Boolean(file.sha256 || file.gitOid),
    })),
  );
  const incompleteTableReason =
    refreshPlan.refusedIncompleteFiles.length > 0
      ? `The Hub revision has incomplete required table files: ${refreshPlan.refusedIncompleteFiles.join(", ")}.`
      : undefined;
  const variant = details.variants.find((item) => item.name === installed.variant);
  const unavailableReason =
    incompleteTableReason ??
    (installed.format !== "gguf"
      ? undefined
      : !variant
        ? "The Hub revision does not contain the installed GGUF variant."
        : variant.unavailableReason ||
          (installed.withProjector && !variant.projector
            ? "The Hub revision does not contain a verified projector for this GGUF variant."
            : undefined));
  return { installed, details, unavailableReason };
}

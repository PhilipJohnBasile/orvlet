// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet model inspect-manifest <path> [--uma-gb <n>] [--mtp-drafter <path>] [--json]`
// (specs/council-r5-track2-cli-doctor-manifest-opera.md, #3340, #3343, #3347, #3350, #3352,
// #3368, #3369, #3386, #3405):
// Asynchronous pure-CPU local model manifest inspection across Wave A3/A4 family registries,
// sub-4-bit/MXFP4/RCO/JANG manifests, Raon-1 Mini/Nano, 1M MoE/Ricursive, and MTP drafter gates.
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SECRET_REDACTION_MARKER, SECRET_TOKEN_SHAPES } from "@orvlet/shared/secret-text-redaction";
import { admitErnie, planJangBundle, planSub4Bit } from "@orvlet/shared/wave-a3/chatv2p3-and-sub4bit-manifests";
import {
  evaluateMixedPackAndRcoAdmission,
  planOneMillionContextMoEResidency,
  validateMacaqMxfp4Manifest,
  validateRicursiveManifest,
} from "@orvlet/shared/wave-a4/apex-edge0-ripple-and-webclick-grounding";
import { admitAudio, audioRegistry, planVideo, videoRegistry, type AudioRequest, type VideoRequest } from "@orvlet/shared/wave-a4/audio-sts-and-video-pipeline-registries";
import { admitBackbone, admitLLM, admitVLM, cvRegistry, llmRegistry, VLMTypeRegistry } from "@orvlet/shared/wave-a4/llm-vlm-and-cv-family-registries";
import { planRaon1NanoMacAdmission, validateRaon1MiniManifest } from "@orvlet/shared/wave-a4/raon1-mini-and-nano-contracts";
import { admitSyncManifest, syncManifests, validateMTPDrafterCompatibility, type DrafterConfig } from "@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync";
import { extractCwdOption } from "./cwd-option.js";

const GIB = 1024 ** 3;

export const MODEL_MANIFEST_USAGE = `Usage:
  orvlet model inspect-manifest <path> [--uma-gb <n>] [--mtp-drafter <path>] [--json] [--cwd <dir>]

Evaluate a local config.json or model directory against Orvlet's pure-CPU Wave A3/A4 model registries,
quantization/residency admission gates, and optional MTP drafter compatibility.
Exit codes: 0 admitted, 1 fail-closed rejected or incompatible, 2 invalid arguments or unreadable JSON.
`;

export interface ModelManifestCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
}

export interface ModelManifestInspectionReport {
  readonly schemaVersion: "model_manifest_inspect_v1";
  readonly status: "admitted" | "rejected";
  readonly admitted: boolean;
  readonly manifestPath: string;
  readonly contract: string;
  readonly modelFamily: string | null;
  readonly reason: string;
  readonly umaGb: number | null;
  readonly mtpChecked: boolean;
  readonly mtpCompatible: boolean | null;
  readonly warnings: readonly string[];
  readonly details: Readonly<Record<string, unknown>>;
}

type JsonObj = Record<string, unknown>;
interface PrimaryOutcome {
  admitted: boolean;
  contract: string;
  family: string | null;
  reason: string;
  residentBytes?: number;
  warnings: string[];
  details: Record<string, unknown>;
}

const asObj = (v: unknown): JsonObj | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : null);

function scrubTokens(text: string): string {
  let out = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, SECRET_REDACTION_MARKER)
    .replace(/\bBearer\s+[^\s"'\\,;]+/giu, `Bearer ${SECRET_REDACTION_MARKER}`)
    .replace(/\b(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;"']+)/giu, `$1$2${SECRET_REDACTION_MARKER}`);
  for (const shape of SECRET_TOKEN_SHAPES) out = out.replace(shape, SECRET_REDACTION_MARKER);
  return out;
}

async function resolveAndReadJsonObject(rawPath: string, baseCwd: string): Promise<{ filePath: string; dirPath: string; data: JsonObj }> {
  const abs = resolve(baseCwd, rawPath);
  const info = await stat(abs);
  const filePath = info.isDirectory() ? join(abs, "config.json") : abs;
  const dirPath = info.isDirectory() ? abs : dirname(abs);
  const obj = asObj(JSON.parse(await readFile(filePath, "utf8")));
  if (!obj) throw new Error(`Expected JSON object in ${filePath}`);
  return { filePath, dirPath, data: obj };
}

async function readOptionalSidecar(dirPath: string, filename: string): Promise<JsonObj | undefined> {
  const candidate = join(dirPath, filename);
  const info = await stat(candidate).catch(() => null);
  if (!info?.isFile()) return undefined;
  return asObj(JSON.parse(await readFile(candidate, "utf8"))) ?? undefined;
}

function collectTensorNames(cfg: JsonObj, safetensorsIndex?: JsonObj): string[] {
  for (const key of ["tensor_names", "tensorNames", "weights"] as const) {
    if (Array.isArray(cfg[key])) return (cfg[key] as unknown[]).filter((x): x is string => typeof x === "string");
  }
  const inlineMap = asObj(cfg.weight_map);
  if (inlineMap) return Object.keys(inlineMap);
  if (Array.isArray(cfg.tensors)) {
    const names = (cfg.tensors as unknown[]).map((t) => asObj(t)?.name).filter((n): n is string => typeof n === "string");
    if (names.length > 0) return names;
  }
  const indexMap = asObj(safetensorsIndex?.weight_map);
  return indexMap ? Object.keys(indexMap) : [];
}

export function extractDrafterConfig(raw: JsonObj): DrafterConfig {
  const quantObj = asObj(raw.quantization) ?? asObj(raw.quantization_config);
  const quantization = raw.quantization === "none" || raw.quantization === "affine" ? raw.quantization : quantObj ? "affine" : "none";
  const hiddenSize = Number(raw.hiddenSize ?? raw.hidden_size ?? Number.NaN);
  const heads = Number(raw.heads ?? raw.num_attention_heads ?? Number.NaN);
  return {
    vocabSize: Number(raw.vocabSize ?? raw.vocab_size ?? Number.NaN),
    hiddenSize,
    heads,
    kvHeads: Number(raw.kvHeads ?? raw.num_key_value_heads ?? heads),
    dtype: String(raw.dtype ?? raw.torch_dtype ?? ""),
    quantization,
    bits: Number(raw.bits ?? quantObj?.bits ?? 0),
    groupSize: Number(raw.groupSize ?? raw.group_size ?? quantObj?.group_size ?? 0),
    ropeTheta: Number(raw.ropeTheta ?? raw.rope_theta ?? Number.NaN),
    ropeDimension: Number(raw.ropeDimension ?? raw.rope_dimension ?? raw.head_dim ?? hiddenSize / heads),
    tieEmbeddings: typeof raw.tieEmbeddings === "boolean" ? raw.tieEmbeddings : typeof raw.tie_word_embeddings === "boolean" ? raw.tie_word_embeddings : false,
    draftHorizon: Number(raw.draftHorizon ?? raw.draft_horizon ?? raw.num_nextn_predict_layers ?? raw.mtp_heads ?? 1),
  };
}

function evaluatePrimary(
  cfg: JsonObj,
  tensorNames: readonly string[],
  sidecars: { jangConfig?: JsonObj; dflashConfig?: JsonObj },
  umaGb: number | undefined,
  hasMtpFlag: boolean,
): PrimaryOutcome {
  const umaBytes = umaGb !== undefined ? Math.floor(umaGb * GIB) : undefined;
  const rawType = typeof cfg.model_type === "string" ? cfg.model_type : typeof cfg.modelType === "string" ? cfg.modelType : typeof cfg.family === "string" ? cfg.family : "";

  if (cfg.quant_method === "macaq_mxfp4") {
    const r = validateMacaqMxfp4Manifest(cfg);
    return r.ok
      ? { admitted: true, contract: "macaq_mxfp4", family: rawType || "macaq_mxfp4", reason: "ok", warnings: [], details: { manifest: r.manifest } }
      : { admitted: false, contract: "macaq_mxfp4", family: rawType || "macaq_mxfp4", reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (typeof cfg.profile === "string" && ["groot_19b_a3b", "kquant_optiq", "ling_3_2_air_rco"].includes(cfg.profile)) {
    const r = evaluateMixedPackAndRcoAdmission(cfg);
    return r.ok
      ? { admitted: true, contract: "mixed_pack_rco", family: cfg.profile, reason: "ok", warnings: [...r.admission.disclosures], details: { admission: r.admission } }
      : { admitted: false, contract: "mixed_pack_rco", family: cfg.profile, reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (cfg.format === "JANGHT" || cfg.format === "oQ3.5h" || cfg.format === "oQ2.5h") {
    try {
      const fit = planSub4Bit(cfg);
      const umaOk = umaBytes === undefined || fit.residentBytes <= umaBytes;
      const ok = fit.fits && umaOk;
      return { admitted: ok, contract: "sub4bit_manifest", family: String(cfg.format), reason: ok ? "ok" : !umaOk ? "insufficient_uma" : "exceeds_128gb_uma_cap", residentBytes: fit.residentBytes, warnings: [...fit.warnings], details: { bpw: fit.bpw, weightBytes: fit.weightBytes, residentBytes: fit.residentBytes, fits: fit.fits } };
    } catch (e) {
      return { admitted: false, contract: "sub4bit_manifest", family: String(cfg.format), reason: "invalid_sub4bit_manifest", warnings: [], details: { message: e instanceof Error ? e.message : String(e) } };
    }
  }
  const jangManifest = asObj(cfg.jang_manifest) ?? sidecars.jangConfig;
  const jangInv = asObj(cfg.jang_inventory);
  if (jangManifest && jangInv) {
    try {
      const fit = planJangBundle(cfg, jangManifest, {
        targetShardBytes: Array.isArray(jangInv.targetShardBytes) ? (jangInv.targetShardBytes as number[]) : [],
        sidecarBytes: Number(jangInv.sidecarBytes ?? 0),
        workspaceBytes: Number(jangInv.workspaceBytes ?? 0),
        kvBytes: Number(jangInv.kvBytes ?? 0),
      });
      const ok = fit.fits && (umaBytes === undefined || fit.residentBytes <= umaBytes);
      return { admitted: ok, contract: "jang_bundle", family: "jangtq2", reason: ok ? "ok" : "insufficient_uma", residentBytes: fit.residentBytes, warnings: [...fit.warnings], details: { bpw: fit.bpw, weightBytes: fit.weightBytes, residentBytes: fit.residentBytes } };
    } catch (e) {
      return { admitted: false, contract: "jang_bundle", family: "jangtq2", reason: "invalid_jang_bundle", warnings: [], details: { message: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (rawType === "ernie5_5_moe") {
    try {
      return { admitted: true, contract: "ernie5_5_moe", family: rawType, reason: "ok", warnings: [], details: admitErnie(cfg) };
    } catch (e) {
      return { admitted: false, contract: "ernie5_5_moe", family: rawType, reason: "ernie_manifest_rejected", warnings: [], details: { message: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (rawType === "ricursive") {
    const r = validateRicursiveManifest(cfg);
    return r.ok
      ? { admitted: true, contract: "ricursive", family: rawType, reason: "ok", warnings: [], details: { manifest: r.manifest } }
      : { admitted: false, contract: "ricursive", family: rawType, reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (cfg.modelKey === "apex_35b_v1" || cfg.modelKey === "edge0_145b" || rawType === "apex_35b_v1" || rawType === "edge0_145b") {
    const key = String(cfg.modelKey ?? rawType);
    const hw = asObj(cfg.hardware) ?? {
      unifiedMemoryBytes: umaBytes ?? 128 * GIB,
      osReserveBytes: umaBytes !== undefined ? Math.max(8 * GIB, Math.floor(umaBytes * 0.125)) : 16 * GIB,
      requestedContextTokens: Number(cfg.requestedContextTokens ?? cfg.maxPositionEmbeddings ?? 65_536),
    };
    const r = planOneMillionContextMoEResidency({ ...cfg, modelKey: key }, hw);
    return r.ok
      ? { admitted: true, contract: "one_million_moe", family: key, reason: "ok", residentBytes: r.plan.totalResidentBytes, warnings: [], details: { plan: r.plan } }
      : { admitted: false, contract: "one_million_moe", family: key, reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (rawType === "raon1_nano") {
    const r = planRaon1NanoMacAdmission({ ...cfg, ...(umaGb !== undefined && cfg.unifiedMemoryGiB === undefined ? { unifiedMemoryGiB: umaGb } : {}) });
    return r.ok
      ? { admitted: true, contract: "raon1_nano", family: rawType, reason: "ok", residentBytes: r.plan.weightBytes + r.plan.kvBudgetBytes, warnings: [], details: { plan: r.plan } }
      : { admitted: false, contract: "raon1_nano", family: rawType, reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (rawType === "raon1_mini" && (cfg.layer_types !== undefined || cfg.nope_layer_ids !== undefined || cfg.spdx_license !== undefined || cfg.dflash !== undefined || sidecars.dflashConfig !== undefined)) {
    const r = validateRaon1MiniManifest(cfg, cfg.dflash ?? sidecars.dflashConfig);
    return r.ok
      ? { admitted: true, contract: "raon1_mini", family: rawType, reason: "ok", warnings: [], details: { manifest: r.manifest } }
      : { admitted: false, contract: "raon1_mini", family: rawType, reason: r.code, warnings: [], details: { message: r.message } };
  }
  if (rawType && Object.hasOwn(syncManifests, rawType)) {
    const ok = admitSyncManifest(rawType, String(cfg.backend ?? ""), tensorNames, {
      ...(typeof cfg.checkpointModelType === "string" ? { checkpointModelType: cfg.checkpointModelType } : {}),
      ...(typeof cfg.architecture === "string" ? { architecture: cfg.architecture } : {}),
      ...(typeof cfg.visionWidth === "number" ? { visionWidth: cfg.visionWidth } : {}),
      ...(typeof cfg.loopCount === "number" ? { loopCount: cfg.loopCount } : {}),
      ...(typeof cfg.groupSize === "number" ? { groupSize: cfg.groupSize } : {}),
      ...(typeof cfg.bits === "number" ? { bits: cfg.bits } : {}),
    });
    return { admitted: ok, contract: "mlx_swift_sync_manifest", family: rawType, reason: ok ? "ok" : "sync_manifest_rejected", warnings: [], details: { tensorCount: tensorNames.length } };
  }
  if (rawType && Object.hasOwn(VLMTypeRegistry, rawType)) {
    const img = asObj(cfg.image) ?? asObj(cfg.image_probe);
    const probe = {
      width: Number(img?.width ?? 224),
      height: Number(img?.height ?? 224),
      tiles: Number(img?.tiles ?? 1),
      placeholderId: Number(img?.placeholderId ?? cfg.image_token_id ?? cfg.image_token_index ?? cfg.image_patch_id ?? -1),
    };
    const ok = admitVLM(rawType, cfg, tensorNames, probe);
    return { admitted: ok, contract: "vlm_registry", family: rawType, reason: ok ? "ok" : "vlm_manifest_rejected", warnings: [], details: { tensorCount: tensorNames.length, image: probe } };
  }
  if (rawType && Object.hasOwn(cvRegistry, rawType)) {
    const ok = admitBackbone(rawType, cfg);
    return { admitted: ok, contract: "cv_backbone_registry", family: rawType, reason: ok ? "ok" : "cv_backbone_rejected", warnings: [], details: {} };
  }
  if (rawType && Object.hasOwn(audioRegistry, rawType)) {
    const req = { ...cfg, ...(umaBytes !== undefined && cfg.availableBytes === undefined ? { availableBytes: umaBytes } : {}) } as unknown as AudioRequest;
    const ok = admitAudio(rawType, req);
    return { admitted: ok, contract: "audio_registry", family: rawType, reason: ok ? "ok" : "audio_pipeline_rejected", warnings: [], details: {} };
  }
  if (rawType && Object.hasOwn(videoRegistry, rawType)) {
    const req = { ...cfg, ...(umaBytes !== undefined && cfg.headroomBytes === undefined ? { headroomBytes: umaBytes } : {}) } as unknown as VideoRequest;
    const plan = planVideo(rawType, req);
    return plan
      ? { admitted: true, contract: "video_registry", family: rawType, reason: "ok", residentBytes: plan.residentBytes, warnings: [], details: plan }
      : { admitted: false, contract: "video_registry", family: rawType, reason: "video_pipeline_rejected", warnings: [], details: {} };
  }
  const llmKey = rawType === "nemotron-nas" ? "nemotron_nas" : rawType;
  if (llmKey && Object.hasOwn(llmRegistry, llmKey)) {
    const ok = admitLLM(cfg, tensorNames);
    return { admitted: ok, contract: "llm_registry", family: llmKey, reason: ok ? "ok" : "llm_manifest_rejected", warnings: [], details: { tensorCount: tensorNames.length } };
  }
  if (hasMtpFlag && !rawType && (typeof cfg.vocabSize === "number" || typeof cfg.vocab_size === "number")) {
    return { admitted: true, contract: "mtp_drafter_pair", family: null, reason: "ok", warnings: [], details: {} };
  }
  return { admitted: false, contract: "unrecognized", family: rawType || null, reason: "unsupported_model_manifest", warnings: [], details: {} };
}

function writeUsage(ctx: ModelManifestCommandContext, rawMsg: string, wantsJson: boolean): number {
  const msg = scrubTokens(rawMsg);
  if (wantsJson) ctx.stdout.write(`${JSON.stringify({ schemaVersion: "model_manifest_inspect_v1", status: "usage_error", error: msg }, null, 2)}\n`);
  ctx.stderr.write(`${msg}\n\n${MODEL_MANIFEST_USAGE}`);
  return 2;
}

export async function runModelManifestCommand(context: ModelManifestCommandContext): Promise<number> {
  const wantsJson = context.argv.includes("--json");
  let located: { argv: string[]; cwd: string };
  try {
    located = extractCwdOption(context.argv, () => context.cwd);
  } catch (e) {
    return writeUsage(context, e instanceof Error ? e.message : String(e), wantsJson);
  }
  const tokens = located.argv[0] === "model" ? located.argv.slice(1) : located.argv;
  if (tokens.length === 1 && (tokens[0] === "--help" || tokens[0] === "-h")) {
    context.stdout.write(MODEL_MANIFEST_USAGE);
    return 0;
  }
  if (tokens[0] !== "inspect-manifest") {
    return writeUsage(context, `Unknown model subcommand "${tokens[0] ?? ""}". Expected "inspect-manifest".`, wantsJson);
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: tokens.slice(1),
      options: { "uma-gb": { type: "string" }, "mtp-drafter": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    return writeUsage(context, e instanceof Error ? e.message : String(e), wantsJson);
  }
  if (parsed.values.help) {
    context.stdout.write(MODEL_MANIFEST_USAGE);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    return writeUsage(context, parsed.positionals.length === 0 ? "Missing required <path> argument." : `Unexpected extra argument "${parsed.positionals[1]}".`, Boolean(parsed.values.json));
  }
  let umaGb: number | undefined;
  if (typeof parsed.values["uma-gb"] === "string") {
    umaGb = Number(parsed.values["uma-gb"]);
    if (!Number.isFinite(umaGb) || umaGb <= 0) return writeUsage(context, `--uma-gb must be > 0 (received "${parsed.values["uma-gb"]}").`, Boolean(parsed.values.json));
  }

  let targetLoaded: Awaited<ReturnType<typeof resolveAndReadJsonObject>>;
  let drafterLoaded: Awaited<ReturnType<typeof resolveAndReadJsonObject>> | undefined;
  let safetensorsIndex: JsonObj | undefined;
  let jangConfig: JsonObj | undefined;
  let dflashConfig: JsonObj | undefined;
  try {
    targetLoaded = await resolveAndReadJsonObject(parsed.positionals[0]!, located.cwd);
    [safetensorsIndex, jangConfig, dflashConfig] = await Promise.all([
      readOptionalSidecar(targetLoaded.dirPath, "model.safetensors.index.json"),
      readOptionalSidecar(targetLoaded.dirPath, "jang_config.json"),
      readOptionalSidecar(targetLoaded.dirPath, "dflash_config.json"),
    ]);
    if (typeof parsed.values["mtp-drafter"] === "string") drafterLoaded = await resolveAndReadJsonObject(parsed.values["mtp-drafter"], located.cwd);
  } catch (e) {
    return writeUsage(context, e instanceof Error ? e.message : String(e), Boolean(parsed.values.json));
  }

  const tensorNames = collectTensorNames(targetLoaded.data, safetensorsIndex);
  const primary = evaluatePrimary(targetLoaded.data, tensorNames, { ...(jangConfig ? { jangConfig } : {}), ...(dflashConfig ? { dflashConfig } : {}) }, umaGb, drafterLoaded !== undefined);
  let admitted = primary.admitted;
  let reason = primary.reason;
  const declaredResident = typeof targetLoaded.data.residentBytes === "number" ? targetLoaded.data.residentBytes : primary.residentBytes;
  if (admitted && umaGb !== undefined && typeof declaredResident === "number" && declaredResident > Math.floor(umaGb * GIB)) {
    admitted = false;
    reason = "insufficient_uma";
  }
  let mtpCompatible: boolean | null = null;
  if (drafterLoaded !== undefined) {
    mtpCompatible = validateMTPDrafterCompatibility(extractDrafterConfig(targetLoaded.data), extractDrafterConfig(drafterLoaded.data));
    if (!mtpCompatible) {
      admitted = false;
      if (reason === "ok") reason = "mtp_drafter_incompatible";
    }
  }

  const details = Object.fromEntries(Object.entries(primary.details).map(([k, v]) => [k, typeof v === "string" ? scrubTokens(v) : v]));
  const report: ModelManifestInspectionReport = {
    schemaVersion: "model_manifest_inspect_v1",
    status: admitted ? "admitted" : "rejected",
    admitted,
    manifestPath: targetLoaded.filePath,
    contract: primary.contract,
    modelFamily: primary.family ? scrubTokens(primary.family) : null,
    reason: scrubTokens(reason),
    umaGb: umaGb ?? null,
    mtpChecked: drafterLoaded !== undefined,
    mtpCompatible,
    warnings: primary.warnings.map(scrubTokens),
    details,
  };
  if (parsed.values.json) context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const lines = [
      `Orvlet Model Manifest Inspection: ${report.status.toUpperCase()}`,
      `Contract: ${report.contract} | Family: ${report.modelFamily ?? "n/a"} | Reason: ${report.reason}`,
      ...(report.mtpChecked ? [`MTP drafter compatible: ${report.mtpCompatible ? "yes" : "no"}`] : []),
      ...report.warnings.map((w) => `Warning: ${w}`),
    ];
    context.stdout.write(`${lines.join("\n")}\n`);
  }
  return admitted ? 0 : 1;
}

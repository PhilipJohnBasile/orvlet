/**
 * `/doctor` → Local runtimes (specs/context-and-doctor.md): which runtime answers a local provider's
 * base URL, its version and health, and compatibility hints. GET requests only, each with a short
 * timeout and no credential, and only when the user runs /doctor. Orvlet never starts, stops or
 * reconfigures a third-party runtime; the hints name what the user can do.
 */

import { inspectNonianHealth } from "./nonian-health.js";

export type InspectedRuntimeKind =
  | "ollama"
  | "mlx-serve"
  | "lm-studio"
  | "llama.cpp"
  | "mtplx"
  | "inco-splash"
  | "kapitsa"
  | "nonian"
  | "wisp-gateway"
  | "wisp-fim"
  | "vllm"
  | "openai-compatible";

export interface LocalRuntimeInspection {
  readonly kind: InspectedRuntimeKind;
  readonly name: string;
  readonly version?: string;
  readonly health: "ok" | "loading" | "unhealthy" | "not-reported";
  readonly healthDetail?: string;
  /** Plain-English compatibility problems (each makes the check a warning). */
  readonly problems: readonly string[];
  /** What to do about the problems. */
  readonly fix?: string;
  /** Plain-English facts shown as information. */
  readonly notes: readonly string[];
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_BODY_BYTES = 256 * 1024;
const HOME_DIR_ROOTS = new Set(["users", "home", "documents and settings", "profiles"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 120): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function looksLikeFilesystemPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    /^file:/iu.test(value) ||
    /^~[\\/]/u.test(value) ||
    /^\.\.?[\\/]/u.test(value) ||
    value.includes("\\")
  );
}

/**
 * Redacts absolute POSIX/Windows/home/file-URL filesystem paths down to their basename while
 * preserving HuggingFace-style `org/repo` model identifiers unchanged.
 */
export function redactDoctorModelIdentifier(raw: unknown, max = 120): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!looksLikeFilesystemPath(trimmed)) {
    return trimmed.slice(0, max);
  }
  const withoutScheme = /^file:/iu.test(trimmed)
    ? trimmed.replace(/^file:(?:\/\/[^/\\]*)?/iu, "")
    : trimmed;
  const segments = withoutScheme.split(/[\\/]+/u).filter(Boolean);
  const withoutDrive = /^[A-Za-z]:$/u.test(segments[0] ?? "") ? segments.slice(1) : segments;
  const meaningful = withoutDrive.filter((segment) => segment !== "." && segment !== "..");
  if (meaningful.length === 0) return undefined;
  if (meaningful.length === 2 && HOME_DIR_ROOTS.has(meaningful[0]!.toLowerCase())) return undefined;
  const base = meaningful.at(-1)?.trim();
  return base ? base.slice(0, max) : undefined;
}

async function readBoundedText(response: Response): Promise<string | undefined> {
  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/u.test(rawLength) && Number(rawLength) > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const stream = response.body;
  if (!stream) {
    const raw = await response.text().catch(() => "");
    if (!raw) return undefined;
    return new TextEncoder().encode(raw).byteLength <= MAX_BODY_BYTES ? raw : undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  if (totalBytes === 0) return undefined;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

async function get(fetchImpl: typeof fetch, origin: string, path: string, timeoutMs: number): Promise<Answer | undefined> {
  try {
    const response = await fetchImpl(`${origin}${path}`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await readBoundedText(response);
    let body: unknown;
    try {
      body = raw ? (JSON.parse(raw) as unknown) : undefined;
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  } catch {
    return undefined;
  }
}

function ownedBy(models: Answer | undefined): string[] {
  if (!models || models.status !== 200 || !isRecord(models.body) || !Array.isArray(models.body.data)) return [];
  return models.body.data
    .filter(isRecord)
    .map((entry) => (typeof entry.owned_by === "string" ? entry.owned_by.toLowerCase() : ""))
    .filter(Boolean);
}

function errorMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  if (typeof body.error === "string") return text(body.error, 200);
  if (isRecord(body.error)) return text(body.error.message, 200);
  return text(body.message, 200) ?? text(body.status, 200);
}

/** What an Inco Splash `/status` answer says about its speculative decoding. */
export interface IncoSplashStatus {
  /** The loaded target model. */
  readonly target: string;
  /** The draft model's name, when the engine reports one (Splash 1.3 reports only its size). */
  readonly draft?: string;
  /** The draft weights' size in bytes, when reported. */
  readonly draftBytes?: number;
  readonly ready?: boolean;
  readonly status?: string;
  readonly draftedTokens?: number;
  readonly acceptanceRate?: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads a Splash `/status` answer, or undefined when the body is not one. Two shapes are known: the
 * early flat answer (`target_model`, `draft_model`, `status`) and Splash 1.3's schema (`schema_version`
 * with `instance.model`, `memory_plan.model` naming the target and sizing the draft, `ready` and
 * `metrics` draft counters). Splash 1.3 does not name its draft model over HTTP.
 */
export function readIncoSplashStatus(body: unknown): IncoSplashStatus | undefined {
  if (!isRecord(body)) return undefined;
  const legacyTarget = redactDoctorModelIdentifier(body.target_model);
  if (legacyTarget) {
    const draft = redactDoctorModelIdentifier(body.draft_model);
    const status = text(body.status);
    return { target: legacyTarget, ...(draft ? { draft } : {}), ...(status ? { status } : {}) };
  }
  if (finiteNumber(body.schema_version) === undefined) return undefined;
  const instance = isRecord(body.instance) ? body.instance : undefined;
  const planModel = isRecord(body.memory_plan) && isRecord(body.memory_plan.model) ? body.memory_plan.model : undefined;
  const target = redactDoctorModelIdentifier(instance?.model) ?? redactDoctorModelIdentifier(planModel?.model_name);
  if (!target) return undefined;
  const memory = planModel && isRecord(planModel.memory) ? planModel.memory : undefined;
  const draftBytes = finiteNumber(memory?.draft_weights_bytes);
  const metrics = isRecord(body.metrics) ? body.metrics : undefined;
  const draftedTokens = finiteNumber(metrics?.drafted_tokens);
  const acceptanceRate = finiteNumber(metrics?.draft_acceptance_rate);
  return {
    target,
    ...(draftBytes && draftBytes > 0 ? { draftBytes } : {}),
    ...(typeof body.ready === "boolean" ? { ready: body.ready } : {}),
    ...(draftedTokens !== undefined ? { draftedTokens } : {}),
    ...(acceptanceRate !== undefined ? { acceptanceRate } : {}),
  };
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(bytes >= 10e9 ? 0 : 1)} GB`;
}

function basenameOnly(raw: unknown): string | undefined {
  const value = text(raw, 1024);
  if (!value || value.toLowerCase() === "none") return undefined;
  const parts = value.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1)?.slice(0, 80);
}

function summarizeLoraStatus(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const attached = typeof body.attached === "boolean" ? body.attached : typeof body.active === "boolean" ? body.active : undefined;
  if (attached === false) return "Runtime LoRA: detached (base weights).";
  const adapterName = basenameOnly(body.lora_dir ?? body.resolved_lora_dir ?? body.adapter);
  const modules = finiteNumber(body.modules ?? body.attached_modules ?? body.module_count);
  if (attached === true || (attached === undefined && adapterName)) {
    const detail = [adapterName, modules && modules > 0 ? `${modules} modules` : undefined].filter(Boolean).join(", ");
    return detail ? `Runtime LoRA: attached (${detail}).` : "Runtime LoRA: attached.";
  }
  return undefined;
}

/**
 * Inspects the runtime behind `baseUrl` (an OpenAI-compatible `/v1` URL). Resolves undefined when the
 * origin answers none of the probes (the provider check reports an unreachable server).
 */
export async function inspectLocalRuntime(
  baseUrl: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<LocalRuntimeInspection | undefined> {
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const [ollamaVersion, models, lmStudioV1, lmStudioV0, props, mtplx, splash, version, health, cluster, loraStatus] = await Promise.all(
    ["/api/version", "/v1/models", "/api/v1/models", "/api/v0/models", "/props", "/v1/mtplx/app/capabilities", "/status", "/version", "/health", "/cluster", "/v1/lora/status"].map(
      (path) => get(fetchImpl, origin, path, timeoutMs),
    ),
  );
  if ([ollamaVersion, models, lmStudioV1, lmStudioV0, props, mtplx, splash, version, health, cluster].every((answer) => answer === undefined)) {
    return undefined;
  }
  const owners = ownedBy(models);
  const problems: string[] = [];
  const notes: string[] = [];
  let fix: string | undefined;
  let kind: InspectedRuntimeKind = "openai-compatible";
  let runtimeVersion: string | undefined;

  const ollamaVersionText = ollamaVersion?.status === 200 && isRecord(ollamaVersion.body) ? text(ollamaVersion.body.version) : undefined;
  const lmStudioV1Ok = lmStudioV1?.status === 200 && isRecord(lmStudioV1.body) && Array.isArray(lmStudioV1.body.models);
  const lmStudioV0Ok = lmStudioV0?.status === 200 && isRecord(lmStudioV0.body) && Array.isArray(lmStudioV0.body.data);
  const propsBody = props?.status === 200 && isRecord(props.body) ? props.body : undefined;
  const mtplxBody = mtplx?.status === 200 && isRecord(mtplx.body) && isRecord(mtplx.body.features) ? mtplx.body : undefined;
  const splashStatus = splash?.status === 200 ? readIncoSplashStatus(splash.body) : undefined;
  const versionText = version?.status === 200 && isRecord(version.body) ? text(version.body.version) : undefined;
  const healthBody = health?.status === 200 && isRecord(health.body) ? health.body : undefined;
  const clusterBody = cluster?.status === 200 && isRecord(cluster.body) ? cluster.body : undefined;
  const isKapitsa =
    clusterBody !== undefined &&
    typeof clusterBody.proto === "number" &&
    typeof clusterBody.chip === "string" &&
    typeof clusterBody.budget_gb === "number" &&
    typeof clusterBody.tok_s === "number" &&
    healthBody?.status === "ok";
  const productInspect =
    inspectNonianHealth(healthBody, owners, redactDoctorModelIdentifier);
  const isWispGateway =
    (healthBody?.status === "ok" && isRecord(healthBody.tiers) && ("fim" in healthBody.tiers || "fast_35b" in healthBody.tiers)) ||
    owners.includes("wisp-local");
  const isWispFim =
    (healthBody?.status === "ok" &&
      typeof healthBody.model === "string" &&
      typeof healthBody.architecture === "string" &&
      /^(?:qwen2_eagle3|wisp)/iu.test(healthBody.architecture)) ||
    owners.includes("wisp");

  if (owners.includes("mlx-serve")) {
    kind = "mlx-serve";
    runtimeVersion = ollamaVersionText ?? versionText;
  } else if (ollamaVersionText) {
    kind = "ollama";
    runtimeVersion = ollamaVersionText;
  } else if (productInspect) {
    kind = productInspect.kind;
    runtimeVersion = productInspect.version;
    notes.push(...productInspect.notes);
  } else if (isWispGateway) {
    kind = "wisp-gateway";
    const tiers = isRecord(healthBody?.tiers)
      ? Object.entries(healthBody.tiers)
          .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
          .map(([name]) => name)
      : [];
    if (tiers.length > 0) notes.push(`Configured tiers: ${tiers.join(", ")}.`);
    const skills = Array.isArray(healthBody?.skill_aliases)
      ? healthBody.skill_aliases.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 12)
      : [];
    if (skills.length > 0) notes.push(`LoRA skill aliases: ${skills.join(", ")}.`);
    const loraNote = loraStatus?.status === 200 ? summarizeLoraStatus(loraStatus.body) : undefined;
    if (loraNote) notes.push(loraNote);
  } else if (isWispFim) {
    kind = "wisp-fim";
    const modelName = redactDoctorModelIdentifier(healthBody?.model);
    const arch = text(healthBody?.architecture);
    const profile = text(healthBody?.profile);
    if (modelName) notes.push(`FIM model: ${modelName}${profile ? ` (${profile})` : ""}.`);
    if (arch) notes.push(`Architecture: ${arch}.`);
    if (typeof healthBody?.hvd_gating === "boolean") {
      const pld = finiteNumber(healthBody.pld_max_draft);
      notes.push(`Speculation: HVD gating ${healthBody.hvd_gating ? "on" : "off"}${pld !== undefined ? `, PLD max draft ${pld}` : ""}.`);
    }
  } else if (isKapitsa) {
    kind = "kapitsa";
    runtimeVersion = text(clusterBody?.version) ?? versionText;
    const chip = text(clusterBody?.chip);
    const budgetGb = finiteNumber(clusterBody?.budget_gb);
    const activeModel = redactDoctorModelIdentifier(clusterBody?.model);
    if (chip && budgetGb !== undefined) notes.push(`Hardware: ${chip} (${budgetGb} GB budget).`);
    if (activeModel) notes.push(`Active model: ${activeModel}.`);
    const loraNote = loraStatus?.status === 200 ? summarizeLoraStatus(loraStatus.body) : undefined;
    if (loraNote) notes.push(loraNote);
  } else if (lmStudioV1Ok || lmStudioV0Ok) {
    kind = "lm-studio";
    if (!lmStudioV1Ok) {
      problems.push("This LM Studio has no REST v1 API (it is older than 0.4), so Local models shows its models read-only.");
      fix = "Update LM Studio to 0.4 or later to load, unload and download its models from Orvlet.";
    }
  } else if (mtplxBody) {
    kind = "mtplx";
    runtimeVersion = text(mtplxBody.version) ?? versionText;
    const features = Object.entries(mtplxBody.features as Record<string, unknown>)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name)
      .slice(0, 12);
    if (features.length > 0) notes.push(`MTPLX features: ${features.join(", ")}.`);
  } else if (splashStatus || owners.includes("splash")) {
    kind = "inco-splash";
    if (splashStatus?.draft) notes.push(`Speculative decoding: ${splashStatus.draft} drafts for ${splashStatus.target}.`);
    else if (splashStatus?.draftBytes) {
      notes.push(`Speculative decoding: a ${gigabytes(splashStatus.draftBytes)} draft model drafts for ${splashStatus.target} (Splash reports the draft by size, not by name).`);
    } else if (splashStatus) notes.push(`Target model: ${splashStatus.target}; Splash reports no draft model.`);
    if (splashStatus?.draftedTokens) {
      notes.push(`Draft acceptance: ${Math.round((splashStatus.acceptanceRate ?? 0) * 100)}% of ${splashStatus.draftedTokens} drafted tokens.`);
    }
    const status = splashStatus?.status ?? (splashStatus?.ready === undefined ? undefined : splashStatus.ready ? "ready" : "loading");
    if (status) notes.push(`Splash reports status: ${status}.`);
  } else if (propsBody && ("total_slots" in propsBody || "default_generation_settings" in propsBody || "role" in propsBody)) {
    kind = "llama.cpp";
    runtimeVersion = text(propsBody.build_info);
    const slots = propsBody.total_slots;
    if (propsBody.role === "router") notes.push("Router mode: one server per model.");
    else if (typeof slots === "number" && Number.isInteger(slots) && slots > 0) notes.push(`${slots} parallel ${slots === 1 ? "slot" : "slots"}.`);
  } else if (versionText || owners.includes("vllm")) {
    kind = "vllm";
    runtimeVersion = versionText;
  }

  let healthState: LocalRuntimeInspection["health"] = "not-reported";
  let healthDetail: string | undefined;
  if (health && health.status >= 200 && health.status < 300) {
    const status = isRecord(health.body) ? text(health.body.status) : undefined;
    healthState = status && /loading/iu.test(status) ? "loading" : "ok";
  } else if (health && health.status === 503) {
    healthDetail = errorMessage(health.body);
    healthState = healthDetail && /loading/iu.test(healthDetail) ? "loading" : "unhealthy";
  } else if (health && health.status >= 500) {
    healthState = "unhealthy";
    healthDetail = errorMessage(health.body) ?? `HTTP ${health.status}`;
  }
  // Ollama and mlx-serve have no /health route; their version answer is their liveness check.
  if (healthState === "not-reported" && (kind === "ollama" || kind === "mlx-serve") && ollamaVersion?.status === 200) {
    healthState = "ok";
  }
  // Early Splash had no /health route; its /status answer is then its liveness check.
  if (healthState === "not-reported" && kind === "inco-splash") {
    healthState = splashStatus?.ready === false || /loading/iu.test(splashStatus?.status ?? "") ? "loading" : "ok";
  }
  if (healthState === "loading") problems.push("The server is still loading a model; requests wait until it is ready.");
  if (healthState === "unhealthy") {
    problems.push(`The server reports that it is not healthy${healthDetail ? `: ${healthDetail}` : "."}`);
    fix ??= "Check the runtime's own window or log, and restart it if it does not recover.";
  }

  const names: Record<InspectedRuntimeKind, string> = {
    ollama: "Ollama",
    "mlx-serve": "mlx-serve",
    "lm-studio": "LM Studio",
    "llama.cpp": "llama.cpp",
    mtplx: "MTPLX",
    "inco-splash": "Inco Splash",
    kapitsa: "Kapitsa",
    nonian: "Nonian 1.0",
    "wisp-gateway": "Wisp Gateway",
    "wisp-fim": "Wisp FIM",
    vllm: "vLLM-compatible server (vLLM, Rapid-MLX or another of its lineage)",
    "openai-compatible": "unknown OpenAI-compatible server",
  };
  return {
    kind,
    name: names[kind],
    ...(runtimeVersion ? { version: runtimeVersion } : {}),
    health: healthState,
    ...(healthDetail ? { healthDetail } : {}),
    problems,
    ...(fix ? { fix } : {}),
    notes,
  };
}

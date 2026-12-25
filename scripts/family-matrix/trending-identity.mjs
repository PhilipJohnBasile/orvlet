// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure architecture grouping; repository names never establish identity.
const FAMILY_RULES = [
  [/gpt[_-]?oss/u, "OpenAI gpt-oss"], [/qwen/u, "Qwen"], [/gemma|paligemma/u, "Google Gemma"],
  [/llama|muse/u, "Meta Llama"], [/deepseek/u, "DeepSeek"], [/mistral|ministral|devstral|magistral|mixtral|pixtral|voxtral/u, "Mistral"],
  [/glm|chatglm/u, "GLM"], [/phi/u, "Microsoft Phi"], [/nemotron/u, "NVIDIA Nemotron"], [/granite/u, "IBM Granite"],
  [/olmo/u, "AI2 OLMo"], [/smol/u, "Hugging Face SmolLM"], [/lfm/u, "Liquid LFM"], [/kimi/u, "Moonshot Kimi"],
  [/minimax/u, "MiniMax"], [/minicpm/u, "OpenBMB MiniCPM"], [/hunyuan|hy3|hy_v\d/u, "Tencent Hunyuan"], [/ernie/u, "Baidu ERNIE"],
  [/exaone/u, "LG EXAONE"], [/falcon/u, "TII Falcon"], [/internlm|intern_?vl/u, "Shanghai AI Lab InternLM"],
  [/seed|bagel/u, "ByteDance Seed"], [/mimo/u, "Xiaomi MiMo"],
  [/inkling|tml-d24-varloop/u, "Thinking Machines Inkling"], [/bailing|ling|ring/u, "inclusionAI Ling"],
  [/cohere|command|aya/u, "Cohere Command"], [/apertus/u, "Swiss AI Apertus"], [/step/u, "StepFun Step"],
  [/sensenova/u, "SenseNova"], [/olala/u, "OVHai Olala"], [/maxwell/u, "Maxwell"], [/aion/u, "Microsoft Aion"],
  [/ornith/u, "Ornith"], [/bonsai/u, "PrismML Bonsai"], [/gpt2|opt|pythia/u, "Legacy research (GPT-2/OPT/Pythia)"],
];
export function declaredFamily(type) {
  if (typeof type !== "string" || !type.trim()) return null;
  for (const [rule, family] of FAMILY_RULES) if (type.toLowerCase().match(rule)?.index === 0) return family;
  return `architecture:${type}`;
}

export function missingAncestryAllows(identity, family) {
  if (identity.family) return identity.family === family;
  if (identity.reason === "no resolved declared architecture/lineage; repository name is not family identity") return true;
  return identity.reason === "declared lineage unresolved or conflicting" && identity.identities?.length > 0
    && identity.identities.every((ancestor) => missingAncestryAllows(ancestor, family));
}

// Exact source data only: this namespace never uses broad vendor/architecture aliases.
export function declaredPipelineFamily(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(value)
    ? `pipeline:${value}` : null;
}

export function parseIdentityMetadata(records, digest) {
  if (!Array.isArray(records) || records.length > 128) throw new Error("Invalid bounded identity metadata records");
  const supplements = new Map(), seen = new Set();
  for (const record of records) {
    const { repo, revision, file, url, content, sha256 } = record ?? {};
    if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(repo)
      || typeof revision !== "string" || !/^[a-f0-9]{40}$/u.test(revision)
      || !["config.json", "model_index.json"].includes(file)
      || url !== `https://huggingface.co/${repo.split("/").map(encodeURIComponent).join("/")}/raw/${revision}/${file}`
      || typeof content !== "string" || Buffer.byteLength(content) > 524288 || digest(content) !== sha256) {
      throw new Error("Invalid pinned public config evidence");
    }
    const key = `${repo}@${revision}`, unique = `${key}/${file}`;
    if (seen.has(unique)) throw new Error("Duplicate pinned config evidence");
    seen.add(unique);
    const body = JSON.parse(content);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Public config must be an object");
    const supplement = supplements.get(key) ?? {};
    const field = file === "config.json" ? "model_type" : "_class_name";
    const value = body[field];
    if (file === "config.json" ? typeof value === "string" && value.trim() : declaredPipelineFamily(value)) {
      supplement[file === "config.json" ? "type" : "pipeline"] = {
        value, evidence: { repo, revision, field: `${file}.${field}`, value, url, sha256 },
      };
    }
    supplements.set(key, supplement);
  }
  return supplements;
}

export function identityDeclarations(model, supplements) {
  const supplement = supplements.get(`${model.id}@${model.sha}`);
  const type = model.config?.model_type ?? supplement?.type?.value;
  const pipeline = model.config?.diffusers?._class_name ?? supplement?.pipeline?.value;
  const evidence = (field, value) => ({ repo: model.id, revision: model.sha ?? null, field, value });
  return {
    type, pipeline,
    typeEvidence: model.config?.model_type != null ? evidence("config.model_type", type) : supplement?.type?.evidence,
    pipelineEvidence: model.config?.diffusers?._class_name != null
      ? evidence("config.diffusers._class_name", pipeline) : supplement?.pipeline?.evidence,
  };
}

export function parametersOf(model) {
  return model.safetensors?.total ?? model.gguf?.total ?? undefined;
}

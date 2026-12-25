type Config = Record<string, unknown>;

function record(value: unknown): value is Config {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(config: Config, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => record(v) && Object.hasOwn(v, k) ? v[k] : undefined, config);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasWeights(names: readonly string[], prefix: string): boolean {
  return names.some(name => typeof name === "string" && (prefix.endsWith(".") ? name.startsWith(prefix) && name.length > prefix.length : name === prefix));
}

type Architecture = "dense" | "dense/MoE" | "MoE" | "NAS" | "recurrent";
const llama = "hidden_size num_attention_heads num_key_value_heads num_hidden_layers vocab_size";
const layers = "model.embed_tokens. model.layers.0.";
function decoder(architecture: Architecture, geometry = llama, prefixes = layers, required = "", rope = "rope_theta") {
  const [width, heads, kv, depth, vocabulary] = geometry.split(" ") as [string,string,string,string,string];
  return { architecture, width, heads, kv, depth, vocabulary, prefixes: prefixes.split(" "),
    required: required.split(" ").filter(Boolean), rope };
}

export const llmRegistry = {
  internlm3: decoder("dense", llama, layers, "intermediate_size"),
  minicpm3: decoder("dense", llama, layers, "kv_lora_rank q_lora_rank qk_rope_head_dim qk_nope_head_dim"),
  telechat3: decoder("dense", llama, layers, "intermediate_size max_position_embeddings"),
  youtu_llm: decoder("dense", llama, layers, "kv_lora_rank q_lora_rank v_head_dim"),
  klear: decoder("MoE", llama, layers, "num_experts_per_tok"),
  afm7: decoder("dense", "hidden_dim num_heads num_kv_heads num_layers vocab_size", "model.embedding. model.layers.0.", "num_kv_reuse_layers"),
  mellum: decoder("MoE", llama, layers, "num_experts num_experts_per_tok", "rope_parameters"),
  exaone: decoder("dense", llama.replace("num_hidden_layers", "num_layers"), "transformer.wte. transformer.h.0."),
  olmo: decoder("dense", "d_model n_heads n_heads n_layers vocab_size", "model.transformer.wte. model.transformer.blocks.0.", "mlp_hidden_size"),
  nemotron: decoder("dense"),
  nemotron_nas: decoder("NAS"),
  dbrx: decoder("MoE", "d_model n_heads attn_config.kv_n_heads n_layers vocab_size", "transformer.wte. transformer.blocks.0.", "ffn_config.moe_num_experts ffn_config.moe_top_k", "attn_config.rope_theta"),
  phi3small: decoder("dense", llama, layers, "dense_attention_every_n_layers blocksparse_block_size", "rope_embedding_base"),
  phixtral: decoder("MoE", "model_dim num_heads num_heads num_layers num_vocab", "transformer.embd.wte. transformer.h.0.", "num_local_experts num_experts_per_tok", "rotary_dim"),
  talkie: decoder("dense", llama.replace("num_key_value_heads", "num_attention_heads"), "model.embed. model.blocks.0.", "head_dim"), xing4_0: decoder("MoE", llama, layers, "num_experts_per_tok"),
  hrm_text: decoder("recurrent", llama, "model.embed_tokens. model.L_module.layers.0. model.H_module.layers.0.", "H_cycles L_cycles"), raon1_mini: decoder("recurrent", llama.replace("num_key_value_heads", "rda_config.num_heads"), layers, "kv_lora_rank q_lora_rank", "mla_use_nope"),
  k2_horizon: decoder("dense/MoE", llama, layers, "layernorm_num_groups rope_head_dim"),
} as const;

export function admitLLM(config: unknown, tensorNames: readonly string[]): boolean {
  if (!record(config) || typeof config.model_type !== "string") return false;
  const family = config.model_type === "nemotron-nas" ? "nemotron_nas" : config.model_type;
  if (!Object.hasOwn(llmRegistry, family)) return false;
  const profile = llmRegistry[family as keyof typeof llmRegistry];
  const width = field(config, profile.width), heads = field(config, profile.heads), kv = family === "nemotron_nas" ? heads : field(config, profile.kv);
  if (!positive(width) || !positive(heads) || !positive(kv) || width % heads || heads % kv) return false;
  if (family === "nemotron_nas" && (!Array.isArray(config.block_configs) || config.block_configs.length !== config.num_hidden_layers ||
    !config.block_configs.every(block => record(block) && record(block.attention) && record(block.ffn) &&
      typeof block.attention.no_op === "boolean" && (block.attention.no_op || (positive(block.attention.n_heads_in_group) &&
      heads % block.attention.n_heads_in_group === 0))))) return false;
  if (family === "k2_horizon" && !(config.num_experts === 0 && config.num_experts_per_tok === 0) &&
    !(positive(config.num_experts) && positive(config.num_experts_per_tok) && config.num_experts_per_tok <= config.num_experts)) return false;
  const rope = field(config, profile.rope);
  if (profile.rope === "mla_use_nope") {
    if (rope !== true || config.rope_parameters !== null) return false;
  } else if (profile.rope === "rope_parameters") {
    if (!record(rope) || !Object.values(rope).length || !Object.values(rope).every(r => record(r) && positive(r.rope_theta))) return false;
  } else if (typeof rope !== "number" || !Number.isFinite(rope) || rope <= 0 ||
    (profile.rope === "rotary_dim" && (!positive(rope) || rope % 2 || rope > width / heads))) return false;
  return [profile.depth, profile.vocabulary, ...profile.required].every(key => positive(field(config, key))) &&
    profile.prefixes.every(prefix => hasWeights(tensorNames, prefix));
}

// Limits are conservative preflight policy ceilings in pixels and tiles.
function vision(encoder: string, projector: string, maxTiles = 16, maxSide = 4096) {
  return { encoder, projector, maxTiles, maxSide };
}
export const VLMTypeRegistry = {
  kimi_vl: vision("moonvit", "multi_modal_projector."),
  minicpmv4_6: vision("minicpmv4_6_vision", "merger."), minicpmv4_7: vision("minicpmv4_7_vision", "merger."),
  phi4mm: vision("siglip2_vision_model", "mm_projector."), phi4_siglip: vision("siglip2_vision_model", "mm_projector."),
  phi3_v: vision("clip_vision_model", "model.vision_embed_tokens.img_projection."),
  molmo: vision("molmo", "vision_tower.image_projector."), molmo2: vision("molmo2", "vision_tower.image_projector."),
  molmo_point: vision("molmo2", "connector.image_projector."),
  moondream2: vision("moondream2_vision", "vision.proj_mlp."), moondream3: vision("moondream3_vision", "vision.proj_mlp."),
  aya_vision: vision("siglip_vision_model", "multi_modal_projector."),
  granite_vision: vision("siglip_vision_model", "multi_modal_projector."), granite4_vision: vision("siglip_vision_model", "layerwise_projectors."),
  ernie4_5_moe_vl: vision("DFNRope_vision_transformer", "resampler_model."),
  hunyuan_vl: vision("hunyuan_vl", "vision_tower.perceive."),
  llava: vision("clip_vision_model", "multi_modal_projector.", 1),
  llava_next: vision("clip_vision_model", "multi_modal_projector."),
  llava_onevision: vision("siglip_vision_model", "multi_modal_projector."),
  llava_onevision2: vision("siglip2_vision_model", "multi_modal_projector."),
  idefics2: vision("siglip_vision_model", "connector."), jina_vlm: vision("jina_vlm", "vl_connector."),
  plamo2vl: vision("siglip_vision_model", "projector."), youtu_vl: vision("siglip2_vision_model", "vision_tower.merger."),
  zaya1_vl: vision("zaya1_vl", "vision_tower.merger."), florence2: vision("davit", "image_projection", 1),
  minimax_m3_vl: vision("minimax_m3_vl", "multi_modal_projector."),
};
export function admitVLM(family: string, config: Config, tensorNames: readonly string[], image: {
  width: number; height: number; tiles: number; placeholderId: number;
}): boolean {
  if (!Object.hasOwn(VLMTypeRegistry, family) || config.model_type !== family) return false;
  const p = VLMTypeRegistry[family as keyof typeof VLMTypeRegistry];
  return field(config, "vision_config.model_type") === p.encoder && hasWeights(tensorNames, p.projector) &&
    Number.isSafeInteger(image.placeholderId) && (image.placeholderId >= 0 || (family === "phi4mm" && image.placeholderId === -200)) &&
    [config.image_token_id, config.image_token_index, config.image_patch_id].some(id => id === image.placeholderId) &&
    [config.image_token_id, config.image_token_index].every(id => id == null || id === image.placeholderId) &&
    [image.width, image.height].every(n => positive(n) && n <= p.maxSide) && positive(image.tiles) && image.tiles <= p.maxTiles;
}

function backbone(task: string, input: string, output: string, stride = 1) {
  return { task, input, output, stride };
}
export const cvRegistry = {
  sam3: backbone("segmentation", "image", "masks"), sam3_1: backbone("segmentation", "image", "masks"),
  sam3d_body: backbone("3D", "image", "body-mesh"), sam3d_objects: backbone("3D", "image", "object-mesh"),
  dinov2: backbone("features", "image", "patch-embeddings", 14),
  yolo11: backbone("detection", "image", "boxes-scores-labels", 32), rfdetr: backbone("detection", "image", "boxes-scores-labels"),
  rt_detr_v2: backbone("detection", "image", "boxes-scores-labels", 32),
  moge3: backbone("depth", "image", "points-depth-mask"), video_depth_anything: backbone("depth", "video", "frame-depth", 14),
  sapiens2: backbone("pose", "image", "keypoints"), gliner2_5: backbone("zero-shot NER", "text", "labeled-spans"),
  locateanything: backbone("detection", "image", "grounded-boxes"),
};
export function admitBackbone(family: string, manifest: Config): boolean {
  if (!Object.hasOwn(cvRegistry, family)) return false;
  const p = cvRegistry[family as keyof typeof cvRegistry];
  if (manifest.task !== p.task || manifest.input !== p.input || manifest.output !== p.output) return false;
  if (p.input === "text") return positive(manifest.tokens) && manifest.tokens <= 8192 && manifest.width === undefined && manifest.height === undefined;
  return [manifest.width, manifest.height].every(n => positive(n) && n <= 8192 && n % p.stride === 0) &&
    (p.input === "video" ? positive(manifest.frames) && manifest.frames <= 1024 : manifest.frames === undefined);
}

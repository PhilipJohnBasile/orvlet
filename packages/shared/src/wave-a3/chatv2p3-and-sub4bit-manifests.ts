/** CPU reference wire codec and checkpoint admission. */
const start = "<|ernie:im_start|>";
const end = "<|ernie:im_end|>";
const think = "<ernie:think>";
const thoughtEnd = "</ernie:think>";
const call = "<ernie:tool_call>";
const callEnd = "</ernie:tool_call>";

function requireValue(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown): Record<string, unknown> {
  requireValue(
    value && typeof value === "object" && !Array.isArray(value),
    "Expected manifest object",
  );
  return value as Record<string, unknown>;
}

function count(value: unknown, min = 0): number {
  requireValue(
    typeof value === "number" && Number.isSafeInteger(value) && value >= min,
    "Invalid size",
  );
  return value;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}

function unescape(text: string): string {
  return text.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&");
}

export interface AssistantBody {
  thinking: string;
  content: string;
  calls: { name: string; parameters: Record<string, string> }[];
}

export function encodeAssistant(body: AssistantBody): string {
  const calls = body.calls.map(({ name, parameters }) => {
    requireValue(name.length, "Empty function name");
    const fields = Object.keys(parameters)
      .sort()
      .map((key) => {
        requireValue(key.length, "Empty parameter name");
        return '<parameter name="' + escape(key) + '">' + escape(parameters[key]!) + "</parameter>";
      });
    return '<invoke name="' + escape(name) + '">' + fields.join("") + "</invoke>\n";
  });
  return (
    think +
    escape(body.thinking) +
    thoughtEnd +
    escape(body.content) +
    (calls.length ? call + "\n" + calls.join("") + callEnd : "") +
    end
  );
}

export function decodeAssistant(wire: string): AssistantBody {
  requireValue(wire.startsWith(think) && wire.endsWith(end), "Incomplete assistant frame");
  const stop = wire.indexOf(thoughtEnd, think.length);
  requireValue(stop >= 0, "Incomplete thought");
  const text = wire.slice(stop + thoughtEnd.length, -end.length);
  const split = text.indexOf(call);
  const content = split < 0 ? text : text.slice(0, split);
  const thinking = wire.slice(think.length, stop);
  requireValue(!/<(?:\|ernie:|\/?ernie:)/iu.test(content + thinking), "Unexpected control marker");
  const calls: AssistantBody["calls"] = [];
  if (split >= 0) {
    requireValue(text.endsWith(callEnd), "Incomplete tool block");
    const block = text.slice(split + call.length, -callEnd.length).trim();
    const invoke = /<invoke name="([^"<]+)">/y;
    const field = /<parameter name="([^"<]+)">([\s\S]*?)<\/parameter>/y;
    let offset = 0;
    while (offset < block.length) {
      invoke.lastIndex = offset;
      const match = invoke.exec(block);
      requireValue(match, "Invalid invocation");
      offset = invoke.lastIndex;
      const parameters: Record<string, string> = Object.create(null);
      while (!block.startsWith("</invoke>", offset)) {
        field.lastIndex = offset;
        const parameter = field.exec(block);
        requireValue(parameter && !parameter[2]!.includes("<"), "Invalid parameter");
        const key = unescape(parameter[1]!);
        requireValue(!Object.hasOwn(parameters, key), "Duplicate parameter");
        parameters[key] = unescape(parameter[2]!);
        offset = field.lastIndex;
      }
      calls.push({ name: unescape(match[1]!), parameters });
      offset += "</invoke>".length;
      while (offset < block.length && /\s/u.test(block[offset]!)) offset++;
    }
    requireValue(calls.length, "Empty tool block");
  }
  return { thinking: unescape(thinking), content: unescape(content), calls };
}

const budgets = { off: 0, low: 1024, medium: 4096, high: 16384 } as const;
type Effort = keyof typeof budgets;

export function reasoningControl(level: Effort) {
  requireValue(Object.hasOwn(budgets, level), "Unknown reasoning effort");
  return {
    budget: budgets[level],
    setting: level === "off" ? "" : "\nreasoning_effort=" + level,
    prefix: level === "off" ? think + thoughtEnd : think,
  };
}

type Message =
  | { role: "system" | "user" | "tool"; content: string }
  | ({ role: "assistant" } & AssistantBody);

export function encodePrompt(messages: readonly Message[], level: Effort): string {
  const control = reasoningControl(level);
  let result = "<|ERNIE_MASK|>" + start + "system\n";
  const first = messages[0];
  if (first?.role === "system") {
    result += "<ernie:system_setting>\n" + escape(first.content) + "\n</ernie:system_setting>\n";
  }
  result += "<ernie:global_setting>" + control.setting + "\n</ernie:global_setting>" + end;
  for (let i = first?.role === "system" ? 1 : 0; i < messages.length; i++) {
    const message = messages[i]!;
    requireValue(["system", "assistant", "user", "tool"].includes(message.role), "Invalid role");
    if (message.role === "tool") {
      if (messages[i - 1]?.role !== "tool") result += "\n" + start + "tool";
      result += "\n<ernie:tool_output>" + escape(message.content) + "</ernie:tool_output>";
      if (messages[i + 1]?.role !== "tool") result += end;
    } else {
      result += "\n" + start + message.role + "\n";
      result +=
        message.role === "assistant" ? encodeAssistant(message) : escape(message.content) + end;
    }
  }
  return result + "\n" + start + "assistant\n" + control.prefix;
}

export function admitErnie(config: unknown) {
  const c = record(config);
  const required = {
    model_type: "ernie5_5_moe",
    num_hidden_layers: 43,
    first_k_dense_replace: 1,
    hybrid_mla_attention: "mqa_dsa",
    sliding_window: 128,
    index_topk: 2048,
    index_head_dim: 128,
    o_groups: 8,
    o_lora_rank: 1024,
    enable_hyper_connections: true,
    hc_mult: 4,
    hc_sinkhorn_iters: 20,
    max_position_embeddings: 1048576,
    moe_latent_size: 2048,
    moe_split_feature_routing: true,
    n_routed_experts: 512,
    n_shared_experts: 1,
    num_experts_per_tok: 10,
    scoring_func: "sigmoid",
    routed_scaling_factor: 3,
    routed_scaling_factor_learnable: true,
    hidden_act: "situ",
    activation_situ_beta: 4,
    activation_situ_linear_beta: 25,
  };
  for (const [key, value] of Object.entries(required))
    requireValue(c[key] === value, "Invalid " + key);
  const ratios = c.compress_ratios;
  requireValue(Array.isArray(ratios) && ratios.length === 43, "Invalid attention layout");
  for (let i = 0; i < 43; i++)
    requireValue(ratios[i] === (i && i % 7 === 0 ? -2 : 128), "Invalid attention layer");
  // A JANGHT repack carries `jangt` and a per-projection map instead of the direct descriptor;
  // `planJangBundle` validates those codes.
  const repack = c.quantization_config === undefined && c.jangt !== undefined;
  if (repack) {
    requireValue(record(c.jangt).code === "v2_halfbits", "Unsupported trellis code");
    requireValue(Object.keys(record(c.quantization)).length, "Missing repack quantization map");
  } else {
    const q = record(c.quantization_config);
    requireValue(
      q.quant_method === "fp8" &&
        q.fmt === "e4m3" &&
        q.scale_fmt === "ue8m0" &&
        q.expert_dtype === "mxfp4" &&
        JSON.stringify(q.weight_block_size) === "[128,128]",
      "Invalid direct quantization",
    );
  }
  const dspark = Object.keys(c).some((k) => k.startsWith("dspark_"));
  if (dspark)
    requireValue(
      c.dspark_block_size === 7 &&
        c.dspark_markov_rank === 256 &&
        JSON.stringify(c.dspark_target_layer_ids) === "[40,41,42]",
      "Invalid DSpark geometry",
    );
  return { context: 1048576, dspark, quantization: repack ? ("jangt-repack" as const) : ("direct-fp8" as const) };
}

/** Projection dimensions exclude separate metadata/sidecar buffers. Outlier columns use FP16. */
export function planSub4Bit(input: unknown) {
  const m = record(input);
  const jang = m.format === "JANGHT";
  requireValue(jang || m.format === "oQ3.5h" || m.format === "oQ2.5h", "Unsupported quantization");
  const j = jang ? record(m.jangt) : {};
  if (jang) requireValue(j.code === "v2_halfbits", "Unsupported trellis code");
  const outliers = jang ? record(j.outlier_columns) : {};
  const units = record(m.expert_units);
  requireValue(
    Object.keys(units).length && Object.keys(outliers).every((k) => Object.hasOwn(units, k)),
    "Unknown projection",
  );
  let parameters = 0;
  let packed = 0;
  for (const [name, raw] of Object.entries(units)) {
    const u = record(raw);
    const rows = count(u.rows, 1);
    const width = count(u.columns, 1);
    const out = Object.hasOwn(outliers, name) ? count(outliers[name]) : 0;
    requireValue(out <= width, "Excess outlier columns");
    let bits = m.format === "oQ3.5h" ? 3.5 : 2.5;
    if (jang) {
      if (u.mode === "jangt" && u.kbits === 2) bits = 2;
      else if (
        u.mode === "jangtq2" &&
        u.rotation === "hadamard32" &&
        (u.bits === 2 || u.bits === 3)
      )
        bits = u.bits;
      else if (u.mode === "expert_fp8" && m.expert_fp8 === true) bits = 8;
      else throw new Error("Unsupported expert unit");
    } else requireValue(u.mode === m.format, "Invalid oQh unit");
    parameters = count(parameters + rows * width);
    packed += rows * Math.ceil(((width - out) * bits + out * 16) / 8);
  }
  requireValue(parameters === count(m.parameters, 1), "Parameter count mismatch");
  const weightBytes = count(packed + count(m.metadataBytes));
  requireValue(weightBytes === count(m.weightBytes, 1), "Packed byte count mismatch");
  const bpw = (8 * weightBytes) / parameters;
  const residentBytes = count(
    weightBytes + count(m.sidecarBytes) + count(m.kvBytes) + count(m.workspaceBytes),
  );
  return discloseFootprint(weightBytes, bpw, residentBytes);
}

function discloseFootprint(weightBytes: number, bpw: number, residentBytes: number) {
  const warnings = [];
  if (bpw < 4) warnings.push("Coding token agreement requires qualification.");
  if (bpw < 3) warnings.push("Terminal token agreement may degrade under sub-3-bit compression.");
  return { bpw, weightBytes, residentBytes, fits: residentBytes <= 128_000_000_000, warnings };
}

/** Read the published config.json + jang_config.json pair. The caller inventories actual shard sizes. */
export function planJangBundle(
  config: unknown,
  manifest: unknown,
  inventory: {
    targetShardBytes: readonly number[];
    sidecarBytes: number;
    workspaceBytes: number;
    kvBytes: number;
  },
) {
  const m = record(manifest);
  const j = record(record(config).jangt);
  requireValue(
    m.format === "jangtq2" &&
      m.expert_fp8 === true &&
      j.code === "v2_halfbits" &&
      j.rotation === "hadamard128-signs" &&
      j.state_bits === 12,
    "Unsupported JANGHT bundle",
  );
  const units = record(m.expert_units);
  requireValue(Object.keys(units).length, "Missing expert units");
  for (const raw of Object.values(units)) {
    const unit = record(raw);
    requireValue(
      (unit.mode === "jangt" && unit.kbits === 2) ||
        (unit.mode === "jangtq2" &&
          unit.rotation === "hadamard32" &&
          (unit.bits === 2 || unit.bits === 3)),
      "Unsupported expert",
    );
  }
  for (const [name, width] of Object.entries(record(j.outlier_columns))) {
    requireValue(
      Object.hasOwn(units, name) && record(units[name]).mode === "jangt",
      "Unbound trellis outliers",
    );
    count(width, 1);
  }
  const sidecarBytes = count(inventory.sidecarBytes);
  if (m.draft !== undefined) {
    const draft = record(m.draft);
    const d = record(draft.native_checkpoint_dspark);
    requireValue(
      draft.included === true &&
        draft.path === "dspark" &&
        draft.format === "jangh3-q4fit" &&
        d.dspark_block_size === 7 &&
        d.dspark_markov_rank === 256 &&
        JSON.stringify(d.dspark_target_layer_ids) === "[40,41,42]" &&
        sidecarBytes > 0,
      "Invalid JANGHT draft",
    );
  } else requireValue(sidecarBytes === 0, "Undeclared sidecar");
  const budget = record(m.bpw);
  const parameters = count(budget.source_parameters, 1);
  let weightBytes = 0;
  for (const bytes of inventory.targetShardBytes)
    weightBytes = count(weightBytes + count(bytes, 1));
  const bpw = (weightBytes * 8) / parameters;
  requireValue(
    weightBytes > 0 &&
      typeof budget.whole_model === "number" &&
      Math.abs(bpw - budget.whole_model) <= 0.0005,
    "Shard inventory disagrees with declared bpw",
  );
  const residentBytes = count(
    weightBytes + sidecarBytes + count(inventory.workspaceBytes) + count(inventory.kvBytes),
  );
  return discloseFootprint(weightBytes, bpw, residentBytes);
}

/**
 * Read a published oMLX oQh `config.json`: `omlx_oqh` names each routed-expert projection's bits
 * and block beside the ordinary per-layer `quantization` map. The caller inventories shard sizes
 * and, when it knows it, the source parameter count (whole-checkpoint bits per weight need it).
 * The disclosures follow the mean routed-expert bits, which the checkpoint itself declares.
 */
export function planOqhBundle(
  config: unknown,
  inventory: {
    targetShardBytes: readonly number[];
    parameters?: number;
    sidecarBytes: number;
    workspaceBytes: number;
    kvBytes: number;
  },
) {
  const c = record(config);
  const oqh = record(c.omlx_oqh);
  requireValue(oqh.version === 1, "Unsupported oQh version");
  const tensors = record(oqh.tensors);
  const affine = record(c.quantization);
  const names = Object.keys(tensors);
  requireValue(names.length, "Missing oQh tensors");
  const tensorsByBits: Record<string, number> = {};
  let bitSum = 0;
  for (const name of names) {
    const tensor = record(tensors[name]);
    const bits = tensor.bits;
    requireValue(/\.switch_mlp\.(gate|up|down)_proj$/.test(name), "oQh covers routed-expert projections");
    requireValue(!Object.hasOwn(affine, name), "Projection quantized twice");
    requireValue(bits === 2 || bits === 3 || bits === 4, "Unsupported oQh bits");
    requireValue(tensor.block === 64 || tensor.block === 128 || tensor.block === 256, "Unsupported oQh block");
    tensorsByBits[String(bits)] = (tensorsByBits[String(bits)] ?? 0) + 1;
    bitSum += bits;
  }
  let weightBytes = 0;
  for (const bytes of inventory.targetShardBytes) weightBytes = count(weightBytes + count(bytes, 1));
  requireValue(weightBytes > 0, "Missing shard inventory");
  const residentBytes = count(
    weightBytes + count(inventory.sidecarBytes) + count(inventory.workspaceBytes) + count(inventory.kvBytes),
  );
  const meanExpertBits = bitSum / names.length;
  const bpw = inventory.parameters === undefined ? null : (weightBytes * 8) / count(inventory.parameters, 1);
  return {
    ...discloseFootprint(weightBytes, meanExpertBits, residentBytes),
    bpw,
    tensors: names.length,
    tensorsByBits,
    meanExpertBits,
  };
}

/** A tokenizer must decode contiguous ordinary IDs together to preserve UTF-8 byte fallback. */
export function decodeAssistantIds(
  ids: readonly number[],
  specialIds: ReadonlyMap<string, number>,
  decodeOrdinary: (ids: readonly number[]) => string,
  generationPrefix = "",
) {
  requireValue(
    ["", think, think + thoughtEnd].includes(generationPrefix),
    "Invalid assistant prefix",
  );
  const markers = new Map<number, string>();
  for (const marker of [start, end, think, thoughtEnd, call, callEnd, "<|ERNIE_MASK|>"]) {
    const id = count(specialIds.get(marker));
    requireValue(!markers.has(id), "Ambiguous control ID");
    markers.set(id, marker);
  }
  const parts = [generationPrefix];
  let ordinary: number[] = [];
  function flush() {
    if (!ordinary.length) return;
    // XML invoke/parameter syntax is ordinary text. Only real special IDs can delimit ERNIE sections.
    parts.push(
      decodeOrdinary(ordinary).replace(/<(?=\/?ernie:|\|(?:ernie:|ERNIE_MASK))/gu, "&lt;"),
    );
    ordinary = [];
  }
  for (const id of ids) {
    const marker = markers.get(count(id));
    if (marker === undefined) ordinary.push(id);
    else {
      flush();
      parts.push(marker);
    }
  }
  flush();
  return decodeAssistant(parts.join(""));
}

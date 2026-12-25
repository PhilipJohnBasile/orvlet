// The tokenizer vocabulary and training layout are separate parts of admission.
const qwen = ["<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>"] as const;
const star = ["<fim_prefix>", "<fim_suffix>", "<fim_middle>"] as const;
export const QWEN_STOPS = Object.freeze([
  151643, 151645, 151659, 151660, 151661, 151662, 151663, 151664,
]);
export type Layout = "PSM" | "Std-SPM" | "Bav-SPM";
const matrix = {
  "wisp-2.1": [qwen, "Std-SPM", true],
  "qwen2.5-coder": [qwen, "Std-SPM", true],
  codegemma: [qwen, "Bav-SPM", true],
  starcoder2: [star, "Bav-SPM", true],
  "granite-4.1": [qwen, "Bav-SPM", true],
  mellum: [star, "Std-SPM", true],
  "seed-coder-8b": [["<[fim-prefix]>", "<[fim-suffix]>", "<[fim-middle]>"], "Std-SPM", false],
  "deepseek-coder-v2": [["<｜fim▁begin｜>", "<｜fim▁hole｜>", "<｜fim▁end｜>"], null, true],
  "codestral-22b": [["[PREFIX]", "[SUFFIX]", ""], "Std-SPM", false],
} as const;
export type Family = keyof typeof matrix;

export function neutralizeControls(text: string, tokens: readonly string[]): string {
  const controls = [...new Set(tokens)].filter(Boolean).sort((a, b) => b.length - a.length);
  // Each successful pass strictly shortens the string, including newly exposed sentinels.
  for (;;) {
    const before = text;
    for (const token of controls) text = text.replaceAll(token, "");
    if (text === before) return text;
  }
}

function render(family: Family, layout: Layout, bos: string, prefix: string, suffix: string) {
  const [[p, s, m]] = matrix[family];
  if (layout === "PSM") return bos + p + prefix + s + suffix + m;
  if (layout === "Std-SPM") return bos + s + suffix + p + prefix + m;
  return bos + p + s + suffix + m + prefix;
}

export function formatFim(
  family: Family,
  mode: "PSM" | "SPM",
  prefix: string,
  suffix: string,
  tokenizerControls: readonly string[],
) {
  if (!Object.hasOwn(matrix, family)) throw new Error("unsupported_family");
  const [tokens, spm, psm] = matrix[family];
  const layout = mode === "SPM" ? spm : mode === "PSM" && psm ? "PSM" : null;
  if (!layout) return { ok: false, reason: "unsupported_mode", score: "N/A" } as const;
  const controls = [...tokens, "<bos>", ...tokenizerControls];
  return {
    ok: true,
    prompt: render(
      family,
      layout,
      family === "codegemma" ? "<bos>" : "",
      neutralizeControls(prefix, controls),
      neutralizeControls(suffix, controls),
    ),
    layout,
  } as const;
}

export function clipFirstLine(text: string) {
  const end = text.indexOf("\n");
  return end < 0 ? text : text.slice(0, end + 1);
}

export function evaluateSplice(prefix: string, completion: string, suffix: string, target: string) {
  const boundary =
    prefix.endsWith("\n") &&
    !/^\r?\n/u.test(suffix) &&
    completion &&
    !completion.endsWith("\n") &&
    target.endsWith("\n")
      ? completion + (target.endsWith("\r\n") ? "\r\n" : "\n")
      : completion;
  return {
    RAW_EXACT: { text: prefix + completion + suffix, exact: completion === target },
    NL_BOUNDARY: { text: prefix + boundary + suffix, exact: boundary === target },
  };
}

export function inspectCodestral(
  table: Readonly<Record<string, number>>,
  decodePython: (input: string, legacy: boolean) => string,
) {
  const labels = ["[PREFIX]", "[MIDDLE]", "[SUFFIX]"];
  const aliases = labels.filter(
    (label, i) => table[label] !== 11 + i && table["[control_" + (9 + i) + "]"] === 11 + i,
  );
  const probe = "    total += x\n";
  return {
    aliases,
    nativeSlots: labels.every((label, i) => table[label] === 11 + i),
    legacyPreservesIndent: decodePython(probe, true) === probe,
  };
}

/** Compare observations made with the same fixed prompt and official infilling IDs.
 * Quantization-specific tolerances come from the registered reference experiment. */
export function verifyCodestralSlots(
  table: Readonly<Record<string, number>>,
  observations: readonly { id: number; embeddingNorm: number; eosProbability: number }[],
  reference: readonly { id: number; embeddingNorm: number; eosProbability: number }[],
  tolerance: { norm: number; probability: number },
) {
  if (
    observations.length !== 3 ||
    reference.length !== 3 ||
    !Number.isFinite(tolerance.norm) ||
    tolerance.norm < 0 ||
    !Number.isFinite(tolerance.probability) ||
    tolerance.probability < 0 ||
    tolerance.probability >= 1
  )
    return false;
  return ["[PREFIX]", "[MIDDLE]", "[SUFFIX]"].every((label, i) => {
    const id = 11 + i;
    if ((table[label] ?? table["[control_" + (9 + i) + "]"]) !== id) return false;
    const a = observations.find((p) => p.id === id);
    const b = reference.find((p) => p.id === id);
    if (
      !a ||
      !b ||
      ![a, b].every(
        (p) =>
          Number.isFinite(p.embeddingNorm) &&
          p.embeddingNorm > 0 &&
          p.eosProbability >= 0 &&
          p.eosProbability <= 1,
      )
    )
      return false;
    return (
      Math.abs(a.embeddingNorm - b.embeddingNorm) <= tolerance.norm &&
      Math.abs(a.eosProbability - b.eosProbability) <= tolerance.probability
    );
  });
}

type Reply = { text: string; stopped: boolean };
export async function probeFim(
  family: Family,
  responder: (prompt: string, signal: AbortSignal) => Promise<Reply>,
  bosToken = "<bos>",
) {
  if (!Object.hasOwn(matrix, family)) return [];
  const prefix = "def sum_items(xs):\n    total = 0\n    for x in xs:\n        ";
  const suffix = "\n    return total";
  const controller = new AbortController();
  const deadline = performance.now() + 3000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("canary_timeout"));
    }, 3000);
  });
  const passing: Layout[] = [];
  try {
    for (const bos of ["", bosToken]) {
      for (const layout of ["PSM", "Std-SPM", "Bav-SPM"] as const) {
        const reply = await Promise.race([
          timeout,
          responder(render(family, layout, bos, prefix, suffix), controller.signal),
        ]);
        if (performance.now() >= deadline) return [];
        const supported = layout === "PSM" ? matrix[family][2] : matrix[family][1] === layout;
        if (
          supported &&
          bos === (family === "codegemma" ? "<bos>" : "") &&
          reply.stopped === true &&
          /^total \+= x(?:\r?\n)?$/u.test(reply.text)
        )
          passing.push(layout);
      }
    }
    return passing;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

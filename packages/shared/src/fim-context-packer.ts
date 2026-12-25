import { createHash } from "node:crypto";
import { neutralizeControls, QWEN_STOPS } from "./fim-dialect-matrix.js";

export const WISP_REVISION = "7d46f14162056a9f3e5bc03954ff082ae94f1513";
const pins = {
  "export_manifest.json": "e1a0777ff9aaad6d7809ec91b0c6586886ea64be8f1515a9ebd425a71c5ef198",
  LICENSE: "832dd9e00a68dd83b3c3fb9f5588dad7dcf337a0db50f7d9483f310cd292e92e",
  "config.json": "0657e9ebccca217e98cf131b406a5f0948765aaf7a94cc838c5f40bf0491afd1",
  "d2t.npy": "8b50bf02dc8afb911bf94e053b02db4414f353acf6b18d77e3390dd0802c6b2e",
  "d2t_sub_indices.npy": "17b6812aa892f9e198532ae526e1340756d37ba0c98b73d4f31fbb7374bdc45a",
  "generation_config.json": "444ea57ebf361c659d1f5c23508319b691e181d122588ea3cdd5f68d3e618b1f",
  "merges.txt": "599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3",
  "model.safetensors": "81348d81d9fc134a74efcdebcacba5b1af94c323ed0ac187e06c889926d1f932",
  "mtp_config.json": "06041407617f28b05da273087c293742de6ce0501ee5bb76b5a6c9b9e6ec596e",
  "mtp_eagle3.safetensors": "da02d91bd874aa30ae974c6a6fb1baded294232f4f9efc24ca5c169bf237ef28",
  "requirements.txt": "b8929178e51f4fb6347b9fb80df8a7c4a853983c5d203068439bdd22581c65cd",
  "t2d.npy": "142f636b7e88d3626bf060eacb3f1ca8fc3ee6d99fda16c5b6313be285955b9a",
  "tokenizer.json": "c0382117ea329cdf097041132f6d735924b697924d6f6fc3945713e96ce87539",
  "tokenizer_config.json": "4a917e4772d9b246ef600e1c5d7d81e3a81ae9f3f2d10d78ccb02c86e5fb184a",
  "vocab.json": "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
  "wisp_runtime/__init__.py": "00c085eb78c6a02f0d00f0486b8aeb0f6aa23cd271d7528eff3e69147e651459",
  "wisp_runtime/compiled_spec.py":
    "5fc7440fd684997d4fc5cad54d6dd296a75f28548c5d0f2346019d71ef240618",
  "wisp_runtime/eagle4_head_v2.py":
    "97ba18cddc7ac8ad3de1d2856b7b85d660141c21ca11e273ac98329eb5b30c73",
  "wisp_runtime/fast_mtp_qwen2.py":
    "0da3439c92babb74210f8d4c9dd84bce4cf716c3b6a88582d133c4997ebbb9d8",
  "wisp_runtime/helpers.py": "8d4ecb74f1942496ac680c2c07585bdf8bc8e9fc6f3eb84e34bfc482e764bcbd",
  "wisp_runtime/serve.py": "d2150279d0b7befe6778167a02afa00e8cb2ac7e2962706faab740d4403c0c2f",
  "wisp_runtime/spec_policy.py": "c5660970d071f8e6844f81c4c4d5fd6886047e0b0f2ef882ee60b5f0a55e68c4",
} as const;

export function verifyMaps(draft: Int32Array, target: Int32Array) {
  if (
    draft.length !== 65536 ||
    target.length !== 151936 ||
    !draft.every((t, i) => t >= 0 && t < target.length && target[t] === i) ||
    !target.every((d, i) => d === -1 || (d >= 0 && d < draft.length && draft[d] === i)) ||
    !QWEN_STOPS.every((t) => target[t]! >= 0)
  )
    throw new Error("Invalid Wisp vocabulary maps");
}

export function verifyTensorNames(names: readonly string[]) {
  const allowed = new Set(
    [
      "norm",
      "norm_early",
      "norm_mid",
      "norm_late",
      "pre_fc_norm_embedding",
      "pre_fc_norm_hidden",
      "layers.0.input_layernorm",
      "layers.0.post_attention_layernorm",
      "fc_fuse",
    ].map((s) => s + ".weight"),
  );
  const attn = "layers.0.self_attn.";
  for (const proj of ["q_proj", "k_proj", "v_proj"]) allowed.add(attn + proj + ".bias");
  for (const proj of [
    "fc",
    ...["q_proj", "k_proj", "v_proj", "o_proj"].map((s) => attn + s),
    ...["gate_proj", "up_proj", "down_proj"].map((s) => "layers.0.mlp." + s),
  ]) {
    for (const suffix of ["weight", "scales", "biases"]) allowed.add(proj + "." + suffix);
  }
  if (names.length !== allowed.size || !names.every((s) => allowed.delete(s)))
    throw new Error("Invalid Wisp tensor inventory");
}

/** Hash the complete stream, retaining only bounded metadata from the same bytes. */
export async function admitWisp(
  revision: string,
  open: (name: keyof typeof pins) => AsyncIterable<Uint8Array>,
) {
  if (revision !== WISP_REVISION) throw new Error("Wrong Wisp release");
  const maps: Int32Array[] = [];
  for (const name of Object.keys(pins) as (keyof typeof pins)[]) {
    const hash = createHash("sha256");
    const limit = name.endsWith(".npy")
      ? 610000
      : name === "mtp_eagle3.safetensors" || name === "mtp_config.json"
        ? 65536
        : 0;
    const header = Buffer.alloc(limit);
    let retained = 0;
    for await (const chunk of open(name)) {
      hash.update(chunk);
      const size = Math.min(chunk.length, limit - retained);
      header.set(chunk.subarray(0, size), retained);
      retained += size;
    }
    if (hash.digest("hex") !== pins[name]) throw new Error("Wisp digest mismatch: " + name);
    if (
      name === "mtp_config.json" &&
      JSON.parse(header.toString("utf8", 0, retained)).schema_version !== "wisp_qwen2_eagle3_v2"
    )
      throw new Error("Invalid Wisp schema");
    if (name === "d2t.npy" || name === "t2d.npy") {
      // The pinned NumPy v1 header specifies a contiguous little-endian i32 vector.
      const offset = 10 + header.readUInt16LE(8);
      maps.push(
        Int32Array.from({ length: (retained - offset) / 4 }, (_, i) =>
          header.readInt32LE(offset + 4 * i),
        ),
      );
    }
    if (name === "mtp_eagle3.safetensors") {
      const length = Number(header.readBigUInt64LE());
      verifyTensorNames(
        Object.keys(JSON.parse(header.toString("utf8", 8, 8 + length))).filter(
          (s) => s !== "__metadata__",
        ),
      );
    }
  }
  verifyMaps(maps[0]!, maps[1]!);
  return WISP_REVISION;
}

export interface LocalizedFile {
  path: string;
  source: string;
  signatures: readonly string[];
}
export class RecentEdits {
  private hunks: string[] = [];
  record(hunk: string) {
    if (hunk.trim()) this.hunks = [hunk.slice(-4096), ...this.hunks].slice(0, 8);
  }
  snapshot() {
    return [...this.hunks];
  }
}

const identifiers = (text: string) => new Set(text.match(/[A-Za-z_$][\w$]*/gu) ?? []);
const separator = "<|file_sep|>";

export function packContext(
  anchor: string,
  files: readonly LocalizedFile[],
  query: string,
  edits: readonly string[],
  budget: number,
  count: (text: string) => number,
  controls: readonly string[],
) {
  if (!Number.isInteger(budget) || budget < 1200 || budget > 3400)
    throw new Error("Invalid token budget");
  const fits = (s: string) => {
    const n = count(s);
    if (!Number.isSafeInteger(n) || n < Number(!!s)) throw new Error("Invalid tokenizer count");
    return n <= budget;
  };
  const clean = (s: string) => neutralizeControls(s, [...controls, separator]);
  let prompt = clean(anchor);
  if (!fits(prompt)) throw new Error("Anchor exceeds budget");
  const terms = identifiers(query);
  const ordered = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const frequency = new Map<string, number>();
  const paths = new Set<string>();
  for (const file of ordered) {
    if (!file.path || paths.has(file.path) || /[\r\n\0]/u.test(file.path))
      throw new Error("Invalid localized path");
    paths.add(file.path);
    if (Buffer.byteLength(file.source) > 2 * 1024 * 1024)
      throw new Error("Localized file exceeds 2 MiB");
    for (const term of identifiers(file.source)) {
      if (terms.has(term)) frequency.set(term, 1 + (frequency.get(term) ?? 0));
    }
  }
  const blocks = ordered.map((file) => {
    const lines = file.source.split("\n");
    let best = -1;
    let peak = -Infinity;
    for (let i = 0; i < lines.length; ++i) {
      if (!clean(lines[i]!).trim()) continue;
      let score = 0;
      for (const word of identifiers(lines[i]!)) {
        const df = frequency.get(word);
        if (df) score += Math.log1p(files.length / df);
      }
      if (score > peak) {
        peak = score;
        best = i;
      }
    }
    if (best < 0) throw new Error("Empty localized file");
    const make = (source: string) => separator + clean(file.path + "\n" + source) + "\n";
    const excerpt = lines[best]!;
    const variants = [
      lines.length <= 420 ? file.source : "",
      lines.slice(Math.max(0, best - 4), best + 5).join("\n"),
      excerpt,
    ];
    const signatures = [...new Set(file.signatures)].sort().join("\n");
    const visible = clean(excerpt).trimStart();
    const focus = [...identifiers(visible)]
      .filter((t) => frequency.has(t))
      .sort((a, b) => frequency.get(a)! - frequency.get(b)!)[0];
    const offset = focus ? visible.indexOf(focus) : 0;
    const clipped = [...visible.slice(offset, offset + 256)];
    return {
      minimal: make(clipped[0]!),
      variants: [
        ...variants.filter(Boolean).map((v) => make([signatures, v].filter(Boolean).join("\n"))),
        make(clipped.join("")),
        make(clipped.slice(0, 32).join("")),
      ],
    };
  });
  const selected = blocks.map((b) => b.minimal);
  if (!fits(prompt + selected.join(""))) throw new Error("Localized excerpts exceed budget");
  for (let i = 0; i < blocks.length; i++) {
    for (const variant of blocks[i]!.variants) {
      const previous = selected[i]!;
      selected[i] = variant;
      if (fits(prompt + selected.join(""))) break;
      selected[i] = previous;
    }
  }
  prompt += selected.join("");
  for (const edit of edits.slice(0, 8)) {
    const next = prompt + separator + clean("recent edit\n" + edit) + "\n";
    if (fits(next)) prompt = next;
  }
  return prompt;
}

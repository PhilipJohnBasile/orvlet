// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelLibraryRatingsSortFilter.test.tsx
// Covers specs/model-library-ratings-sort-filter.md: deterministic 0-100 ratings, every sort key
// (both directions, tie-breaking, missing values always last), multi-facet filtering, and LibraryTab UI.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import {
  estimateModelFit,
  type OrvletEngineLicense,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import {
  computeModelRatingScores,
  isModelLicenseStated,
  isModelOpenLicense,
  isModelVerifiedTrust,
  parseModelQuantBits,
  parseQuantizationBucket,
} from "../src/settings/model-library/modelLibraryRatings.js";
import {
  activeLibraryFilterPills,
  buildLibraryFacetCatalog,
  countActiveLibraryFilters,
  defaultLibrarySortDirection,
  EMPTY_LIBRARY_FILTERS,
  evaluateLibraryModels,
  LIBRARY_SORT_OPTIONS,
  matchesLibraryFilters,
  removeLibraryFilterPill,
  sizeBucketForBytes,
  sortDirectionLabel,
  sortEvaluatedLibraryModels,
  type LibraryFilterState,
  type LibrarySortKey,
} from "../src/settings/model-library/modelLibrarySortFilter.js";
import { computeModelFiveAxisScores } from "../src/settings/model-library/ModelFiveAxisStrip.js";
import { libraryFitInput } from "../src/settings/model-library/modelLibraryShared.js";

const GIB = 1024 ** 3;
const MAC_RAM_32G = 32 * GIB;

const APACHE: OrvletEngineLicense = {
  id: "apache-2.0",
  name: "Apache 2.0",
  category: "permissive",
  requiresAcceptance: false,
  summary: "Permissive Apache 2.0 license.",
};

const LLAMA_RESTRICTIVE: OrvletEngineLicense = {
  id: "llama3.3",
  name: "Llama 3.3 Community",
  category: "restrictive",
  requiresAcceptance: true,
  summary: "Restrictive community license.",
};

const NON_COMMERCIAL: OrvletEngineLicense = {
  id: "cc-by-nc-4.0",
  name: "CC BY-NC 4.0",
  category: "non-commercial",
  requiresAcceptance: true,
  summary: "Non-commercial only.",
};

function makeModel(overrides: Partial<OrvletEngineModel> & Pick<OrvletEngineModel, "id">): OrvletEngineModel {
  return {
    name: overrides.id,
    source: "orvlet",
    format: "mlx",
    path: `/models/${overrides.id}`,
    sizeBytes: 4 * GIB,
    quantization: "4-bit",
    kind: "chat",
    readiness: "Ready",
    contextTokens: 32_768,
    capabilities: ["text", "tools"],
    layers: 32,
    kvHeads: 8,
    headSize: 128,
    license: APACHE,
    deletable: true,
    ...overrides,
  };
}

// Rich fixture library spanning all formats, kinds, sizes, quantizations, contexts, sources, licenses, and edge cases.
const FIXTURE_MODELS: readonly OrvletEngineModel[] = [
  makeModel({
    id: "orvlet/qwen3-14b-4bit",
    name: "Qwen3 14B 4-bit",
    source: "orvlet",
    format: "mlx",
    sizeBytes: 8 * GIB,
    quantization: "4-bit",
    contextTokens: 131_072,
    capabilities: ["text", "tools", "reasoning", "vision"],
    mtp: true,
    kvBytesPerToken: 64 * 1024,
    license: APACHE,
    repository: "mlx-community/Qwen3-14B-4bit",
  }),
  makeModel({
    id: "lmstudio/compact-2b-q8",
    name: "Compact 2B Q8",
    source: "lmstudio",
    format: "gguf",
    sizeBytes: 1.5 * GIB,
    quantization: "Q8_0",
    contextTokens: 8_192,
    capabilities: ["text"],
    kvBytesPerToken: 32 * 1024,
    license: LLAMA_RESTRICTIVE,
    deletable: false,
  }),
  makeModel({
    id: "huggingface/frontier-70b-fp16",
    name: "Frontier 70B FP16",
    source: "huggingface",
    format: "safetensors",
    sizeBytes: 70 * GIB,
    quantization: "BF16",
    contextTokens: 262_144,
    capabilities: ["text", "tools", "reasoning"],
    kvBytesPerToken: 512 * 1024,
    license: APACHE,
    repository: "org/frontier-70b",
    deletable: false,
  }),
  makeModel({
    id: "library/medium-q6",
    name: "Medium 30B Q6",
    source: "library",
    format: "gguf",
    sizeBytes: 22 * GIB,
    quantization: "Q6_K",
    contextTokens: 65_536,
    capabilities: ["text", "tools", "audio"],
    kvBytesPerToken: 128 * 1024,
    license: NON_COMMERCIAL,
    deletable: false,
  }),
  makeModel({
    id: "ollama/tiny-q3",
    name: "Tiny 7B Q3",
    source: "ollama",
    format: "gguf",
    sizeBytes: 3 * GIB,
    quantization: "Q3_K_M",
    contextTokens: 32_768,
    capabilities: ["text"],
    kvBytesPerToken: 96 * 1024,
    license: null,
    deletable: false,
  }),
  makeModel({
    id: "orvlet/bge-embed",
    name: "BGE Small Embed",
    source: "orvlet",
    format: "mlx",
    kind: "embedding",
    sizeBytes: 512 * 1024 ** 2,
    quantization: "FP16",
    contextTokens: 4_096,
    capabilities: ["embedding"],
    layers: null,
    kvHeads: null,
    headSize: null,
    license: APACHE,
  }),
  makeModel({
    id: "orvlet/flux-image",
    name: "Flux Image",
    source: "orvlet",
    format: "diffusers",
    kind: "image",
    sizeBytes: 12 * GIB,
    quantization: null,
    contextTokens: null,
    capabilities: ["image"],
    layers: null,
    kvHeads: null,
    headSize: null,
    license: LLAMA_RESTRICTIVE,
  }),
  makeModel({
    id: "library/unrated-minimal",
    name: "Unrated Minimal",
    source: "library",
    format: "coreml",
    kind: "unsupported",
    sizeBytes: 0,
    quantization: null,
    contextTokens: null,
    capabilities: null,
    layers: null,
    kvHeads: null,
    headSize: null,
    license: null,
    deletable: false,
  }),
  makeModel({
    id: "library/unquantized-mystery-chat",
    name: "Mystery Chat",
    source: "library",
    format: "gguf",
    kind: "chat",
    sizeBytes: 0,
    quantization: null,
    contextTokens: null,
    capabilities: null,
    layers: null,
    kvHeads: null,
    headSize: null,
    license: null,
    deletable: false,
  }),
];

test("deterministic ratings compute all 10 axes cleanly from real metadata and leave missing values null", () => {
  const flagship = FIXTURE_MODELS[0]!;
  const flagshipFit = libraryFitInput(flagship, MAC_RAM_32G, 32_768);
  const flagshipScores = computeModelRatingScores({
    fit: flagshipFit,
    estimate: estimateModelFit(flagshipFit),
    model: flagship,
  });

  // Every rating is a finite integer within [10, 100]
  for (const key of [
    "overall",
    "intelligence",
    "speed",
    "speculation",
    "fit",
    "fidelity",
    "context",
    "efficiency",
    "capabilities",
    "trust",
  ] as const) {
    const score = flagshipScores[key];
    assert.equal(typeof score, "number", `flagship ${key} should be rated`);
    assert.ok(score! >= 10 && score! <= 100, `flagship ${key}=${score} within [10, 100]`);
  }

  // Flagship has MTP + 4-bit + 128K + 4 capabilities + Apache + Orvlet install
  assert.equal(flagshipScores.speculation, 90);
  assert.equal(flagshipScores.trust, 95);
  assert.equal(flagshipScores.capabilities, 100);

  // Backwards-compatible wrapper agrees identically
  const compatScores = computeModelFiveAxisScores(flagshipFit, estimateModelFit(flagshipFit), flagship);
  assert.deepEqual(compatScores, flagshipScores);

  // Monotonicity checks against smaller/larger/higher-quant models
  const compact = FIXTURE_MODELS[1]!;
  const compactFit = libraryFitInput(compact, MAC_RAM_32G, 32_768);
  const compactScores = computeModelRatingScores({
    fit: compactFit,
    estimate: estimateModelFit(compactFit),
    model: compact,
  });
  const frontier = FIXTURE_MODELS[2]!;
  const frontierFit = libraryFitInput(frontier, MAC_RAM_32G, 32_768);
  const frontierScores = computeModelRatingScores({
    fit: frontierFit,
    estimate: estimateModelFit(frontierFit),
    model: frontier,
  });

  assert.ok(frontierScores.intelligence! > flagshipScores.intelligence!, "larger parameter scale scores higher intelligence");
  assert.ok(flagshipScores.intelligence! > compactScores.intelligence!, "14B > 2B intelligence");
  assert.ok(compactScores.speed! > flagshipScores.speed!, "smaller footprint scores faster");
  assert.ok(flagshipScores.speed! > frontierScores.speed!, "8GB > 70GB speed");
  assert.ok(compactScores.fit! > flagshipScores.fit!, "lower RAM share scores higher fit");
  assert.ok(flagshipScores.fit! > frontierScores.fit!, "fits > too-large fit score");
  assert.ok(frontierScores.fidelity! > compactScores.fidelity!, "BF16 > Q8 fidelity");
  assert.ok(compactScores.fidelity! > flagshipScores.fidelity!, "Q8 > 4-bit fidelity");
  assert.ok(frontierScores.context! > flagshipScores.context!, "256K > 128K context score");
  assert.ok(flagshipScores.context! > compactScores.context!, "128K > 8K context score");
  assert.ok(flagshipScores.efficiency! > frontierScores.efficiency!, "4-bit compact-KV beats 70B FP16 heavy-KV efficiency");
  assert.ok(flagshipScores.capabilities! > compactScores.capabilities!, "multimodal tools+reasoning > text-only capabilities");
  assert.ok(flagshipScores.trust! > compactScores.trust!, "Apache+Orvlet > restrictive+LM Studio trust");

  // Missing / inapplicable metadata NEVER produces fabricated scores
  const unknownRamFit = libraryFitInput(flagship, undefined, 32_768);
  const unknownRamScores = computeModelRatingScores({
    fit: unknownRamFit,
    estimate: estimateModelFit(unknownRamFit),
    model: flagship,
  });
  assert.equal(unknownRamScores.fit, null, "fit is null when physical memory is unknown");
  assert.notEqual(unknownRamScores.overall, null, "overall still computes from remaining available metrics");

  const unsupported = FIXTURE_MODELS[7]!;
  const unsupportedFit = libraryFitInput(unsupported, MAC_RAM_32G, 32_768);
  const unsupportedScores = computeModelRatingScores({
    fit: unsupportedFit,
    estimate: estimateModelFit(unsupportedFit),
    model: unsupported,
  });
  assert.equal(unsupportedScores.overall, null);
  assert.equal(unsupportedScores.intelligence, null);
  assert.equal(unsupportedScores.speed, null);
  assert.equal(unsupportedScores.speculation, null);
  assert.equal(unsupportedScores.fit, null);
  assert.equal(unsupportedScores.fidelity, null);
  assert.equal(unsupportedScores.context, null);
  assert.equal(unsupportedScores.efficiency, null);
  assert.equal(unsupportedScores.capabilities, null);
  assert.equal(unsupportedScores.trust, 28, "unstated license in library folder still reflects real low trust");

  // Embedding model gets applicable scores without fabricating chat-only intelligence/speculation
  const embed = FIXTURE_MODELS[5]!;
  const embedFit = libraryFitInput(embed, MAC_RAM_32G, 32_768);
  const embedScores = computeModelRatingScores({
    fit: embedFit,
    estimate: estimateModelFit(embedFit),
    model: embed,
  });
  assert.equal(embedScores.intelligence, null);
  assert.equal(embedScores.speculation, null);
  assert.notEqual(embedScores.speed, null);
  assert.notEqual(embedScores.fidelity, null);
  assert.notEqual(embedScores.capabilities, null);
  assert.notEqual(embedScores.overall, null);

  // Signature status truthfulness: trusted boosts to 100; revoked/invalid drops to 10 and clears verifiedTrust
  const trustedScores = computeModelRatingScores({
    fit: flagshipFit,
    estimate: estimateModelFit(flagshipFit),
    model: flagship,
    signatureStatus: "trusted",
  });
  assert.equal(trustedScores.trust, 100);
  const revokedScores = computeModelRatingScores({
    fit: flagshipFit,
    estimate: estimateModelFit(flagshipFit),
    model: flagship,
    signatureStatus: "revoked",
  });
  assert.equal(revokedScores.trust, 10);
  assert.equal(isModelVerifiedTrust(flagship, "revoked"), false);
  assert.equal(isModelVerifiedTrust(compact, "trusted"), true);
  assert.equal(isModelVerifiedTrust(compact, "unsigned"), false);
  assert.equal(isModelOpenLicense(APACHE), true);
  assert.equal(isModelOpenLicense(LLAMA_RESTRICTIVE), false);
  assert.equal(isModelLicenseStated(null), false);
  assert.equal(isModelLicenseStated(NON_COMMERCIAL), true);
});

test("quantization & size helpers classify every supported format accurately", () => {
  assert.equal(parseModelQuantBits(makeModel({ id: "a", quantization: "Q4_K_M", format: "gguf" })), 4.85);
  assert.equal(parseModelQuantBits(makeModel({ id: "a", quantization: null, format: "safetensors" })), 16);
  assert.equal(parseModelQuantBits(makeModel({ id: "org/model-8bit", quantization: null, format: "mlx" })), 8.5);
  assert.equal(parseModelQuantBits(makeModel({ id: "org/plain", quantization: null, format: "gguf" })), null);

  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "Q3_K_L" })), "2-3bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "Q4_K_M" })), "4bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "Q5_K_M" })), "5-6bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "Q6_K" })), "5-6bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "8-bit" })), "8bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: "BF16" })), "16bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: null, format: "safetensors" })), "16bit");
  assert.equal(parseQuantizationBucket(makeModel({ id: "a", quantization: null, format: "gguf" })), null);

  assert.equal(sizeBucketForBytes(0), null);
  assert.equal(sizeBucketForBytes(1.5 * GIB), "under-2gb");
  assert.equal(sizeBucketForBytes(4 * GIB), "2-8gb");
  assert.equal(sizeBucketForBytes(16 * GIB), "8-25gb");
  assert.equal(sizeBucketForBytes(40 * GIB), "25-64gb");
  assert.equal(sizeBucketForBytes(70 * GIB), "over-64gb");
});

test("every sort key sorts accurately in both directions and ALWAYS places missing metrics last", () => {
  const evaluated = evaluateLibraryModels({
    models: FIXTURE_MODELS,
    memoryTotalBytes: MAC_RAM_32G,
    estimateContext: 32_768,
    loadedId: "lmstudio/compact-2b-q8",
  });

  // Verify default directions and labels
  assert.equal(defaultLibrarySortDirection("default"), "asc");
  assert.equal(defaultLibrarySortDirection("overall"), "desc");
  assert.equal(defaultLibrarySortDirection("intelligence"), "desc");
  assert.equal(defaultLibrarySortDirection("size"), "asc");
  assert.equal(defaultLibrarySortDirection("contextLength"), "desc");
  assert.equal(defaultLibrarySortDirection("name"), "asc");
  assert.equal(sortDirectionLabel("name", "asc"), "A to Z");
  assert.equal(sortDirectionLabel("name", "desc"), "Z to A");
  assert.equal(sortDirectionLabel("size", "asc"), "Small to large");
  assert.equal(sortDirectionLabel("size", "desc"), "Large to small");
  assert.equal(sortDirectionLabel("overall", "desc"), "High to low");
  assert.equal(sortDirectionLabel("overall", "asc"), "Low to high");

  // Default order: loaded first, then chat alphabetically, then non-chat alphabetically
  const defaultSorted = sortEvaluatedLibraryModels(evaluated, "default", "asc");
  assert.equal(defaultSorted[0]!.model.id, "lmstudio/compact-2b-q8");
  const lastChatIdx = defaultSorted.findLastIndex((e) => e.model.kind === "chat");
  const firstNonChatIdx = defaultSorted.findIndex((e) => e.model.kind !== "chat");
  assert.ok(lastChatIdx < firstNonChatIdx, "default order keeps all chat models ahead of non-chat models");

  // Name sort in both directions
  const nameAsc = sortEvaluatedLibraryModels(evaluated, "name", "asc");
  const nameDesc = sortEvaluatedLibraryModels(evaluated, "name", "desc");
  assert.deepEqual(
    nameAsc.map((e) => e.model.id),
    [...nameDesc].reverse().map((e) => e.model.id),
  );

  // Every numeric sort key (all 10 ratings + size + contextLength) in both desc and asc
  const numericKeys = LIBRARY_SORT_OPTIONS.filter((o) => o.key !== "default" && o.key !== "name").map(
    (o) => o.key,
  ) as Array<Exclude<LibrarySortKey, "default" | "name">>;

  const metricOf = (entry: (typeof evaluated)[number], key: Exclude<LibrarySortKey, "default" | "name">) =>
    key === "size"
      ? entry.model.sizeBytes > 0
        ? entry.model.sizeBytes
        : null
      : key === "contextLength"
        ? entry.scores.effectiveContextTokens
        : entry.scores[key];

  for (const key of numericKeys) {
    for (const direction of ["desc", "asc"] as const) {
      const sorted = sortEvaluatedLibraryModels(evaluated, key, direction);
      let seenNull = false;
      let prevVal: number | null = null;
      for (const entry of sorted) {
        const val = metricOf(entry, key);
        if (val === null) {
          seenNull = true;
        } else {
          assert.equal(seenNull, false, `key=${key} dir=${direction}: rated model ${entry.model.id} appeared after unrated model`);
          if (prevVal !== null) {
            if (direction === "desc") {
              assert.ok(prevVal >= val, `key=${key} desc violated: ${prevVal} < ${val}`);
            } else {
              assert.ok(prevVal <= val, `key=${key} asc violated: ${prevVal} > ${val}`);
            }
          }
          prevVal = val;
        }
      }
    }
  }

  // Deterministic tie-breaking: loaded beats unloaded, then higher overall, then name, then id
  const tieModels = [
    makeModel({ id: "z-tie", name: "Beta", sizeBytes: 4 * GIB, quantization: "4-bit", contextTokens: 32_768 }),
    makeModel({ id: "a-tie", name: "Alpha", sizeBytes: 4 * GIB, quantization: "4-bit", contextTokens: 32_768 }),
    makeModel({ id: "loaded-tie", name: "Zeta", sizeBytes: 4 * GIB, quantization: "4-bit", contextTokens: 32_768 }),
  ];
  const tieEvaluated = evaluateLibraryModels({
    models: tieModels,
    memoryTotalBytes: MAC_RAM_32G,
    estimateContext: 32_768,
    loadedId: "loaded-tie",
  });
  const tieSorted = sortEvaluatedLibraryModels(tieEvaluated, "size", "asc");
  assert.deepEqual(
    tieSorted.map((e) => e.model.id),
    ["loaded-tie", "a-tie", "z-tie"],
  );
});

test("multi-facet filters enforce OR within categorical facets, AND within requirement facets, and AND across facets", () => {
  const evaluated = evaluateLibraryModels({
    models: FIXTURE_MODELS,
    memoryTotalBytes: MAC_RAM_32G,
    estimateContext: 32_768,
    loadedId: "orvlet/qwen3-14b-4bit",
  });

  const matchingIds = (patch: Partial<LibraryFilterState>, query = "") =>
    evaluated
      .filter((entry) => matchesLibraryFilters(entry, { ...EMPTY_LIBRARY_FILTERS, ...patch }, query))
      .map((entry) => entry.model.id);

  // Fit facet (OR within facet)
  assert.deepEqual(matchingIds({ fit: ["too-large"] }), ["huggingface/frontier-70b-fp16", "library/medium-q6"]);
  assert.ok(matchingIds({ fit: ["fits"] }).includes("orvlet/qwen3-14b-4bit"));
  assert.equal(
    matchingIds({ fit: ["fits", "too-large"] }).length,
    matchingIds({ fit: ["fits"] }).length + matchingIds({ fit: ["too-large"] }).length,
  );

  // Status facet
  assert.deepEqual(matchingIds({ status: ["loaded"] }), ["orvlet/qwen3-14b-4bit"]);
  assert.deepEqual(matchingIds({ status: ["unsupported"] }), ["library/unrated-minimal"]);
  assert.equal(matchingIds({ status: ["supported"] }).length, FIXTURE_MODELS.length - 1);

  // Format facet (OR within facet)
  assert.deepEqual(matchingIds({ format: ["diffusers"] }), ["orvlet/flux-image"]);
  assert.deepEqual(matchingIds({ format: ["coreml"] }), ["library/unrated-minimal"]);
  assert.deepEqual(matchingIds({ format: ["safetensors", "diffusers"] }), [
    "huggingface/frontier-70b-fp16",
    "orvlet/flux-image",
  ]);

  // Kind facet (mutually exclusive — counts across all kinds sum to total library size)
  assert.deepEqual(matchingIds({ kind: ["embedding"] }), ["orvlet/bge-embed"]);
  assert.deepEqual(matchingIds({ kind: ["image"] }), ["orvlet/flux-image"]);
  assert.deepEqual(matchingIds({ kind: ["audio"] }), []);
  assert.deepEqual(matchingIds({ capability: ["audio"] }), ["library/medium-q6"]);
  const kindCatalog = buildLibraryFacetCatalog(evaluated);
  const kindSum = Object.values(kindCatalog.counts.kind).reduce((acc, n) => acc + n, 0);
  assert.equal(kindSum, FIXTURE_MODELS.length);

  // Capabilities facet (AND within facet)
  assert.deepEqual(matchingIds({ capability: ["tools", "reasoning"] }), [
    "orvlet/qwen3-14b-4bit",
    "huggingface/frontier-70b-fp16",
  ]);
  assert.deepEqual(matchingIds({ capability: ["tools", "reasoning", "vision"] }), ["orvlet/qwen3-14b-4bit"]);
  assert.deepEqual(matchingIds({ capability: ["speculation"] }), ["orvlet/qwen3-14b-4bit"]);
  assert.ok(matchingIds({ capability: ["decisions"] }).every((id) => FIXTURE_MODELS.find((m) => m.id === id)?.kind === "chat"));

  // Quantization facet
  assert.deepEqual(matchingIds({ quantization: ["2-3bit"] }), ["ollama/tiny-q3"]);
  assert.deepEqual(matchingIds({ quantization: ["4bit"] }), ["orvlet/qwen3-14b-4bit"]);
  assert.deepEqual(matchingIds({ quantization: ["5-6bit"] }), ["library/medium-q6"]);
  assert.deepEqual(matchingIds({ quantization: ["8bit"] }), ["lmstudio/compact-2b-q8"]);
  assert.deepEqual(matchingIds({ quantization: ["16bit"] }), ["huggingface/frontier-70b-fp16", "orvlet/bge-embed"]);

  // Size facet
  assert.deepEqual(matchingIds({ size: ["under-2gb"] }), ["lmstudio/compact-2b-q8", "orvlet/bge-embed"]);
  assert.deepEqual(matchingIds({ size: ["2-8gb"] }), ["ollama/tiny-q3"]);
  assert.deepEqual(matchingIds({ size: ["8-25gb"] }), [
    "orvlet/qwen3-14b-4bit",
    "library/medium-q6",
    "orvlet/flux-image",
  ]);
  assert.deepEqual(matchingIds({ size: ["over-64gb"] }), ["huggingface/frontier-70b-fp16"]);

  // Context minimum threshold
  assert.deepEqual(matchingIds({ minContext: 131_072 }), ["orvlet/qwen3-14b-4bit", "huggingface/frontier-70b-fp16"]);
  assert.deepEqual(matchingIds({ minContext: 262_144 }), ["huggingface/frontier-70b-fp16"]);

  // Source facet
  assert.deepEqual(matchingIds({ source: ["ollama"] }), ["ollama/tiny-q3"]);
  assert.deepEqual(matchingIds({ source: ["orvlet"] }), [
    "orvlet/qwen3-14b-4bit",
    "orvlet/bge-embed",
    "orvlet/flux-image",
  ]);

  // License & Trust facet (AND within facet)
  assert.deepEqual(matchingIds({ trust: ["open-license", "signed-verified"] }), [
    "orvlet/qwen3-14b-4bit",
    "orvlet/bge-embed",
  ]);
  assert.equal(matchingIds({ trust: ["license-stated"] }).includes("ollama/tiny-q3"), false);

  // Cross-facet AND + text search
  assert.deepEqual(matchingIds({ format: ["mlx"], capability: ["tools"], minContext: 131_072 }, "qwen"), [
    "orvlet/qwen3-14b-4bit",
  ]);

  // Facet catalog counts and active filter pills
  const catalog = buildLibraryFacetCatalog(evaluated);
  assert.equal(catalog.counts.format.mlx, 2);
  assert.equal(catalog.counts.status.unsupported, 1);
  assert.equal(catalog.counts.capability.speculation, 1);

  const activeFilters: LibraryFilterState = {
    ...EMPTY_LIBRARY_FILTERS,
    fit: ["fits"],
    format: ["mlx", "gguf"],
    minContext: 131_072,
    trust: ["open-license"],
  };
  assert.equal(countActiveLibraryFilters(activeFilters), 5);
  const pills = activeLibraryFilterPills(activeFilters, catalog);
  assert.equal(pills.length, 5);
  assert.ok(pills.some((pill) => pill.facet === "minContext" && pill.label === "Context ≥ 128K"));
  const withoutContext = removeLibraryFilterPill(
    activeFilters,
    pills.find((pill) => pill.facet === "minContext")!,
  );
  assert.equal(withoutContext.minContext, null);
  assert.equal(countActiveLibraryFilters(withoutContext), 4);
  const withoutMlx = removeLibraryFilterPill(
    withoutContext,
    pills.find((pill) => pill.facet === "format" && pill.value === "mlx")!,
  );
  assert.deepEqual(withoutMlx.format, ["gguf"]);
});

test("LibraryTab renders expanded ratings, filters across facets, sorts, and resets empty states", async () => {
  const { createRoot } = await import("react-dom/client");
  const { LibraryTab } = await import("../src/settings/model-library/LibraryTab.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

  const platform = {} as unknown as import("@orvlet/shared").IPlatformService;
  const services = {
    providerSettingsService: new Proxy({}, { get: () => { throw new Error("Unexpected service call"); } }),
  } as unknown as import("@orvlet/services").IServiceAccessor;
  const engine = {
    process: "running",
    status: {
      state: "ready",
      model: { id: "orvlet/qwen3-14b-4bit" },
      conditions: { thermalState: 0 },
    },
  } as unknown as OrvletEngineSupervisorState;

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);

  const rowIds = () =>
    [...container.querySelectorAll<HTMLElement>('[data-testid="model-library-row"]')].map(
      (node) => node.dataset.modelId,
    );

  const click = async (el: Element | null) => {
    assert.ok(el, "expected interactive element to exist");
    await act(async () => {
      el.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  };

  const selectSortOption = async (key: LibrarySortKey) => {
    const sortTrigger = container.querySelector<HTMLElement>('[data-testid="model-library-sort"]');
    assert.ok(sortTrigger, "sort select trigger must exist");
    await act(async () => {
      sortTrigger.focus();
      sortTrigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const option = testDom.window.document.querySelector(`[data-testid="model-library-sort-option-${key}"]`);
    assert.ok(option, `sort option ${key} should open in select popover`);
    await act(async () => {
      option.dispatchEvent(new testDom.window.PointerEvent("pointerup", { bubbles: true, cancelable: true }));
      option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  };

  try {
    await act(async () => {
      root.render(
        createElement(OrvletIntlProvider, {
          children: createElement(PlatformProvider, {
            platform,
            children: createElement(ServiceProvider, {
              services,
              children: createElement(LibraryTab, {
                models: FIXTURE_MODELS,
                logicalCoreCount: 12,
                engine,
                memoryTotalBytes: MAC_RAM_32G,
                apps: [],
                estimateContext: 32_768,
                onEstimateContextChange: () => {},
                onEngineChange: () => {},
                onModelsChange: () => {},
                onRefresh: () => {},
                onReveal: () => {},
              }),
            }),
          }),
        }),
      );
    });

    // Initial state: all 9 models visible, loaded model first, 4 headline rating meters inline.
    // Unfiltered total stays on the "Library (9)" tab; count row renders only when filtered.
    assert.equal(container.querySelector('[data-testid="model-library-count"]'), null);
    assert.equal(rowIds()[0], "orvlet/qwen3-14b-4bit");

    const flagshipRow = container.querySelector('[data-testid="model-library-row"][data-model-id="orvlet/qwen3-14b-4bit"]');
    assert.ok(flagshipRow);
    // Collapsed chat rows show the active sort rating ("overall" by default) alongside device fit and memory;
    // the full 10-axis rating breakdown lives inside Details & memory.
    const overallMeter = flagshipRow.querySelector('[data-testid="model-rating-overall"]');
    assert.ok(overallMeter, "expected collapsed primary overall meter");
    assert.notEqual(overallMeter.getAttribute("data-score"), "unavailable");
    assert.equal(flagshipRow.querySelector('[data-testid="model-rating-intelligence"]'), null);
    // Expand Details & memory by context to verify all 10 axes render cleanly inside the disclosure
    await click(flagshipRow.querySelector('[data-testid="model-headroom-toggle"]'));
    for (const axis of [
      "overall",
      "intelligence",
      "speed",
      "speculation",
      "fit",
      "fidelity",
      "context",
      "efficiency",
      "capabilities",
      "trust",
    ]) {
      const meter = flagshipRow.querySelector(`[data-testid="model-rating-full-breakdown"] [data-testid="model-rating-${axis}"]`);
      assert.ok(meter, `expected expanded meter for ${axis}`);
      assert.notEqual(meter.getAttribute("data-score"), "unavailable");
    }
    await click(flagshipRow.querySelector('[data-testid="model-headroom-toggle"]'));

    // Mystery chat model without size/quant clearly marks unavailable ratings in Details & memory
    const mysteryRow = container.querySelector('[data-testid="model-library-row"][data-model-id="library/unquantized-mystery-chat"]');
    await click(mysteryRow?.querySelector('[data-testid="model-headroom-toggle"]') ?? null);
    assert.equal(mysteryRow?.querySelector('[data-testid="model-rating-intelligence"]')?.getAttribute("data-score"), "unavailable");
    await click(mysteryRow?.querySelector('[data-testid="model-headroom-toggle"]') ?? null);

    // Non-chat embedding model shows qualified primary rating + Details disclosure without fabricating intelligence/speculation
    const embedRow = container.querySelector('[data-testid="model-library-row"][data-model-id="orvlet/bge-embed"]');
    assert.ok(embedRow?.querySelector('[data-testid="model-rating-overall"]'));
    assert.match(embedRow?.querySelector('[data-testid="model-rating-overall"]')?.textContent ?? "", /Embedding overall/u);
    assert.equal(embedRow?.querySelector('[data-testid="model-rating-intelligence"]'), null);
    await click(embedRow?.querySelector('[data-testid="model-details-toggle"]') ?? null);
    assert.ok(embedRow?.querySelector('[data-testid="model-details-panel"] [data-testid="model-rating-full-breakdown"]'));
    await click(embedRow?.querySelector('[data-testid="model-details-toggle"]') ?? null);

    // Sort direction toggle stays hidden in Default mode until a sortable metric is chosen
    assert.equal(container.querySelector('[data-testid="model-library-sort-direction"]'), null);

    // Open Filter panel, apply Format=GGUF + Capability=Tools
    assert.equal(container.querySelector('[data-testid="model-library-filters-panel"]'), null);
    await click(container.querySelector('[data-testid="model-library-filters-toggle"]'));
    assert.ok(container.querySelector('[data-testid="model-library-filters-panel"]'));

    assert.equal(
      container.querySelector('[data-testid="model-library-filter-scope-note"]')?.textContent,
      "Counts cover your 9 models. Match any option within a group and every selected group.",
    );

    await click(container.querySelector('[data-testid="model-library-filter-chip-format-gguf"]'));
    await click(container.querySelector('[data-testid="model-library-filter-chip-capability-tools"]'));
    assert.deepEqual(rowIds(), ["library/medium-q6"]);
    assert.equal(container.querySelector('[data-testid="model-library-count"]')?.textContent, "1 of 9 models");
    assert.equal(container.querySelector('[data-testid="model-library-filters-count"]')?.textContent, "2");
    assert.equal(
      container.querySelector('[data-testid="model-library-filter-scope-note"]')?.textContent,
      "Counts reflect your other active filters. Match any option within a group and every selected group.",
    );

    // Zero-count options collapse behind the labeled empty-options disclosure; expanding reveals disabled Vision (0)
    assert.equal(container.querySelector('[data-testid="model-library-filter-chip-capability-vision"]'), null);
    await click(container.querySelector('[data-testid="model-library-empty-filters-toggle"]'));
    const visionChip = container.querySelector<HTMLButtonElement>('[data-testid="model-library-filter-chip-capability-vision"]');
    assert.equal(visionChip?.disabled, true);
    assert.equal(visionChip?.getAttribute("aria-label"), "Vision (0)");

    // Typing an unmatched search query hits the empty filtered state, and Reset filters clears both search and facets
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="model-library-filter"]');
    assert.ok(searchInput);
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      valueSetter?.call(searchInput, "zzz-no-such-model");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.deepEqual(rowIds(), []);
    assert.ok(container.querySelector('[data-testid="model-library-empty-filtered"]'));
    assert.equal(container.querySelector('[data-testid="model-library-count"]')?.textContent, "0 of 9 models");

    await click(container.querySelector('[data-testid="model-library-reset-filters"]'));
    assert.equal(rowIds().length, 9);
    assert.equal(container.querySelector('[data-testid="model-library-count"]'), null);
    assert.equal(container.querySelector('[data-testid="model-library-active-filters"]'), null);

    // Expand secondary facets, apply one filter pill via panel, collapse panel and remove via active pill
    await click(container.querySelector('[data-testid="model-library-more-filters-toggle"]'));
    await click(container.querySelector('[data-testid="model-library-filter-chip-trust-open-license"]'));
    await click(container.querySelector('[data-testid="model-library-filters-toggle"]'));
    assert.equal(container.querySelector('[data-testid="model-library-filters-panel"]'), null);
    assert.ok(container.querySelector('[data-testid="model-library-active-filter-trust-open-license"]'));
    assert.equal(rowIds().length, 3);

    await click(container.querySelector('[data-testid="model-library-active-filter-trust-open-license"]'));
    assert.equal(rowIds().length, 9);

    // Select Sort by "Size" -> verify Small to large, then flip to Large to small (0-byte models always last)
    await selectSortOption("size");
    const dirBtn = container.querySelector<HTMLButtonElement>('[data-testid="model-library-sort-direction"]');
    assert.ok(dirBtn, "sort direction toggle should appear once a sortable metric is selected");
    assert.equal(rowIds()[0], "orvlet/bge-embed");
    assert.equal(dirBtn.disabled, false);
    assert.equal(dirBtn.getAttribute("data-direction"), "asc");
    assert.ok(rowIds().slice(-2).includes("library/unrated-minimal"));
    assert.ok(rowIds().slice(-2).includes("library/unquantized-mystery-chat"));

    await click(dirBtn);
    assert.equal(dirBtn.getAttribute("data-direction"), "desc");
    assert.equal(rowIds()[0], "huggingface/frontier-70b-fp16");
    assert.ok(rowIds().slice(-2).includes("library/unrated-minimal"));
    assert.ok(rowIds().slice(-2).includes("library/unquantized-mystery-chat"));

    // Select Sort by "Intelligence" -> highest intelligence first, active meter highlighted, unrated last in both directions
    await selectSortOption("intelligence");
    const intelDirBtn = container.querySelector<HTMLButtonElement>('[data-testid="model-library-sort-direction"]');
    assert.equal(intelDirBtn?.getAttribute("data-direction"), "desc");
    assert.equal(rowIds()[0], "huggingface/frontier-70b-fp16");
    const highlighted = container.querySelector('[data-testid="model-library-row"][data-model-id="huggingface/frontier-70b-fp16"] [data-testid="model-rating-intelligence"]');
    assert.equal(highlighted?.getAttribute("data-highlighted"), "true");
    // Embedding row now shows unavailable intelligence meter since it is the active sort axis
    const embedIntel = container.querySelector('[data-testid="model-library-row"][data-model-id="orvlet/bge-embed"] [data-testid="model-rating-intelligence"]');
    assert.equal(embedIntel?.getAttribute("data-score"), "unavailable");
    assert.equal(embedIntel?.getAttribute("data-highlighted"), "true");

    await click(intelDirBtn);
    assert.equal(intelDirBtn?.getAttribute("data-direction"), "asc");
    assert.equal(rowIds()[0], "lmstudio/compact-2b-q8");
    // Unrated models stay at the end even in ascending order
    const lastFour = rowIds().slice(-4);
    assert.ok(lastFour.includes("orvlet/bge-embed"));
    assert.ok(lastFour.includes("orvlet/flux-image"));
    assert.ok(lastFour.includes("library/unrated-minimal"));
    assert.ok(lastFour.includes("library/unquantized-mystery-chat"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("overall sort breaks ties by headline pillars so a strictly dominated model never outranks a better one", () => {
  const dominated = makeModel({ id: "library/alpha-q6", name: "Alpha-35B-Q6", quantization: "6-bit", sizeBytes: 28 * GIB, contextTokens: 262_144 });
  const superior = makeModel({ id: "library/zeta-q4", name: "Zeta-35B-Q4", quantization: "4-bit", sizeBytes: 20 * GIB, contextTokens: 262_144 });
  const [eDom, eSup] = evaluateLibraryModels({
    models: [dominated, superior],
    memoryTotalBytes: 128 * GIB,
    estimateContext: 32_768,
  });
  const tiedDom = { ...eDom!, scores: { ...eDom!.scores, overall: 81, intelligence: 93, speed: 37, fit: 90 } };
  const tiedSup = { ...eSup!, scores: { ...eSup!.scores, overall: 81, intelligence: 94, speed: 43, fit: 92 } };
  const sorted = sortEvaluatedLibraryModels([tiedDom, tiedSup], "overall", "desc");
  assert.deepEqual(
    sorted.map((entry) => entry.model.id),
    ["library/zeta-q4", "library/alpha-q6"],
  );
});

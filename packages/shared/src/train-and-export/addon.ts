/**
 * The optional Python add-on for Train and export (specs/train-and-export.md, "Python add-on").
 * Pure: the pinned package sets, the probe answer's shape and what an interpreter can do.
 */
import { z } from "zod";

export interface AddonPackage {
  readonly name: string;
  readonly version: string;
  /** Installed size measured from an installation of exactly this version on macOS arm64. */
  readonly installedBytes: number;
  /** A direct wheel URL for a package that is not on the Python Package Index (a spaCy model); pip installs `name @ url`. */
  readonly url?: string;
}

/**
 * `mlx-lm` and its dependency closure, pinned to the set verified on 2026-09-26 (Python 3.14, macOS
 * 27 arm64). Installed with `--no-deps`, so nothing else is resolved.
 */
export const TRAINING_ADDON_PACKAGES: readonly AddonPackage[] = [
  { name: "mlx-lm", version: "0.31.3", installedBytes: 1_549_398 },
  { name: "mlx", version: "0.32.2", installedBytes: 2_129_585 },
  { name: "mlx-metal", version: "0.32.2", installedBytes: 209_227_654 },
  { name: "numpy", version: "2.5.3", installedBytes: 20_578_218 },
  { name: "transformers", version: "5.17.0", installedBytes: 49_086_129 },
  { name: "tokenizers", version: "0.23.2", installedBytes: 9_965_732 },
  { name: "huggingface-hub", version: "1.33.0", installedBytes: 3_273_208 },
  { name: "hf-xet", version: "1.6.0", installedBytes: 8_151_696 },
  { name: "safetensors", version: "0.8.0", installedBytes: 1_211_816 },
  { name: "sentencepiece", version: "0.2.2", installedBytes: 3_525_706 },
  { name: "protobuf", version: "7.36.2", installedBytes: 1_656_258 },
  { name: "pyyaml", version: "6.0.3", installedBytes: 604_245 },
  { name: "jinja2", version: "3.1.6", installedBytes: 494_554 },
  { name: "markupsafe", version: "3.0.3", installedBytes: 72_796 },
  { name: "regex", version: "2026.9.10", installedBytes: 1_249_961 },
  { name: "packaging", version: "26.3", installedBytes: 496_842 },
  { name: "filelock", version: "4.0.3", installedBytes: 376_679 },
  { name: "fsspec", version: "2026.6.0", installedBytes: 738_007 },
  { name: "tqdm", version: "4.70.1", installedBytes: 230_923 },
  { name: "typer", version: "0.27.2", installedBytes: 484_300 },
  { name: "click", version: "8.5.0", installedBytes: 446_081 },
  { name: "rich", version: "15.0.0", installedBytes: 1_237_756 },
  { name: "pygments", version: "2.21.0", installedBytes: 4_592_619 },
  { name: "markdown-it-py", version: "4.2.0", installedBytes: 238_488 },
  { name: "mdurl", version: "0.1.2", installedBytes: 22_522 },
  { name: "shellingham", version: "1.5.4", installedBytes: 17_427 },
  { name: "annotated-doc", version: "0.0.5", installedBytes: 8_855 },
  { name: "httpx", version: "0.28.1", installedBytes: 293_433 },
  { name: "httpcore", version: "1.0.9", installedBytes: 285_071 },
  { name: "h11", version: "0.16.0", installedBytes: 102_693 },
  { name: "anyio", version: "4.15.1", installedBytes: 534_969 },
  { name: "idna", version: "3.20", installedBytes: 341_262 },
  { name: "certifi", version: "2026.7.22", installedBytes: 247_978 },
  { name: "typing-extensions", version: "4.16.0", installedBytes: 182_342 },
];

/** PyTorch for llama.cpp's `convert_hf_to_gguf.py`; only with the GGUF conversion option. */
export const GGUF_CONVERSION_ADDON_PACKAGES: readonly AddonPackage[] = [
  { name: "torch", version: "2.14.0", installedBytes: 522_713_322 },
  { name: "sympy", version: "1.14.0", installedBytes: 26_696_836 },
  { name: "networkx", version: "3.7", installedBytes: 7_237_766 },
  { name: "mpmath", version: "1.3.0", installedBytes: 1_942_522 },
  { name: "setuptools", version: "84.0.0", installedBytes: 2_740_124 },
];

/**
 * Speech training packages; deliberately excludes audio-device libraries so the worker cannot open a microphone.
 * Pins are documented in specs/audio-adapter-training-v153-row-1558.md.
 */
export const AUDIO_TRAINING_ADDON_PACKAGES: readonly AddonPackage[] = [
  { name: "mlx-audio", version: "0.4.8", installedBytes: 17_221_959 },
  { name: "miniaudio", version: "1.71", installedBytes: 1_126_728 },
  { name: "cffi", version: "2.1.0", installedBytes: 1_058_225 },
  { name: "scipy", version: "1.18.0", installedBytes: 98_141_878 },
];


/**
 * `mlx-vlm` 0.7.12 and its whole dependency closure for the document parsers (OXR, Nemotron Parse; row 2634,
 * specs/document-parser-library.md), measured on 2026-11-09 from a fresh Python 3.12 environment on macOS arm64. Installed with
 * `--no-deps`. Names that the training set also pins take these versions when document parsers are included.
 */
export const DOCUMENT_PARSER_ADDON_PACKAGES: readonly AddonPackage[] = [
  { name: "aiohappyeyeballs", version: "2.7.1", installedBytes: 40200 },
  { name: "aiohttp", version: "3.14.5", installedBytes: 2064846 },
  { name: "aiosignal", version: "1.4.0", installedBytes: 17368 },
  { name: "annotated-doc", version: "0.0.5", installedBytes: 9703 },
  { name: "annotated-types", version: "0.8.0", installedBytes: 36539 },
  { name: "anyio", version: "4.16.0", installedBytes: 553209 },
  { name: "attrs", version: "26.1.0", installedBytes: 233865 },
  { name: "certifi", version: "2026.10.23", installedBytes: 244811 },
  { name: "cffi", version: "2.1.1", installedBytes: 616383 },
  { name: "charset-normalizer", version: "3.5.2", installedBytes: 1126298 },
  { name: "click", version: "8.5.1", installedBytes: 450012 },
  { name: "cryptography", version: "50.0.2", installedBytes: 11011288 },
  { name: "datasets", version: "5.1.0", installedBytes: 2398912 },
  { name: "dill", version: "0.4.1", installedBytes: 371987 },
  { name: "fastapi", version: "0.162.2", installedBytes: 898170 },
  { name: "filelock", version: "4.2.9", installedBytes: 587172 },
  { name: "frozenlist", version: "1.8.0", installedBytes: 184982 },
  { name: "fsspec", version: "2026.7.0", installedBytes: 752611 },
  { name: "h11", version: "0.16.0", installedBytes: 104105 },
  { name: "hf-xet", version: "1.8.0", installedBytes: 7798696 },
  { name: "httpcore2", version: "2.16.0", installedBytes: 307210 },
  { name: "httpx2", version: "2.16.0", installedBytes: 412995 },
  { name: "huggingface-hub", version: "2.4.0", installedBytes: 0 },
  { name: "idna", version: "3.20", installedBytes: 342631 },
  { name: "jinja2", version: "3.1.6", installedBytes: 497066 },
  { name: "llguidance", version: "1.9.1", installedBytes: 8209160 },
  { name: "markdown-it-py", version: "4.2.0", installedBytes: 245282 },
  { name: "markupsafe", version: "3.0.4", installedBytes: 73985 },
  { name: "mdurl", version: "0.1.2", installedBytes: 23480 },
  { name: "miniaudio", version: "1.72", installedBytes: 1082383 },
  { name: "mlx", version: "0.32.4", installedBytes: 2287339 },
  { name: "mlx-audio", version: "0.6.4", installedBytes: 9371523 },
  { name: "mlx-metal", version: "0.32.4", installedBytes: 241595285 },
  { name: "mlx-vlm", version: "0.7.12", installedBytes: 13162898 },
  { name: "multidict", version: "7.2.1", installedBytes: 381508 },
  { name: "multiprocess", version: "0.70.19", installedBytes: 552463 },
  { name: "numpy", version: "2.5.4", installedBytes: 20598889 },
  { name: "opencv-python", version: "5.0.0.93", installedBytes: 125125132 },
  { name: "opentelemetry-api", version: "1.45.2", installedBytes: 196969 },
  { name: "packaging", version: "26.3", installedBytes: 499357 },
  { name: "pandas", version: "3.1.1", installedBytes: 43384098 },
  { name: "pillow", version: "13.0.0", installedBytes: 11967486 },
  { name: "propcache", version: "0.5.4", installedBytes: 186902 },
  { name: "pyarrow", version: "26.0.1", installedBytes: 130094133 },
  { name: "pycparser", version: "3.12", installedBytes: 262288 },
  { name: "pydantic", version: "2.14.3", installedBytes: 1987218 },
  { name: "pydantic-core", version: "2.50.4", installedBytes: 0 },
  { name: "pygments", version: "2.21.0", installedBytes: 4621748 },
  { name: "python-dateutil", version: "4.0.0", installedBytes: 324489 },
  { name: "python-multipart", version: "0.0.33", installedBytes: 111341 },
  { name: "pyyaml", version: "6.0.3", installedBytes: 606237 },
  { name: "regex", version: "2026.11.9", installedBytes: 1271078 },
  { name: "requests", version: "2.34.2", installedBytes: 234577 },
  { name: "rich", version: "15.0.0", installedBytes: 1245988 },
  { name: "safetensors", version: "0.8.0", installedBytes: 1213241 },
  { name: "scipy", version: "1.18.1", installedBytes: 70475570 },
  { name: "sentencepiece", version: "0.2.3", installedBytes: 3448317 },
  { name: "shellingham", version: "1.5.4", installedBytes: 18663 },
  { name: "sounddevice", version: "0.5.6", installedBytes: 2173682 },
  { name: "starlette", version: "1.10.0", installedBytes: 275863 },
  { name: "tokenizers", version: "0.23.3", installedBytes: 9991742 },
  { name: "tqdm", version: "4.70.1", installedBytes: 234039 },
  { name: "transformers", version: "5.22.2", installedBytes: 52144257 },
  { name: "truststore", version: "0.10.5", installedBytes: 63217 },
  { name: "typer", version: "0.28.0", installedBytes: 487991 },
  { name: "typing-extensions", version: "4.16.0", installedBytes: 0 },
  { name: "typing-inspection", version: "0.4.5", installedBytes: 55462 },
  { name: "tzdata", version: "2026.6", installedBytes: 582614 },
  { name: "urllib3", version: "2.8.0", installedBytes: 450637 },
  { name: "uvicorn", version: "0.54.0", installedBytes: 294752 },
  { name: "websockets", version: "17.4", installedBytes: 850058 },
  { name: "xxhash", version: "4.1.0", installedBytes: 143986 },
  { name: "yarl", version: "1.25.1", installedBytes: 367515 },
];


/**
 * What the speech models need beyond the document-parser environment (row 2923): Kokoro's English phonemizer (misaki, spaCy and its
 * English model, espeak-ng) with no PyTorch. The spaCy model is installed from its pinned wheel here, during the approved install, so
 * nothing is downloaded when a voice is used. Measured on 2026-11-09 from a Python 3.12 environment built from the document set.
 */
export const SPEECH_MODEL_ADDON_PACKAGES: readonly AddonPackage[] = [
  { name: "addict", version: "2.4.0", installedBytes: 8047 },
  { name: "babel", version: "2.18.0", installedBytes: 30909877 },
  { name: "blis", version: "1.3.4", installedBytes: 4261749 },
  { name: "catalogue", version: "2.0.10", installedBytes: 52846 },
  { name: "cloudpathlib", version: "0.26.0", installedBytes: 225458 },
  { name: "cloudpickle", version: "3.1.2", installedBytes: 69173 },
  { name: "confection", version: "1.3.4", installedBytes: 117381 },
  { name: "csvw", version: "4.2.0", installedBytes: 237534 },
  { name: "cymem", version: "2.0.16", installedBytes: 165313 },
  { name: "dlinfo", version: "2.0.0", installedBytes: 5034 },
  { name: "docopt", version: "0.6.2", installedBytes: 39995 },
  { name: "en-core-web-sm", version: "3.8.0", installedBytes: 15252156, url: "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl" },
  { name: "espeakng-loader", version: "0.2.4", installedBytes: 19925591 },
  { name: "httpcore", version: "1.0.9", installedBytes: 288194 },
  { name: "httpx", version: "0.28.1", installedBytes: 295864 },
  { name: "isodate", version: "0.7.2", installedBytes: 63307 },
  { name: "joblib", version: "1.6.0", installedBytes: 922076 },
  { name: "jsonschema", version: "4.26.0", installedBytes: 476666 },
  { name: "jsonschema-specifications", version: "2025.9.1", installedBytes: 47479 },
  { name: "language-tags", version: "1.3.2", installedBytes: 1579244 },
  { name: "misaki", version: "0.9.4", installedBytes: 15050141 },
  { name: "murmurhash", version: "1.0.16", installedBytes: 102671 },
  { name: "num2words", version: "0.5.14", installedBytes: 545356 },
  { name: "phonemizer-fork", version: "3.3.2", installedBytes: 227731 },
  { name: "preshed", version: "3.0.15", installedBytes: 531949 },
  { name: "pyparsing", version: "3.3.3", installedBytes: 489173 },
  { name: "rdflib", version: "7.6.0", installedBytes: 2360954 },
  { name: "referencing", version: "0.37.0", installedBytes: 115554 },
  { name: "rfc3986", version: "1.5.0", installedBytes: 103906 },
  { name: "rpds-py", version: "2026.9.1", installedBytes: 989920 },
  { name: "segments", version: "2.4.0", installedBytes: 42209 },
  { name: "setuptools", version: "84.2.1", installedBytes: 3002952 },
  { name: "smart-open", version: "9.0.3", installedBytes: 237130 },
  { name: "spacy", version: "3.8.18", installedBytes: 20377641 },
  { name: "spacy-legacy", version: "3.0.12", installedBytes: 81129 },
  { name: "spacy-loggers", version: "1.0.5", installedBytes: 78281 },
  { name: "srsly", version: "2.5.6", installedBytes: 3573668 },
  { name: "termcolor", version: "3.3.0", installedBytes: 18693 },
  { name: "thinc", version: "8.3.14", installedBytes: 2636369 },
  { name: "uritemplate", version: "4.2.0", installedBytes: 33561 },
  { name: "wasabi", version: "1.1.3", installedBytes: 99806 },
  { name: "weasel", version: "1.0.1", installedBytes: 129334 },
  { name: "wrapt", version: "2.5.2", installedBytes: 507858 },
];

/** The oldest mlx-vlm that has the OXR and Nemotron Parse architectures. */
export const DOCUMENT_PARSER_MINIMUM_MLX_VLM = "0.7.12";
/** mlx-audio in the same environment: the speech models need at least this. */
export const DOCUMENT_PARSER_MINIMUM_MLX_AUDIO = "0.6.2";

/** The managed environment's base interpreter must be at least this (numpy 2.5.3 requires 3.12). */
export const MANAGED_ENVIRONMENT_MINIMUM_PYTHON = "3.12";
export const ADDON_MINIMUM_PYTHON = "3.10";
export const ADDON_MINIMUM_MLX_LM = "0.31.0";

export function addonPackages(includeGgufConversion: boolean, includeAudioTraining = false, includeDocumentParsers = false, includeSpeechModels = false): readonly AddonPackage[] {
  const documentNames = new Set(includeDocumentParsers || includeSpeechModels ? DOCUMENT_PARSER_ADDON_PACKAGES.map((item) => item.name) : []);
  const speechNames = new Set(includeSpeechModels ? SPEECH_MODEL_ADDON_PACKAGES.map((item) => item.name) : []);
  return [
    ...TRAINING_ADDON_PACKAGES.filter((item) => !documentNames.has(item.name) && !speechNames.has(item.name)),
    ...(includeGgufConversion ? GGUF_CONVERSION_ADDON_PACKAGES.filter((item) => !speechNames.has(item.name)) : []),
    ...(includeAudioTraining ? AUDIO_TRAINING_ADDON_PACKAGES.filter((item) => !documentNames.has(item.name)) : []),
    ...(includeDocumentParsers || includeSpeechModels ? DOCUMENT_PARSER_ADDON_PACKAGES.filter((item) => !speechNames.has(item.name)) : []),
    ...(includeSpeechModels ? SPEECH_MODEL_ADDON_PACKAGES : []),
  ];
}

export function addonInstalledBytes(packages: readonly AddonPackage[]): number {
  return packages.reduce((sum, item) => sum + item.installedBytes, 0);
}

/** `pip install` requirement arguments: exact pins only. */
export function addonRequirementArguments(packages: readonly AddonPackage[]): string[] {
  return packages.map((item) => (item.url ? `${item.name} @ ${item.url}` : `${item.name}==${item.version}`));
}

const packageVersion = z.string().max(64).nullable();

/** The worker's `probe` answer (orvlet_train.py). */
export const pythonProbeSchema = z
  .object({
    event: z.literal("probe"),
    protocol: z.literal(1),
    python: z.string().regex(/^\d+\.\d+\.\d+$/u),
    executable: z.string().max(4096),
    prefix: z.string().max(4096),
    virtualEnvironment: z.boolean(),
    machine: z.string().max(64),
    packages: z.record(z.string().max(64), packageVersion),
    /** Model types this interpreter's mlx-lm can load (specs/training-evaluation-v153-row1423.md). */
    mlxLmArchitectures: z.array(z.string().min(1).max(64)).max(1000).optional(),
  })
  .strict();
export type PythonProbe = z.infer<typeof pythonProbeSchema>;

export interface AddonCapability {
  readonly ok: boolean;
  /** Why not, naming what to install. */
  readonly reason?: string;
}

export interface PythonAssessment {
  readonly python: string;
  readonly executable: string;
  readonly training: AddonCapability;
  readonly ggufConversion: AddonCapability;
  /** Core ML weight palettization of a sentence encoder (specs/coreml-palettization-row-1185.md); absent in older assessments. */
  readonly coremlPalettization?: AddonCapability;
  /** Speech-recognition adapter training (row 1558); absent in older assessments. */
  readonly audioTraining?: AddonCapability;
  /** Vision-language adapter training (row 1557): needs `mlx` and `mlx-vlm`; the managed add-on does not install them. */
  readonly visionLanguage?: AddonCapability;
  /** Document parsers (row 2634): needs mlx, transformers and an mlx-vlm with the OXR and Nemotron Parse architectures. */
  readonly documentParsing?: AddonCapability;
  /** Speech recognition and voice models (row 2923): needs mlx and mlx-audio; the document-parser environment installs both. */
  readonly speechModels?: AddonCapability;
  readonly packages: Readonly<Record<string, string | null>>;
  /** Model types mlx-lm can load in this interpreter; absent when the probe predates the list. */
  readonly mlxLmArchitectures?: readonly string[];
}

/** Compares dotted versions numerically; non-numeric parts (`rc1`) count as 0. */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/u).map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

const CONVERSION_PACKAGES = ["torch", "numpy", "safetensors", "sentencepiece", "transformers"] as const;
/** coremltools converts, palettizes and reloads; torch holds the encoder and runs training-aware palettization. */
const COREML_PALETTIZATION_PACKAGES = ["coremltools", "torch", "numpy", "safetensors", "tokenizers"] as const;
export const ADDON_MINIMUM_COREMLTOOLS = "8.0";

/** What an interpreter can do for Train and export, from its probe. */
export function assessPythonProbe(probe: PythonProbe): PythonAssessment {
  const packages = probe.packages;
  const base: AddonCapability | undefined =
    probe.machine !== "arm64"
      ? { ok: false, reason: `This Python runs as ${probe.machine}; MLX needs an arm64 Python.` }
      : compareVersions(probe.python, ADDON_MINIMUM_PYTHON) < 0
        ? { ok: false, reason: `Python ${probe.python} is too old; use ${ADDON_MINIMUM_PYTHON} or later.` }
        : undefined;
  const mlxLm = packages["mlx-lm"];
  const training: AddonCapability =
    base ??
    (!mlxLm || !packages["mlx"]
      ? { ok: false, reason: `This Python has no mlx-lm. Install mlx-lm ${ADDON_MINIMUM_MLX_LM} or later in it, or create Orvlet's environment.` }
      : compareVersions(mlxLm, ADDON_MINIMUM_MLX_LM) < 0
        ? { ok: false, reason: `mlx-lm ${mlxLm} is too old; ${ADDON_MINIMUM_MLX_LM} or later is needed.` }
        : { ok: true });
  const missing = CONVERSION_PACKAGES.filter((name) => !packages[name]);
  const ggufConversion: AddonCapability =
    base ??
    (missing.length > 0
      ? { ok: false, reason: `GGUF conversion needs ${missing.join(", ")} in this Python.` }
      : { ok: true });
  const missingPalettization = COREML_PALETTIZATION_PACKAGES.filter((name) => !packages[name]);
  const coremltools = packages["coremltools"];
  const coremlPalettization: AddonCapability =
    base ??
    (missingPalettization.length > 0
      ? { ok: false, reason: `Core ML palettization needs ${missingPalettization.join(", ")} in this Python.` }
      : coremltools && compareVersions(coremltools, ADDON_MINIMUM_COREMLTOOLS) < 0
        ? { ok: false, reason: `coremltools ${coremltools} is too old; ${ADDON_MINIMUM_COREMLTOOLS} or later is needed.` }
        : { ok: true });
  const missingAudio = ["mlx", "mlx-audio", "miniaudio"].filter((name) => !packages[name]);
  const audioTraining: AddonCapability =
    base ??
    (missingAudio.length > 0
      ? { ok: false, reason: `Speech training needs ${missingAudio.join(", ")} in this Python. Create Orvlet's environment with speech training, or install them in it.` }
      : { ok: true });
  const visionLanguage: AddonCapability =
    base ??
    (!packages["mlx"] || !packages["mlx-vlm"]
      ? { ok: false, reason: "This Python has no mlx-vlm. Vision-language training needs mlx and mlx-vlm in the selected Python; Orvlet's managed environment does not install them." }
      : { ok: true });
  const mlxVlm = packages["mlx-vlm"];
  const documentParsing: AddonCapability =
    base ??
    (!packages["mlx"] || !mlxVlm || !packages["transformers"]
      ? { ok: false, reason: `This Python is missing ${["mlx", "mlx-vlm", "transformers"].filter((name) => !packages[name]).join(", ")}, which the document parsers need.` }
      : compareVersions(mlxVlm, DOCUMENT_PARSER_MINIMUM_MLX_VLM) < 0
        ? { ok: false, reason: `mlx-vlm ${mlxVlm} is too old for OXR and Nemotron Parse; ${DOCUMENT_PARSER_MINIMUM_MLX_VLM} or later is needed.` }
        : { ok: true });
  const mlxAudio = packages["mlx-audio"];
  const speechModels: AddonCapability =
    base ??
    (!packages["mlx"] || !mlxAudio
      ? { ok: false, reason: `This Python is missing ${["mlx", "mlx-audio"].filter((name) => !packages[name]).join(", ")}, which the speech models need.` }
      : compareVersions(mlxAudio, DOCUMENT_PARSER_MINIMUM_MLX_AUDIO) < 0
        ? { ok: false, reason: `mlx-audio ${mlxAudio} is too old for these speech models; ${DOCUMENT_PARSER_MINIMUM_MLX_AUDIO} or later is needed.` }
        : { ok: true });
  return {
    python: probe.python,
    executable: probe.executable,
    training,
    ggufConversion,
    coremlPalettization,
    audioTraining,
    visionLanguage,
    documentParsing,
    speechModels,
    packages,
    ...(probe.mlxLmArchitectures ? { mlxLmArchitectures: probe.mlxLmArchitectures } : {}),
  };
}

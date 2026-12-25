// Local files of the escalation classifier (row 1717; specs/escalation-classifier.md). Everything
// lives under `{ORVLET_DATA_BASE_DIR or home}/.orvlet/routing/escalation/`, mode 0600, and is never
// sent anywhere. Decisions and labels are append-only JSONL; the registration, the classifier, its
// evaluation and the promotion are single JSON files bound to each other by SHA-256.
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  ESCALATION_FEATURE_NAMES,
  ESCALATION_FEATURES_VERSION,
  EscalationClassifierError,
  escalationArtifactSchema,
  escalationEvaluationSchema,
  escalationPromotionRefusal,
  escalationRegistrationSchema,
  evaluateEscalationShadow,
  labeledDecisions,
  routingDecisionRecordSchema,
  routingLabelSchema,
  trainEscalationClassifier,
  trainingSet,
  type EscalationArtifact,
  type EscalationEvaluation,
  type EscalationRegistration,
  type EscalationRuntimePort,
  type RoutingDecisionRecord,
  type RoutingLabel,
} from "./escalation-classifier.js";

/** At most this many decisions and labels are read (newest kept); the files are small. */
export const ESCALATION_MAX_RECORDS = 10_000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;

export const escalationPromotionSchema = z
  .object({
    version: z.literal(1),
    promotedAt: z.number().int().nonnegative(),
    registrationHash: z.string().regex(/^[0-9a-f]{64}$/u),
    artifactHash: z.string().regex(/^[0-9a-f]{64}$/u),
    evaluationHash: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type EscalationPromotion = z.infer<typeof escalationPromotionSchema>;

export function defaultEscalationDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "routing", "escalation");
}

/** Canonical JSON (sorted keys) SHA-256: the binding between registration, classifier and evaluation. */
export function canonicalSha256(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonical((input as Record<string, unknown>)[key])]));
    }
    return input;
  };
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export interface EscalationStore {
  dir: string;
  appendDecision(record: RoutingDecisionRecord): Promise<void>;
  readDecisions(): Promise<RoutingDecisionRecord[]>;
  appendLabel(label: RoutingLabel): Promise<void>;
  readLabels(): Promise<RoutingLabel[]>;
  readRegistration(): Promise<{ registration: EscalationRegistration; hash: string } | undefined>;
  register(registration: EscalationRegistration): Promise<{ hash: string }>;
  readArtifact(): Promise<{ artifact: EscalationArtifact; hash: string } | undefined>;
  train(at: number): Promise<{ artifact: EscalationArtifact; hash: string }>;
  readEvaluation(): Promise<{ evaluation: EscalationEvaluation; hash: string } | undefined>;
  evaluate(at: number): Promise<{ evaluation: EscalationEvaluation; hash: string }>;
  readPromotion(): Promise<EscalationPromotion | undefined>;
  promote(at: number): Promise<EscalationPromotion>;
  /** The classifier the runtime may use: always for shadow records, applied only when promoted. */
  loadForRuntime(): Promise<{ artifact: EscalationArtifact; artifactHash: string; promoted: boolean; threshold: number } | undefined>;
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

async function readJson(path: string): Promise<unknown | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_FILE_BYTES) return undefined;
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

async function readJsonl<T>(path: string, schema: z.ZodType<T>): Promise<T[]> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_FILE_BYTES) return [];
  const rows: T[] = [];
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success) rows.push(parsed.data);
    } catch {
      // A torn or edited line is skipped; it never stops the others.
    }
  }
  return rows.slice(-ESCALATION_MAX_RECORDS);
}

export function createEscalationStore(dir: string = defaultEscalationDir()): EscalationStore {
  const paths = {
    decisions: join(dir, "decisions.jsonl"),
    labels: join(dir, "labels.jsonl"),
    registration: join(dir, "registration.json"),
    artifact: join(dir, "classifier.json"),
    evaluation: join(dir, "evaluation.json"),
    promotion: join(dir, "promotion.json"),
  };
  const append = async (path: string, value: unknown) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  };
  const store: EscalationStore = {
    dir,
    async appendDecision(record) {
      await append(paths.decisions, routingDecisionRecordSchema.parse(record));
    },
    readDecisions: () => readJsonl(paths.decisions, routingDecisionRecordSchema),
    async appendLabel(label) {
      await append(paths.labels, routingLabelSchema.parse(label));
    },
    readLabels: () => readJsonl(paths.labels, routingLabelSchema),
    async readRegistration() {
      const parsed = escalationRegistrationSchema.safeParse(await readJson(paths.registration));
      return parsed.success ? { registration: parsed.data, hash: canonicalSha256(parsed.data) } : undefined;
    },
    async register(registration) {
      const valid = escalationRegistrationSchema.parse(registration);
      const existing = await store.readRegistration();
      const hash = canonicalSha256(valid);
      if (existing && existing.hash !== hash) {
        // The rule is frozen once a classifier exists under it, and for good once results exist.
        if (await store.readEvaluation()) {
          throw new EscalationClassifierError("Results exist under the registered rule; it cannot be changed. Delete the escalation folder to start a new study.");
        }
        if (await store.readArtifact()) {
          throw new EscalationClassifierError("A classifier was trained under the registered rule; it cannot be changed. Delete the escalation folder to start a new study.");
        }
      }
      await atomicJson(paths.registration, valid);
      return { hash };
    },
    async readArtifact() {
      const parsed = escalationArtifactSchema.safeParse(await readJson(paths.artifact));
      return parsed.success ? { artifact: parsed.data, hash: canonicalSha256(parsed.data) } : undefined;
    },
    async train(at) {
      const registered = await store.readRegistration();
      if (!registered) throw new EscalationClassifierError("Register the evaluation rule before training (orvlet routing escalation register).");
      if (await store.readEvaluation()) {
        throw new EscalationClassifierError("This study's held-out evaluation was already used. Start a new study (new folder) for a new classifier.");
      }
      const labeled = labeledDecisions(await store.readDecisions(), await store.readLabels());
      const training = trainingSet(registered.registration, labeled);
      if (training.length < registered.registration.minTrainExamples) {
        throw new EscalationClassifierError(
          `Only ${training.length} labeled decisions are in the training split; the registration needs ${registered.registration.minTrainExamples}. Label more decisions first.`,
        );
      }
      const positives = training.filter((item) => item.label.needsEscalation).length;
      if (positives === 0 || positives === training.length) {
        throw new EscalationClassifierError("The training split has only one kind of label; a classifier would learn nothing.");
      }
      const model = trainEscalationClassifier(training.map((item) => ({ vector: item.decision.features, label: item.label.needsEscalation })));
      const artifact: EscalationArtifact = escalationArtifactSchema.parse({
        version: 1,
        registrationHash: registered.hash,
        featuresVersion: ESCALATION_FEATURES_VERSION,
        featureNames: [...ESCALATION_FEATURE_NAMES],
        ...model,
        trainedAt: at,
        trainedOn: { examples: training.length, positives, decisionIds: training.map((item) => item.decision.id) },
      });
      await atomicJson(paths.artifact, artifact);
      return { artifact, hash: canonicalSha256(artifact) };
    },
    async readEvaluation() {
      const parsed = escalationEvaluationSchema.safeParse(await readJson(paths.evaluation));
      return parsed.success ? { evaluation: parsed.data, hash: canonicalSha256(parsed.data) } : undefined;
    },
    async evaluate(at) {
      const registered = await store.readRegistration();
      const trained = await store.readArtifact();
      if (!registered || !trained) throw new EscalationClassifierError("Register the rule and train a classifier first.");
      if (await store.readEvaluation()) {
        throw new EscalationClassifierError("The held-out evaluation runs once per classifier; its result is already recorded.");
      }
      const evaluation = evaluateEscalationShadow({
        registration: registered.registration,
        registrationHash: registered.hash,
        artifact: trained.artifact,
        artifactHash: trained.hash,
        labeled: labeledDecisions(await store.readDecisions(), await store.readLabels()),
        at,
      });
      await atomicJson(paths.evaluation, evaluation);
      return { evaluation, hash: canonicalSha256(evaluation) };
    },
    async readPromotion() {
      const parsed = escalationPromotionSchema.safeParse(await readJson(paths.promotion));
      return parsed.success ? parsed.data : undefined;
    },
    async promote(at) {
      const registered = await store.readRegistration();
      const trained = await store.readArtifact();
      const evaluated = await store.readEvaluation();
      const refusal = escalationPromotionRefusal({
        registrationHash: registered?.hash,
        artifactHash: trained?.hash,
        evaluation: evaluated?.evaluation,
      });
      if (refusal) throw new EscalationClassifierError(refusal);
      const promotion = escalationPromotionSchema.parse({
        version: 1,
        promotedAt: at,
        registrationHash: registered!.hash,
        artifactHash: trained!.hash,
        evaluationHash: evaluated!.hash,
      });
      await atomicJson(paths.promotion, promotion);
      return promotion;
    },
    async loadForRuntime() {
      const [registered, trained, evaluated, promotion] = await Promise.all([
        store.readRegistration(),
        store.readArtifact(),
        store.readEvaluation(),
        store.readPromotion(),
      ]);
      if (!registered || !trained || trained.artifact.registrationHash !== registered.hash) return undefined;
      // A promotion counts only while every file it was made from is unchanged and still passes the gate.
      const promoted = Boolean(
        promotion &&
          evaluated &&
          promotion.registrationHash === registered.hash &&
          promotion.artifactHash === trained.hash &&
          promotion.evaluationHash === evaluated.hash &&
          escalationPromotionRefusal({ registrationHash: registered.hash, artifactHash: trained.hash, evaluation: evaluated.evaluation }) === null,
      );
      return { artifact: trained.artifact, artifactHash: trained.hash, promoted, threshold: registered.registration.threshold };
    },
  };
  return store;
}

/** The runtime's view of the store: read the classifier, append decisions. */
export function createEscalationRuntimePort(store: EscalationStore): EscalationRuntimePort {
  return {
    load: () => store.loadForRuntime(),
    record: (record) => store.appendDecision(record),
  };
}

import { z } from "zod";

/**
 * Per-domain expert routing (row 2825, specs/model-studio-route-row2825.md). A route is several small experts
 * (adapters of one base) and a router trained on each expert's own training prompts. The router is a hashed
 * bag-of-words naive Bayes classifier, so it is small, deterministic and needs no model call. Pure.
 */
export const ROUTER_BUCKETS = 2048;
export const ROUTE_MAX_EXPERTS = 6;

export const routerModelSchema = z.strictObject({
  version: z.literal(1),
  buckets: z.literal(ROUTER_BUCKETS),
  domains: z.array(z.string().min(1).max(64)).min(2).max(ROUTE_MAX_EXPERTS),
  /** log P(domain) and log P(bucket | domain), Laplace-smoothed. */
  logPrior: z.array(z.number().finite()),
  logLikelihood: z.array(z.array(z.number().finite()).length(ROUTER_BUCKETS)),
});
export type RouterModel = z.infer<typeof routerModelSchema>;

const fnv = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
};

/** Hashed unigram and bigram buckets of a text. */
export function routerFeatures(text: string): number[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_']+/gu) ?? [];
  const features = words.map((word) => fnv(word) % ROUTER_BUCKETS);
  for (let index = 1; index < words.length; index += 1) features.push(fnv(`${words[index - 1]} ${words[index]}`) % ROUTER_BUCKETS);
  return features;
}

export function trainRouter(examples: readonly { domain: string; text: string }[]): RouterModel {
  const domains = [...new Set(examples.map((example) => example.domain))];
  if (domains.length < 2) throw new Error("A router needs examples from at least two domains.");
  const counts = domains.map(() => Array.from({ length: ROUTER_BUCKETS }, () => 0));
  const docs = domains.map(() => 0);
  for (const example of examples) {
    const row = domains.indexOf(example.domain);
    docs[row]! += 1;
    for (const feature of routerFeatures(example.text)) counts[row]![feature]! += 1;
  }
  const total = docs.reduce((sum, value) => sum + value, 0);
  return {
    version: 1,
    buckets: ROUTER_BUCKETS,
    domains,
    logPrior: docs.map((value) => Math.log((value + 1) / (total + domains.length))),
    logLikelihood: counts.map((row) => {
      const sum = row.reduce((a, b) => a + b, 0);
      return row.map((value) => Math.log((value + 1) / (sum + ROUTER_BUCKETS)));
    }),
  };
}

export function routeText(model: RouterModel, text: string): { domain: string; index: number } {
  const features = routerFeatures(text);
  let best = 0;
  let bestScore = -Infinity;
  model.domains.forEach((_, row) => {
    let score = model.logPrior[row]!;
    for (const feature of features) score += model.logLikelihood[row]![feature]!;
    if (score > bestScore) { bestScore = score; best = row; }
  });
  return { domain: model.domains[best]!, index: best };
}

export function routerAccuracy(model: RouterModel, labelled: readonly { domain: string; text: string }[]): number {
  return labelled.length === 0 ? 0 : labelled.filter((item) => routeText(model, item.text).domain === item.domain).length / labelled.length;
}

/** Deterministic split: every fifth example (offset by domain order) is held out for the router's accuracy. */
export function splitRouterExamples<T extends { domain: string }>(examples: readonly T[]): { train: T[]; held: T[] } {
  const train: T[] = [];
  const held: T[] = [];
  const seen = new Map<string, number>();
  for (const example of examples) {
    const n = seen.get(example.domain) ?? 0;
    seen.set(example.domain, n + 1);
    (n % 5 === 4 ? held : train).push(example);
  }
  return { train, held };
}

/** The text a training or evaluation row shows the router: prompt, user turns, or the plain text. */
export function rowText(row: unknown): string {
  if (!row || typeof row !== "object") return "";
  const value = row as Record<string, unknown>;
  if (typeof value.prompt === "string") return value.prompt;
  if (Array.isArray(value.messages)) return value.messages.filter((m): m is { role: string; content: string } => typeof m === "object" && m !== null && (m as { role?: unknown }).role === "user" && typeof (m as { content?: unknown }).content === "string").map((m) => m.content).join(" ");
  if (typeof value.text === "string") return value.text;
  return "";
}

export interface RouteEvaluation {
  readonly rows: number;
  /** Mean per-example held-out loss of the general model, of the routed experts, and of each expert alone. */
  readonly generalLoss: number;
  readonly routedLoss: number;
  readonly expertLoss: Readonly<Record<string, number>>;
  readonly routedTo: Readonly<Record<string, number>>;
  readonly routerHeldOutAccuracy: number;
  readonly routerHeldOutExamples: number;
  readonly generalLabel: string;
  readonly verdict: "routing-better" | "general-better" | "tie";
}

/** Routed loss: each evaluation row scored by the expert the router chose for it. */
export function combineRouted(model: RouterModel, texts: readonly string[], perExpert: Readonly<Record<string, readonly number[]>>, general: readonly number[], generalLabel: string, held: { accuracy: number; examples: number }): RouteEvaluation {
  const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  const routedTo: Record<string, number> = {};
  const routed = texts.map((text, index) => {
    const { domain } = routeText(model, text);
    routedTo[domain] = (routedTo[domain] ?? 0) + 1;
    return perExpert[domain]![index]!;
  });
  const routedLoss = mean(routed);
  const generalLoss = mean(general);
  return {
    rows: texts.length,
    generalLoss,
    routedLoss,
    expertLoss: Object.fromEntries(Object.entries(perExpert).map(([domain, losses]) => [domain, mean(losses)])),
    routedTo,
    routerHeldOutAccuracy: held.accuracy,
    routerHeldOutExamples: held.examples,
    generalLabel,
    verdict: Math.abs(routedLoss - generalLoss) < 1e-6 ? "tie" : routedLoss < generalLoss ? "routing-better" : "general-better",
  };
}

export const routeNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u);
export const routeExpertSchema = z.strictObject({ domain: z.string().min(1).max(64), adapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u) });

export const routeRequestSchemas = [
  z
    .strictObject({
      op: z.literal("evaluateRoute"),
      name: routeNameSchema,
      experts: z.array(routeExpertSchema).min(2).max(ROUTE_MAX_EXPERTS),
      /** A general adapter to compare with; omitted means the base model alone. */
      generalAdapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u).optional(),
      evaluationSetPath: z.string().min(1).max(4096).startsWith("/"),
      evaluationSetVersion: z.string().min(1).max(128),
    })
    .refine((request) => new Set(request.experts.map((expert) => expert.domain)).size === request.experts.length, { path: ["experts"], message: "Each expert needs its own domain name." })
    .refine((request) => new Set(request.experts.map((expert) => expert.adapterId)).size === request.experts.length, { path: ["experts"], message: "Choose different adapters." }),
  z.strictObject({ op: z.literal("listRoutes") }),
  z.strictObject({ op: z.literal("routePrompt"), name: routeNameSchema, prompt: z.string().min(1).max(20_000) }),
  z.strictObject({ op: z.literal("exportRoute"), name: routeNameSchema, destination: z.strictObject({ kind: z.enum(["folder", "registry"]), path: z.string().min(1).max(4096).startsWith("/") }) }),
] as const;

export const routeRecordSchema = z.strictObject({
  id: routeNameSchema,
  baseModel: z.string().max(2048),
  experts: z.array(routeExpertSchema.extend({ adapterSHA256: z.string().regex(/^[0-9a-f]{64}$/u) })),
  router: routerModelSchema,
  evaluationSetSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  evaluationSetVersion: z.string().max(128),
  evaluation: z.strictObject({
    rows: z.number().int(), generalLoss: z.number(), routedLoss: z.number(), expertLoss: z.record(z.string(), z.number()), routedTo: z.record(z.string(), z.number()),
    routerHeldOutAccuracy: z.number(), routerHeldOutExamples: z.number().int(), generalLabel: z.string(), verdict: z.enum(["routing-better", "general-better", "tie"]),
  }),
  createdAt: z.number(),
});
export type RouteRecord = z.infer<typeof routeRecordSchema>;

/**
 * Deterministic-first intent routing (row 2739): recognised intents are answered by deterministic tools with no
 * model call; only an ambiguous request consults the model, under a real time budget, with a kill switch.
 */
export interface RoutedIntent { name: string; match: (text: string) => boolean; answer: (text: string) => string }
export interface RouterConfig {
  intents: RoutedIntent[];
  isAmbiguous: (text: string) => boolean;
  deterministicFallback: (text: string) => string;
  model?: (text: string) => Promise<string>;
  budgetMs?: number;
  modelEnabled?: boolean;
}
export type RouteResult = { path: "deterministic" | "model" | "fallback"; intent?: string; answer: string; reason?: string };

export async function routeRequest(text: string, config: RouterConfig): Promise<RouteResult> {
  const hit = config.intents.find((intent) => intent.match(text));
  if (hit) return { path: "deterministic", intent: hit.name, answer: hit.answer(text) };
  const fallback = (reason: string): RouteResult => ({ path: "fallback", answer: config.deterministicFallback(text), reason });
  if (!config.isAmbiguous(text)) return fallback("not ambiguous");
  if (config.modelEnabled === false) return fallback("model path disabled by kill switch");
  if (!config.model) return fallback("no model available");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), config.budgetMs ?? 20_000); });
    const outcome = await Promise.race([config.model(text), timeout]);
    if (outcome === "timeout") return fallback("model exceeded its time budget");
    return { path: "model", answer: outcome };
  } catch (error) {
    return fallback(`model unavailable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Number guard (row 2729), after the owner's earlier project's number guard: a reply's numbers must trace to recorded tool results. */
const NUM = /(?<![\w.])-?\d+(?:,\d{3})*(?:\.\d+)?/g;

export function extractNumbers(text: string): string[] {
  return (text.match(NUM) ?? []).map((n) => n.replace(/,/g, ""));
}

const canon = (n: string): string => String(Number(n));

export type NumberGuardResult =
  | { status: "clean"; reply: string }
  | { status: "stripped"; reply: string; removed: string[] }
  | { status: "regenerated"; reply: string; removed: string[] }
  | { status: "blocked"; removed: string[]; reason: string };

export function untracedNumbers(reply: string, toolResults: readonly string[]): string[] {
  const traced = new Set(toolResults.flatMap(extractNumbers).map(canon));
  return extractNumbers(reply).filter((n) => !traced.has(canon(n)));
}

/** Shows a reply only when every number traces; otherwise regenerates once, else strips the untraced numbers. */
export async function guardNumbers(
  reply: string,
  toolResults: readonly string[],
  regenerate?: (untraced: string[]) => Promise<string>,
): Promise<NumberGuardResult> {
  const bad = untracedNumbers(reply, toolResults);
  if (bad.length === 0) return { status: "clean", reply };
  if (regenerate) {
    const next = await regenerate(bad);
    const still = untracedNumbers(next, toolResults);
    if (still.length === 0) return { status: "regenerated", reply: next, removed: bad };
  }
  const badSet = new Set(bad.map(canon));
  const stripped = reply.replace(NUM, (m) => (badSet.has(canon(m.replace(/,/g, ""))) ? "[unverified number removed]" : m));
  return { status: "stripped", reply: stripped, removed: bad };
}

import type { LastModelRequestRecord } from "@orvlet/shared/last-model-request";

type WithheldTool = NonNullable<LastModelRequestRecord["withheldTools"]>[number];

/** One line per withheld tool (also used by tests). */
export function requestWithheldToolLines(withheld: readonly WithheldTool[]): readonly string[] {
  return withheld.map((entry) => `${entry.name} — ${entry.reason}`);
}

/**
 * The tools this turn withheld from the model (specs/turn-tool-withholding.md): the registered
 * tools that were removed before the request was built, with the reason each one was removed.
 */
export function RequestWithheldTools({ withheld }: { withheld?: readonly WithheldTool[] }) {
  if (!withheld?.length) return null;
  const lines = requestWithheldToolLines(withheld);
  return (
    <section className="space-y-1" aria-label="Withheld tools" data-request-withheld-tools="">
      <h3 className="text-ui-base font-medium">Withheld tools</h3>
      <p className="text-ui-sm text-foreground-subtle">
        {`${withheld.length} ${withheld.length === 1 ? "tool was" : "tools were"} withheld for this turn and are not in the request.`}
      </p>
      <ul className="space-y-0.5 text-ui-sm">
        {lines.map((line, index) => (
          <li key={`${withheld[index]?.name ?? "tool"}:${index}`} data-request-withheld-tool="" className="break-words">
            {line}
          </li>
        ))}
      </ul>
    </section>
  );
}
